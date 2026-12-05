"""Cles d'objet et URL publique des medias de story.

Source UNIQUE partagee par les deux backends. Le backend R2 construisait auparavant une
URL CDN absolue : elle contournait la route d'autorisation, alors que la variante
filesystem passait deja par l'API. Les deux derivent desormais de `story_media_api_url`,
donc aucun backend ne peut reintroduire un acces direct par simple divergence.
"""

from __future__ import annotations

import re
import uuid

from app.core.errors import AppError

_STORAGE_KEY_RE = re.compile(
    r"^stories/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"\.(jpg|png|webp|mp4|webm)$",
    re.IGNORECASE,
)

CONTENT_TYPE_BY_EXT = {
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
}

#: Variantes d'affichage derivees (MEDIA-MULTI-PHOTO-01). Le nom est un ENUM
#: ferme : il entre dans une cle de stockage, et une valeur libre venue du
#: client ouvrirait cette cle a l'injection.
STORY_MEDIA_VARIANTS = ("card", "viewer")

_VARIANT_KEY_RE = re.compile(
    r"^derived/(card|viewer)/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"\.(jpg|webp)$",
    re.IGNORECASE,
)

#: Metadonnees derivees d'une PHOTO (MEDIA-03-INTRINSIC-DIMENSIONS). Meme espace
#: `derived/` que les variantes, sous-prefixe FERME `meta`, extension FERMEE `.json`.
#: Validateur DISTINCT de celui des variantes : celui-ci n'est pas elargi.
_METADATA_KEY_RE = re.compile(
    r"^derived/meta/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"\.json$",
    re.IGNORECASE,
)

#: Extension de la variante, deduite de celle de la SOURCE — donc connue sans
#: decoder l'image, ce qui rend la cle derivee deterministe et permet de
#: chercher la variante deja calculee en UN seul acces au stockage.
#:
#: Une source PNG ou WebP peut etre transparente : sa variante est en WebP, qui
#: conserve l'alpha. Une source JPEG, qui ne peut pas l'etre, reste en JPEG.
_VARIANT_EXT_BY_SOURCE_EXT = {
    ".jpg": ".jpg",
    ".png": ".webp",
    ".webp": ".webp",
}


def assert_valid_story_media_variant_key(storage_key: str) -> str:
    """Valide une cle DERIVEE, dans son espace de noms propre.

    Les originaux gardent `stories/...`, intact et inchange : une variante ne
    peut donc jamais ecraser l'original, meme sur une erreur de construction.
    """
    normalized = storage_key.replace("\\", "/").lstrip("/")
    if ".." in normalized.split("/") or not _VARIANT_KEY_RE.fullmatch(normalized):
        raise AppError(
            status_code=400,
            code="STORY_MEDIA_INVALID_STORAGE_KEY",
            detail="Clé de stockage média invalide.",
        )
    return normalized


def story_media_variant_key(storage_key: str, variant: str) -> str:
    """Cle de la variante derivee d'un media original.

    Leve 415 pour une source non derivable — une video, notamment : elle n'a
    pas de variante, et ne doit pas en avoir.
    """
    if variant not in STORY_MEDIA_VARIANTS:
        raise AppError(
            status_code=400,
            code="STORY_MEDIA_INVALID_VARIANT",
            detail="Variante média inconnue.",
        )
    key = assert_valid_story_media_key(storage_key)
    _prefix, user_id, filename = key.split("/")
    media_id, _, source_ext = filename.rpartition(".")
    variant_ext = _VARIANT_EXT_BY_SOURCE_EXT.get(f".{source_ext.lower()}")
    if variant_ext is None:
        raise AppError(
            status_code=415,
            code="STORY_MEDIA_NOT_DERIVABLE",
            detail="Média non redimensionnable.",
        )
    return assert_valid_story_media_variant_key(
        f"derived/{variant}/{user_id}/{media_id}{variant_ext}"
    )


def assert_valid_story_media_metadata_key(storage_key: str) -> str:
    """Valide une cle de METADONNEES, dans son espace de noms propre."""
    normalized = storage_key.replace("\\", "/").lstrip("/")
    if ".." in normalized.split("/") or not _METADATA_KEY_RE.fullmatch(normalized):
        raise AppError(
            status_code=400,
            code="STORY_MEDIA_INVALID_STORAGE_KEY",
            detail="Clé de stockage média invalide.",
        )
    return normalized


def story_media_metadata_key(storage_key: str) -> str:
    """Cle des metadonnees d'un original PHOTO, construite depuis sa cle VALIDEE.

    Leve 415 pour une source non photo — une video n'a pas de metadonnees.
    """
    key = assert_valid_story_media_key(storage_key)
    _prefix, user_id, filename = key.split("/")
    media_id, _, source_ext = filename.rpartition(".")
    if f".{source_ext.lower()}" not in _VARIANT_EXT_BY_SOURCE_EXT:
        raise AppError(
            status_code=415,
            code="STORY_MEDIA_NOT_DERIVABLE",
            detail="Média non redimensionnable.",
        )
    return assert_valid_story_media_metadata_key(f"derived/meta/{user_id}/{media_id}.json")


def parse_story_media_api_url(api_v1_prefix: str, url: str) -> tuple[uuid.UUID, str] | None:
    """Inverse STRICT de `story_media_api_url`, ou `None`.

    Seule la forme courante `{prefix}/story-media/{user_id}/{filename}` est reconnue :
    ni URL absolue (aucun telechargement n'est jamais tente), ni forme CDN historique,
    ni requete, ni segment supplementaire. Les segments repassent par
    `story_media_key_for`, donc par le meme garde-fou que la route de lecture.
    """
    expected = f"{api_v1_prefix.rstrip('/')}/story-media/"
    if not url.startswith(expected):
        return None
    parts = url[len(expected) :].split("/")
    if len(parts) != 2:
        return None
    raw_user_id, filename = parts
    try:
        user_id = uuid.UUID(raw_user_id)
        story_media_key_for(user_id, filename)
    except (ValueError, AppError):
        return None
    # `uuid.UUID` accepte des formes non canoniques (accolades, majuscules, sans tirets) :
    # seule la forme que le serveur ecrit lui-meme est admise.
    if str(user_id) != raw_user_id:
        return None
    return user_id, filename


def build_story_media_key(user_id: uuid.UUID, media_id: uuid.UUID, ext: str) -> str:
    normalized_ext = ext if ext.startswith(".") else f".{ext}"
    return f"stories/{user_id}/{media_id}{normalized_ext}"


def assert_valid_story_media_key(storage_key: str) -> str:
    normalized = storage_key.replace("\\", "/").lstrip("/")
    if ".." in normalized.split("/") or not _STORAGE_KEY_RE.fullmatch(normalized):
        raise AppError(
            status_code=400,
            code="STORY_MEDIA_INVALID_STORAGE_KEY",
            detail="Clé de stockage média invalide.",
        )
    return normalized


def story_media_api_url(api_v1_prefix: str, storage_key: str) -> str:
    """URL enregistree en base : TOUJOURS la route protegee, jamais un objet direct."""
    key = assert_valid_story_media_key(storage_key)
    _prefix, user_id, filename = key.split("/")
    return f"{api_v1_prefix.rstrip('/')}/story-media/{user_id}/{filename}"


def story_media_key_for(user_id: uuid.UUID, filename: str) -> str:
    """Cle confinee derivee des segments d'URL, validee avant tout acces au stockage."""
    return assert_valid_story_media_key(f"stories/{user_id}/{filename}")
