"""Dimensions établies PAR LE SERVEUR, conservées à côté de la photo qu'elles décrivent.

## Le principe

Écrites à l'envoi (`POST /posts/media`), relues à la création de la publication. Le
client ne transporte RIEN : il ne peut ni fournir ni altérer ces valeurs, et le schéma
de création ignore toute dimension qu'il enverrait.

## Rattachement et cohérence

- La clé `derived/meta/{user_id}/{media_id}.json` est construite depuis la clé VALIDÉE
  de l'original (`story_media_metadata_key`) : jamais depuis une donnée libre.
- Le document porte la clé de l'original qu'il décrit (`key`). À la relecture, un
  document dont la clé ne correspond pas au média demandé est REJETÉ — un fichier
  déplacé, copié ou écrit pour un autre média ne peut pas prêter ses dimensions.
- Format versionné (`v`). Toute entrée absente, illisible, d'une autre version ou hors
  bornes vaut ABSENCE : la publication garde le cadre par défaut, comme aujourd'hui.

## Cycle de vie

Aucune suppression n'est faite ici, et aucune ne l'était avant : le stockage des médias
de publication n'efface que ses fichiers temporaires ; ni l'original, ni ses variantes
ne sont effacés quand une publication est supprimée ou désactivée (vérifié à
`b8c202d6`). Le document de dimensions suit EXACTEMENT ce sort — il vit dans l'espace
`derived/`, à côté des variantes de la même photo, et disparaît avec elles lors d'une
remise à zéro QA (`qa/reset.py`). Un nettoyage éventuel de l'espace dérivé devra
traiter les trois ensemble ; il n'est pas lancé par ce ticket.
"""

from __future__ import annotations

import json
import logging
from typing import Final

from app.core.config import Settings
from app.core.errors import AppError
from app.core.story_media_policy import validate_story_media_storage_config
from app.services.story_media.filesystem_storage import StoryMediaFilesystemStorage
from app.services.story_media.image_dimensions import DisplaySize, is_valid_display_size
from app.services.story_media.r2_metadata_store import StoryMediaR2MetadataStore
from app.services.story_media.storage_keys import (
    assert_valid_story_media_key,
    story_media_metadata_key,
)

logger = logging.getLogger(__name__)

MetadataStorage = StoryMediaR2MetadataStore | StoryMediaFilesystemStorage

_FORMAT_VERSION: Final = 1


def build_metadata_storage(settings: Settings) -> MetadataStorage:
    """Stockage des métadonnées : disque local, ou client R2 DÉDIÉ (délais courts).

    ⚠️ BLOQUANT (validation, répertoire local, client R2) : appelée UNIQUEMENT dans une
    opération admise de `metadata_operations`, via `record_display_size_for` ou
    `load_display_size_for` — jamais dans la boucle des requêtes. Le client R2 vient
    d'une session privée, réutilisée (`r2_metadata_store.metadata_client`).
    """
    validate_story_media_storage_config(settings)
    if settings.story_media_storage_backend == "filesystem":
        return StoryMediaFilesystemStorage(settings)
    return StoryMediaR2MetadataStore(settings)


def record_display_size_for(settings: Settings, storage_key: str, size: DisplaySize) -> None:
    """Opération complète d'ÉCRITURE : construction du stockage COMPRISE.

    Une construction en échec lève : l'opération est alors comptée en échec, journalisée
    par `metadata_operations`, et la photo n'a pas de dimensions.
    """
    record_display_size(build_metadata_storage(settings), storage_key, size)


def load_display_size_for(settings: Settings, storage_key: str) -> DisplaySize | None:
    """Opération complète de LECTURE : construction du stockage COMPRISE."""
    return load_display_size(build_metadata_storage(settings), storage_key)


def record_display_size(storage: MetadataStorage, storage_key: str, size: DisplaySize) -> None:
    """Conserve les dimensions d'une photo. Un échec est journalisé, jamais propagé."""
    try:
        source_key = assert_valid_story_media_key(storage_key)
        payload = json.dumps(
            {
                "v": _FORMAT_VERSION,
                "key": source_key,
                "width": size.width,
                "height": size.height,
            },
            separators=(",", ":"),
        ).encode()
        storage.write_metadata(story_media_metadata_key(source_key), payload)
    except (AppError, OSError) as exc:
        # L'envoi a réussi : la photo n'aura simplement pas de dimensions.
        logger.warning("story_media_display_size_store_failed error=%s", type(exc).__name__)


def load_display_size(storage: MetadataStorage, storage_key: str) -> DisplaySize | None:
    """Dimensions conservées pour CETTE photo, ou `None` (repli : cadre par défaut)."""
    try:
        source_key = assert_valid_story_media_key(storage_key)
        raw = storage.read_metadata(story_media_metadata_key(source_key))
    except (AppError, OSError) as exc:
        logger.warning("story_media_display_size_load_failed error=%s", type(exc).__name__)
        return None
    if raw is None:
        # Photo antérieure à ce ticket, ou dimensions non établies : état normal.
        return None
    try:
        document = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        logger.warning("story_media_display_size_load_failed error=invalid_json")
        return None
    if not isinstance(document, dict) or document.get("v") != _FORMAT_VERSION:
        logger.warning("story_media_display_size_load_failed error=unsupported_document")
        return None
    if document.get("key") != source_key:
        logger.warning("story_media_display_size_load_failed error=key_mismatch")
        return None
    width, height = document.get("width"), document.get("height")
    if not is_valid_display_size(width, height):
        logger.warning("story_media_display_size_load_failed error=invalid_size")
        return None
    # `is_valid_display_size` garantit deux entiers stricts ; on le dit à mypy.
    assert isinstance(width, int) and isinstance(height, int)
    return DisplaySize(width=width, height=height)
