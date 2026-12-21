"""Dimensions des photos d'une publication en cours de création (MEDIA-03).

## Rattachement — strictement interne

Une photo n'obtient des dimensions que si son URL est la forme COURANTE de la route
protégée (`{api_v1_prefix}/story-media/{user_id}/{filename}`) ET que `user_id` est
l'utilisateur authentifié qui crée la publication — celui qui a envoyé le fichier, y
compris pour une publication d'organisation. La clé de stockage est reconstruite depuis
ces identifiants validés : aucune URL n'est jamais téléchargée, et les autorisations de
lecture des médias ne sont pas touchées.

Toute autre URL (forme CDN historique, URL d'un autre utilisateur, URL externe, vidéo)
n'a pas de dimensions : comportement actuel.

## Jamais bloquant, toujours borné

Stockage indisponible, lent ou saturé, document absent ou corrompu : la publication est
créée exactement comme aujourd'hui, sans dimensions pour les photos concernées. Les
lectures passent par `metadata_operations` (pool dédié, places limitées, attente
bornée) : voir ce module.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections import Counter
from collections.abc import Sequence
from functools import partial

from app.core.config import Settings
from app.schemas.post import PostMediaItemInput
from app.services.story_media import metadata_operations as operations
from app.services.story_media.display_size_store import load_display_size_for
from app.services.story_media.image_dimensions import DisplaySize
from app.services.story_media.storage_keys import (
    parse_story_media_api_url,
    story_media_key_for,
)

logger = logging.getLogger(__name__)


async def resolve_display_sizes(
    settings: Settings,
    uploader_id: uuid.UUID,
    media_items: Sequence[PostMediaItemInput],
) -> dict[str, DisplaySize]:
    """URL de photo → dimensions conservées à l'envoi. Vide en cas de doute."""
    candidates: list[tuple[str, str]] = []
    for item in media_items:
        if item.media_type != "image":
            continue
        parsed = parse_story_media_api_url(settings.api_v1_prefix, item.url)
        if parsed is None or parsed[0] != uploader_id:
            continue
        candidates.append((item.url, story_media_key_for(parsed[0], parsed[1])))
    if not candidates:
        return {}

    # Toutes les lectures partent ENSEMBLE ; chacune attend au plus le même délai.
    # L'attente totale est donc ce délai, pas ce délai multiplié par le nombre de photos.
    # Chaque lecture construit son stockage DANS le pool dédié, après admission : une
    # lecture refusée ne construit rien, et une construction en échec vaut repli.
    limiter = operations.metadata_operations
    wait = operations.LOOKUP_WAIT_SECONDS
    outcomes = await asyncio.gather(
        *(
            limiter.run(partial(load_display_size_for, settings, key), timeout=wait)
            for _url, key in candidates
        )
    )

    sizes: dict[str, DisplaySize] = {}
    for (url, _key), outcome in zip(candidates, outcomes, strict=True):
        if outcome.status == "done" and outcome.value is not None:
            sizes[url] = outcome.value
    degraded = Counter(o.status for o in outcomes if o.status != "done")
    if degraded:
        # Une ligne par publication, pas une par photo.
        logger.warning(
            "post_media_dimensions_degraded photos=%d saturated=%d timeout=%d failed=%d"
            " closed=%d",
            len(candidates),
            degraded["saturated"],
            degraded["timeout"],
            degraded["failed"],
            degraded["closed"],
        )
    return sizes
