"""LOCAL-VIDEO-ORG-AUTHZ-P1 — aucun rattachement d'une Local Video a une organisation.

`organization_id` venait du payload client et etait ecrit tel quel, sans preuve
d'appartenance. Les deux entrees (initialisation et publication) refusent desormais
toute valeur non nulle, AVANT toute lecture ou ecriture : aucune ligne en base, aucun
appel au stockage, aucune mise en file. Absent ou `null` : comportement inchange.

L'utilisateur des cas "organisation existante" est membre ACTIF PROPRIETAIRE de
l'organisation : l'appartenance ne debloque rien. La reponse est identique pour une
organisation inexistante, donc sans oracle d'existence.

L'incrementation du compteur de limitation (route, avant le service) reste acceptee :
elle precede deja tous les refus metier existants.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from app.core.config import Settings, get_settings
from app.core.local_video_constants import LocalVideoType, LocalVideoUploadStatus
from app.core.organization_constants import (
    OrganizationMemberRole,
    OrganizationMemberStatus,
    OrganizationType,
    OrganizationVisibility,
    VerificationStatus,
)
from app.db.session import get_session_factory
from app.integrations.redis import get_redis_client
from app.models.local_video import LocalVideo, LocalVideoUpload
from app.models.organization import Organization, OrganizationMember
from app.services.local_video.filesystem_storage import FilesystemLocalVideoStorage
from httpx import AsyncClient, Response
from sqlalchemy import func, select, update

from tests.conftest_passport import auth_header, register_user

BASE = "/api/v1/local-videos"
BOULINGRIN_ID = "d6010000-0000-4000-8000-000000000005"
ORGANIZATION_CODE = "LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED"

#: En-tete ISO BMFF minimal, comme `test_local_videos_api.py` : l'endpoint binaire
#: valide le contenu.
MP4_MINIMAL = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 32

#: Toutes les operations du stockage filesystem qui lisent ou ecrivent un objet.
_STORAGE_OPERATIONS = (
    "create_presigned_upload",
    "head_object",
    "write_bytes",
    "promote_file",
    "read_to_path",
    "upload_file",
    "remove_object",
)


# --- Fixtures ----------------------------------------------------------------------


@pytest.fixture(autouse=True)
async def _local_video_env(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[None]:
    monkeypatch.setenv("LOCAL_VIDEO_STORAGE_BACKEND", "filesystem")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
async def _clear_redis_rate_limits(auth_client: AsyncClient) -> None:
    redis = get_redis_client()
    if redis is not None:
        await redis.flushdb()


@pytest.fixture
def enqueued(monkeypatch: pytest.MonkeyPatch) -> list[uuid.UUID]:
    """Espion de mise en file, patche la ou le service publie l'appelle."""
    calls: list[uuid.UUID] = []

    async def _record(
        video_id: uuid.UUID,
        *,
        max_duration_seconds: int | None = None,
        settings: Settings | None = None,
    ) -> str:
        del max_duration_seconds, settings
        calls.append(video_id)
        return f"local-video:{video_id}"

    monkeypatch.setattr(
        "app.services.local_video_service.enqueue_local_video_processing",
        _record,
    )
    return calls


