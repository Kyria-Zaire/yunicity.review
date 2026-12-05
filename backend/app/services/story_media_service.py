"""Story media upload (WEB-STORIES-02, PILOT-FIX-03 R2)."""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass
from functools import partial

from fastapi import UploadFile

from app.core.config import Settings
from app.core.errors import AppError
from app.core.media_magic_bytes import (
    ContentTypeMismatchError,
    assert_content_matches_declared_type,
)
from app.core.story_constants import STORY_MEDIA_MAX_BYTES
from app.models.user import User
from app.services.story_media import metadata_operations as operations
from app.services.story_media.display_size_store import record_display_size_for
from app.services.story_media.image_dimensions import read_display_size
from app.services.story_media.r2_storage import build_story_media_storage
from app.services.story_media.storage_keys import build_story_media_key

logger = logging.getLogger(__name__)

ALLOWED_IMAGE_TYPES = frozenset({"image/jpeg", "image/png", "image/webp"})
ALLOWED_VIDEO_TYPES = frozenset({"video/mp4", "video/webm"})
ALLOWED_MEDIA_TYPES = ALLOWED_IMAGE_TYPES | ALLOWED_VIDEO_TYPES

EXTENSION_BY_MIME = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
}


@dataclass(frozen=True)
class _StoredMedia:
    """Média accepté et stocké — résultat INTERNE, jamais renvoyé au client."""

    url: str
    media_type: str
    storage_key: str
    content_type: str
    data: bytes


class StoryMediaService:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._storage = build_story_media_storage(settings)

    async def upload(self, user: User, upload: UploadFile) -> tuple[str, str]:
        """Envoi d'une STORY : contrôles, stockage et réponse INCHANGÉS."""
        stored = await self._store(user, upload)
        return stored.url, stored.media_type

    async def upload_post_media(self, user: User, upload: UploadFile) -> tuple[str, str]:
        """Envoi d'un média de PUBLICATION (MEDIA-03-INTRINSIC-DIMENSIONS).

        Mêmes contrôles et même réponse que `upload`. Pour une photo, les dimensions
        d'affichage sont lues dans l'en-tête puis conservées côté serveur, APRÈS le
        stockage de l'original. Rien de cette étape ne peut faire échouer l'envoi : au
        pire, la photo n'a pas de dimensions et garde le cadre par défaut.
        """
        stored = await self._store(user, upload)
        if stored.media_type == "image":
            await self._record_display_size(stored)
        return stored.url, stored.media_type

    async def _record_display_size(self, stored: _StoredMedia) -> None:
        """Étape FACULTATIVE : l'original est déjà stocké, l'envoi a déjà réussi.

        L'écriture — construction du stockage de métadonnées COMPRISE — passe par
        `metadata_operations` : place limitée, pool dédié, attente bornée à
        `UPLOAD_WRITE_WAIT_SECONDS`. Rien n'est construit si la place est refusée, ni
        dans la boucle des requêtes. Sous un stockage normal l'écriture se termine avant
        la réponse, donc une publication créée aussitôt trouve ses dimensions.
        """
        try:
            size = await asyncio.to_thread(read_display_size, stored.data, stored.content_type)
            if size is None:
                return
            outcome = await operations.metadata_operations.run(
                partial(record_display_size_for, self._settings, stored.storage_key, size),
                timeout=operations.UPLOAD_WRITE_WAIT_SECONDS,
            )
        except Exception as exc:
            # Dernier rempart, volontairement large : l'original est stocké, la réponse
            # DOIT rester un succès. Journalisé (type seul, sans message ni clé).
            logger.warning("story_media_display_size_skipped error=%s", type(exc).__name__)
            return
        if outcome.status != "done":
            logger.warning("story_media_display_size_store_degraded status=%s", outcome.status)

    async def _store(self, user: User, upload: UploadFile) -> _StoredMedia:
        content_type = (upload.content_type or "").split(";", 1)[0].strip().lower()
        if content_type not in ALLOWED_MEDIA_TYPES:
            raise AppError(
                status_code=400,
                code="STORY_MEDIA_INVALID_TYPE",
                detail="Format non supporté. Utilisez JPG, PNG, WEBP ou MP4.",
            )

        data = await upload.read()
        if not data:
            raise AppError(
                status_code=400,
                code="STORY_MEDIA_EMPTY",
                detail="Fichier vide.",
            )
        if len(data) > STORY_MEDIA_MAX_BYTES:
            raise AppError(
                status_code=400,
                code="STORY_MEDIA_TOO_LARGE",
                detail="Fichier trop volumineux (max. 20 Mo).",
            )

        try:
            assert_content_matches_declared_type(data, content_type)
        except ContentTypeMismatchError as exc:
            raise AppError(
                status_code=400,
                code="STORY_MEDIA_INVALID_CONTENT",
                detail=str(exc),
            ) from exc

        ext = EXTENSION_BY_MIME.get(content_type, ".bin")
        media_type = "video" if content_type in ALLOWED_VIDEO_TYPES else "image"
        media_id = uuid.uuid4()
        storage_key = build_story_media_key(user.id, media_id, ext)

        self._storage.put_object(storage_key, data, content_type)
        return _StoredMedia(
            url=self._storage.public_url(storage_key),
            media_type=media_type,
            storage_key=storage_key,
            content_type=content_type,
            data=data,
        )