def _spy_storage(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Enregistre tout appel au stockage, sans changer son comportement.

    Installe juste avant la requete observee : la preparation (session d'upload,
    envoi binaire) n'est pas comptee.
    """
    calls: list[str] = []

    def _recording(name: str, original: Callable[..., Any]) -> Callable[..., Any]:
        def _wrapper(self: FilesystemLocalVideoStorage, *args: Any, **kwargs: Any) -> Any:
            calls.append(name)
            return original(self, *args, **kwargs)

        return _wrapper

    for name in _STORAGE_OPERATIONS:
        original = getattr(FilesystemLocalVideoStorage, name)
        monkeypatch.setattr(FilesystemLocalVideoStorage, name, _recording(name, original))
    return calls


# --- Helpers -----------------------------------------------------------------------


async def _register(auth_client: AsyncClient) -> dict[str, Any]:
    return await register_user(auth_client, suffix=f"-lvorg-{uuid.uuid4().hex[:8]}")


def _user_id(user: dict[str, Any]) -> uuid.UUID:
    return uuid.UUID(cast(str, user["user"]["id"]))


async def _create_organization_owned_by(user_id: uuid.UUID) -> uuid.UUID:
    """Organisation existante dont l'utilisateur est membre actif proprietaire."""
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        organization = Organization(
            slug=f"lv-org-{uuid.uuid4().hex[:8]}",
            name="Organisation test vidéo",
            type=OrganizationType.COMMERCE,
            city="Reims",
            verification_status=VerificationStatus.VERIFIED,
            visibility=OrganizationVisibility.PUBLIC,
        )
        session.add(organization)
        await session.flush()
        session.add(
            OrganizationMember(
                organization_id=organization.id,
                user_id=user_id,
                role=OrganizationMemberRole.OWNER.value,
                status=OrganizationMemberStatus.ACTIVE.value,
            )
        )
        await session.commit()
        return organization.id


async def _count_uploads(author_user_id: uuid.UUID) -> int:
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        result = await session.execute(
            select(func.count())
            .select_from(LocalVideoUpload)
            .where(LocalVideoUpload.author_user_id == author_user_id)
        )
        return int(result.scalar_one())


async def _upload_status(upload_id: str) -> str:
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        result = await session.execute(
            select(LocalVideoUpload.status).where(LocalVideoUpload.id == uuid.UUID(upload_id))
        )
        return str(result.scalar_one())


async def _video_for_upload(upload_id: str) -> LocalVideo | None:
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        result = await session.execute(
            select(LocalVideo).where(LocalVideo.upload_id == uuid.UUID(upload_id))
        )
        return result.scalar_one_or_none()


async def _expire_upload(upload_id: str) -> None:
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        await session.execute(
            update(LocalVideoUpload)
            .where(LocalVideoUpload.id == uuid.UUID(upload_id))
            .values(expires_at=datetime.now(tz=UTC) - timedelta(minutes=1))
        )
        await session.commit()


def _init_body(**extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "filename": "reims-moment.mp4",
        "content_type": "video/mp4",
        "file_size_bytes": len(MP4_MINIMAL),
        "city": "Reims",
        "neighborhood_id": BOULINGRIN_ID,
    }
    body.update(extra)
    return body


def _publish_body(upload_id: str, **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "upload_id": upload_id,
        "city": "Reims",
        "neighborhood_id": BOULINGRIN_ID,
        "video_type": LocalVideoType.MOMENT.value,
        "title": "Ce soir au Boulingrin",
    }
    body.update(extra)
    return body


async def _uploaded_session(client: AsyncClient, token: str) -> str:
    """Session d'upload initialisee SANS organisation, binaire envoye."""
    init = await client.post(f"{BASE}/upload-init", json=_init_body(), headers=auth_header(token))
    assert init.status_code == 201, init.text
    session = init.json()
    put = await client.put(
        session["presigned_url"],
        content=MP4_MINIMAL,
        headers={"Content-Type": "video/mp4"},
    )
    assert put.status_code == 204, put.text
    return cast(str, session["upload_id"])


def _assert_organization_refused(response: Response) -> None:
    assert response.status_code == 400, response.text
    assert response.json()["code"] == ORGANIZATION_CODE


# --- Regle pure --------------------------------------------------------------------


@pytest.mark.unit
def test_rule_accepts_missing_organization() -> None:
    from app.services.local_video.organization_attribution import (
        ensure_no_organization_attribution,
    )

    ensure_no_organization_attribution(None)


@pytest.mark.unit
def test_rule_refuses_any_organization_with_stable_code() -> None:
    from app.core.errors import AppError
    from app.services.local_video.organization_attribution import (
        LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED,
        ensure_no_organization_attribution,
    )

    with pytest.raises(AppError) as exc:
        ensure_no_organization_attribution(uuid.uuid4())
    assert exc.value.status_code == 400
    assert exc.value.code == LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED == ORGANIZATION_CODE


# --- Initialisation de l'upload ----------------------------------------------------


@pytest.mark.integration
async def test_upload_init_without_organization_field_is_unchanged(
    auth_client: AsyncClient,
) -> None:
    user = await _register(auth_client)
    response = await auth_client.post(
        f"{BASE}/upload-init", json=_init_body(), headers=auth_header(user["access_token"])
    )
    assert response.status_code == 201, response.text
    assert await _count_uploads(_user_id(user)) == 1


@pytest.mark.integration
async def test_upload_init_with_null_organization_is_unchanged(
    auth_client: AsyncClient,
) -> None:
    user = await _register(auth_client)
    response = await auth_client.post(
        f"{BASE}/upload-init",
        json=_init_body(organization_id=None),
        headers=auth_header(user["access_token"]),
    )
    assert response.status_code == 201, response.text
    assert await _count_uploads(_user_id(user)) == 1


@pytest.mark.integration
async def test_upload_init_refuses_existing_organization_even_for_active_owner(
    auth_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await _register(auth_client)
    organization_id = await _create_organization_owned_by(_user_id(user))
    storage_calls = _spy_storage(monkeypatch)

    response = await auth_client.post(
        f"{BASE}/upload-init",
        json=_init_body(organization_id=str(organization_id)),
        headers=auth_header(user["access_token"]),
    )

    _assert_organization_refused(response)
    assert await _count_uploads(_user_id(user)) == 0
    assert storage_calls == []


@pytest.mark.integration
async def test_upload_init_refuses_unknown_organization_identically(
    auth_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await _register(auth_client)
    existing_id = await _create_organization_owned_by(_user_id(user))
    storage_calls = _spy_storage(monkeypatch)
    headers = auth_header(user["access_token"])

    existing = await auth_client.post(
        f"{BASE}/upload-init", json=_init_body(organization_id=str(existing_id)), headers=headers
    )
    unknown = await auth_client.post(
        f"{BASE}/upload-init", json=_init_body(organization_id=str(uuid.uuid4())), headers=headers
    )

    _assert_organization_refused(unknown)
    # Meme statut, meme corps : aucune difference observable selon l'existence.
    assert unknown.status_code == existing.status_code
    assert unknown.json() == existing.json()
    assert await _count_uploads(_user_id(user)) == 0
    assert storage_calls == []


@pytest.mark.integration
async def test_upload_init_malformed_organization_still_fails_validation(
    auth_client: AsyncClient,
) -> None:
    """Caracterisation : la validation Pydantic (422) precede la garde, inchangee."""
    user = await _register(auth_client)
    response = await auth_client.post(
        f"{BASE}/upload-init",
        json=_init_body(organization_id="pas-un-uuid"),
        headers=auth_header(user["access_token"]),
    )
    assert response.status_code == 422, response.text
    assert await _count_uploads(_user_id(user)) == 0


# --- Publication -------------------------------------------------------------------


@pytest.mark.integration
async def test_publish_with_null_organization_is_unchanged(
    auth_client: AsyncClient,
    enqueued: list[uuid.UUID],
) -> None:
    user = await _register(auth_client)
    upload_id = await _uploaded_session(auth_client, user["access_token"])

    response = await auth_client.post(
        BASE,
        json=_publish_body(upload_id, organization_id=None),
        headers=auth_header(user["access_token"]),
    )

    assert response.status_code == 202, response.text
    video = await _video_for_upload(upload_id)
    assert video is not None
    assert video.organization_id is None
    assert enqueued == [video.id]


@pytest.mark.integration
async def test_publish_refuses_existing_organization_without_any_side_effect(
    auth_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    enqueued: list[uuid.UUID],
) -> None:
    user = await _register(auth_client)
    organization_id = await _create_organization_owned_by(_user_id(user))
    upload_id = await _uploaded_session(auth_client, user["access_token"])
    headers = auth_header(user["access_token"])
    storage_calls = _spy_storage(monkeypatch)

    refused = await auth_client.post(
        BASE,
        json=_publish_body(upload_id, organization_id=str(organization_id)),
        headers=headers,
    )

    _assert_organization_refused(refused)
    assert await _upload_status(upload_id) == LocalVideoUploadStatus.UPLOADED.value
    assert await _video_for_upload(upload_id) is None
    assert storage_calls == []
    assert enqueued == []

    # La session reste utilisable : republiee sans organisation, elle aboutit.
    accepted = await auth_client.post(BASE, json=_publish_body(upload_id), headers=headers)
    assert accepted.status_code == 202, accepted.text
    video = await _video_for_upload(upload_id)
    assert video is not None
    assert video.organization_id is None


@pytest.mark.integration
async def test_publish_refuses_unknown_organization_identically(
    auth_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    enqueued: list[uuid.UUID],
) -> None:
    user = await _register(auth_client)
    existing_id = await _create_organization_owned_by(_user_id(user))
    upload_id = await _uploaded_session(auth_client, user["access_token"])
    headers = auth_header(user["access_token"])
    storage_calls = _spy_storage(monkeypatch)

    existing = await auth_client.post(
        BASE, json=_publish_body(upload_id, organization_id=str(existing_id)), headers=headers
    )
    unknown = await auth_client.post(
        BASE, json=_publish_body(upload_id, organization_id=str(uuid.uuid4())), headers=headers
    )

    _assert_organization_refused(unknown)
    assert unknown.status_code == existing.status_code
    assert unknown.json() == existing.json()
    assert await _upload_status(upload_id) == LocalVideoUploadStatus.UPLOADED.value
    assert await _video_for_upload(upload_id) is None
    assert storage_calls == []
    assert enqueued == []


@pytest.mark.integration
async def test_publish_refusal_precedes_upload_expiry_write(
    auth_client: AsyncClient,
    enqueued: list[uuid.UUID],
) -> None:
    """Le marquage EXPIRED est la seule ecriture anterieure a la creation : le refus
    doit la preceder."""
    user = await _register(auth_client)
    upload_id = await _uploaded_session(auth_client, user["access_token"])
    await _expire_upload(upload_id)

    response = await auth_client.post(
        BASE,
        json=_publish_body(upload_id, organization_id=str(uuid.uuid4())),
        headers=auth_header(user["access_token"]),
    )

    _assert_organization_refused(response)
    assert await _upload_status(upload_id) == LocalVideoUploadStatus.UPLOADED.value
    assert enqueued == []
