"""MEDIA-03-INTRINSIC-DIMENSIONS — intégration API + base jetable + stockage local.

Parcours réel : `POST /posts/media` → métadonnées côté serveur → `POST /posts` →
`GET /feed`. Vérifie aussi la non-régression des stories et des accès aux médias.
Photos FICTIVES générées en mémoire ; aucun compte réel.
"""

from __future__ import annotations

import contextlib
import io
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock, patch

import pytest
from app.core.config import get_settings
from app.services.story_media import metadata_operations, r2_metadata_store
from app.services.story_media.metadata_operations import MetadataOperationLimiter
from botocore.exceptions import (  # type: ignore[import-untyped]
    ClientError,
    EndpointConnectionError,
    ReadTimeoutError,
)
from httpx import AsyncClient
from PIL import Image

from tests.test_stories_api import _register

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]


@pytest.fixture(autouse=True)
def filesystem_media_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    root = tmp_path / "story-media"
    root.mkdir()
    monkeypatch.setenv("APP_ENV", "dev")
    monkeypatch.setenv("STORY_MEDIA_STORAGE_BACKEND", "filesystem")
    monkeypatch.setenv("STORY_MEDIA_UPLOAD_DIR", str(root))
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    monkeypatch.delenv("RAILWAY_PROJECT_ID", raising=False)
    get_settings.cache_clear()
    yield root
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def disable_rate_limits(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _noop(*_args: object, **_kwargs: object) -> None:
        return None

    monkeypatch.setattr("app.api.v1.auth.enforce_rate_limit", _noop)
    monkeypatch.setattr("app.api.v1.posts.enforce_rate_limit", _noop)
    monkeypatch.setattr("app.api.v1.stories.enforce_rate_limit", _noop)


def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _photo(fmt: str, size: tuple[int, int], orientation: int | None = None) -> bytes:
    buffer = io.BytesIO()
    kwargs: dict[str, Any] = {}
    if orientation is not None:
        exif = Image.Exif()
        exif[0x0112] = orientation
        kwargs["exif"] = exif.tobytes()
    Image.new("RGB", size, (90, 140, 60)).save(buffer, format=fmt, **kwargs)
    return buffer.getvalue()


async def _upload(
    client: AsyncClient, token: str, data: bytes, mime: str, *, path: str = "/api/v1/posts/media"
) -> dict[str, Any]:
    ext = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}[mime]
    response = await client.post(
        path,
        headers=_headers(token),
        files={"file": (f"photo.{ext}", io.BytesIO(data), mime)},
    )
    assert response.status_code == 201, response.text
    return cast(dict[str, Any], response.json())


def _metadata_files(root: Path) -> list[Path]:
    meta = root / "derived" / "meta"
    return sorted(meta.rglob("*.json")) if meta.exists() else []


async def _create_post(client: AsyncClient, token: str, media_urls: list[dict[str, Any]]) -> str:
    response = await client.post(
        "/api/v1/posts",
        headers=_headers(token),
        json={"body": "Publication MEDIA-03", "media_urls": media_urls},
    )
    assert response.status_code == 201, response.text
    return cast(str, response.json()["id"])


async def _feed_media(client: AsyncClient, token: str, post_id: str) -> list[dict[str, Any]]:
    response = await client.get("/api/v1/feed?limit=50", headers=_headers(token))
    assert response.status_code == 200, response.text
    for item in response.json()["items"]:
        if item["id"] == post_id:
            return cast(list[dict[str, Any]], item["media_urls"])
    raise AssertionError("publication absente du fil")


async def test_upload_response_is_unchanged_and_metadata_is_server_side(
    auth_client: AsyncClient, filesystem_media_env: Path
) -> None:
    auth = await _register(auth_client, "m03-shape")
    body = await _upload(
        auth_client, auth["access_token"], _photo("JPEG", (400, 200), 6), "image/jpeg"
    )
    assert set(body) == {"url", "media_type"}
    files = _metadata_files(filesystem_media_env)
    assert len(files) == 1
    document = json.loads(files[0].read_text(encoding="utf-8"))
    assert document["width"] == 200 and document["height"] == 400
    assert document["key"].startswith("stories/") and body["url"].endswith(
        document["key"].split("/")[-1]
    )


async def test_feed_serves_upright_server_dimensions_and_ignores_client_values(
    auth_client: AsyncClient,
) -> None:
    auth = await _register(auth_client, "m03-feed")
    token = auth["access_token"]
    portrait = await _upload(auth_client, token, _photo("JPEG", (400, 200), 6), "image/jpeg")
    landscape = await _upload(auth_client, token, _photo("WEBP", (800, 450)), "image/webp")
    square = await _upload(auth_client, token, _photo("PNG", (300, 300)), "image/png")
    post_id = await _create_post(
        auth_client,
        token,
        [
            # Valeurs du client volontairement FAUSSES : elles doivent être ignorées.
            {"url": portrait["url"], "media_type": "image", "width": 9999, "height": 1},
            {"url": landscape["url"], "media_type": "image"},
            {"url": square["url"], "media_type": "image"},
        ],
    )
    media = await _feed_media(auth_client, token, post_id)
    assert [(m["width"], m["height"]) for m in media] == [(200, 400), (800, 450), (300, 300)]


async def test_photo_without_metadata_keeps_the_current_fallback(
    auth_client: AsyncClient, filesystem_media_env: Path
) -> None:
    auth = await _register(auth_client, "m03-legacy")
    token = auth["access_token"]
    uploaded = await _upload(auth_client, token, _photo("JPEG", (640, 480)), "image/jpeg")
    for path in _metadata_files(filesystem_media_env):
        path.unlink()  # média « antérieur » : aucune métadonnée
    post_id = await _create_post(
        auth_client, token, [{"url": uploaded["url"], "media_type": "image"}]
    )
    media = await _feed_media(auth_client, token, post_id)
    assert (media[0]["width"], media[0]["height"]) == (None, None)


async def test_quarter_turned_png_gets_no_dimensions(
    auth_client: AsyncClient, filesystem_media_env: Path
) -> None:
    auth = await _register(auth_client, "m03-png")
    token = auth["access_token"]
    uploaded = await _upload(auth_client, token, _photo("PNG", (400, 200), 6), "image/png")
    assert _metadata_files(filesystem_media_env) == []
    post_id = await _create_post(
        auth_client, token, [{"url": uploaded["url"], "media_type": "image"}]
    )
    media = await _feed_media(auth_client, token, post_id)
    assert (media[0]["width"], media[0]["height"]) == (None, None)


async def test_another_users_photo_gets_no_dimensions(auth_client: AsyncClient) -> None:
    owner = await _register(auth_client, "m03-owner")
    other = await _register(auth_client, "m03-other")
    uploaded = await _upload(
        auth_client, owner["access_token"], _photo("JPEG", (640, 480)), "image/jpeg"
    )
    post_id = await _create_post(
        auth_client, other["access_token"], [{"url": uploaded["url"], "media_type": "image"}]
    )
    media = await _feed_media(auth_client, other["access_token"], post_id)
    assert (media[0]["width"], media[0]["height"]) == (None, None)


async def test_storage_failure_never_blocks_post_creation(
    auth_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    auth = await _register(auth_client, "m03-down")
    token = auth["access_token"]
    uploaded = await _upload(auth_client, token, _photo("JPEG", (640, 480)), "image/jpeg")

    def _down(*_args: object) -> None:
        raise OSError("stockage indisponible")

    monkeypatch.setattr("app.services.post_media_dimensions.load_display_size_for", _down)
    post_id = await _create_post(
        auth_client, token, [{"url": uploaded["url"], "media_type": "image"}]
    )
    media = await _feed_media(auth_client, token, post_id)
    assert (media[0]["width"], media[0]["height"]) == (None, None)


async def test_story_upload_is_unchanged_and_writes_no_metadata(
    auth_client: AsyncClient, filesystem_media_env: Path
) -> None:
    auth = await _register(auth_client, "m03-story")
    body = await _upload(
        auth_client,
        auth["access_token"],
        _photo("JPEG", (400, 200), 6),
        "image/jpeg",
        path="/api/v1/stories/media",
    )
    assert body["url"].startswith("/api/v1/story-media/")
    assert _metadata_files(filesystem_media_env) == []


async def test_media_access_is_unchanged_for_a_post_carrying_dimensions(
    auth_client: AsyncClient,
) -> None:
    """La recherche d'autorisation par inclusion JSONB doit toujours trouver la
    publication, même quand son entrée porte `width` / `height`."""
    author = await _register(auth_client, "m03-author")
    viewer = await _register(auth_client, "m03-viewer")
    uploaded = await _upload(
        auth_client, author["access_token"], _photo("JPEG", (640, 480)), "image/jpeg"
    )
    post_id = await _create_post(
        auth_client, author["access_token"], [{"url": uploaded["url"], "media_type": "image"}]
    )
    media = await _feed_media(auth_client, author["access_token"], post_id)
    assert (media[0]["width"], media[0]["height"]) == (640, 480)

    allowed = await auth_client.get(uploaded["url"], headers=_headers(viewer["access_token"]))
    assert allowed.status_code == 200
    card = await auth_client.get(
        f"{uploaded['url']}?variant=card", headers=_headers(viewer["access_token"])
    )
    assert card.status_code == 200

    # Un média jamais publié reste invisible pour un tiers : 404 uniforme, inchangé.
    unpublished = await _upload(
        auth_client, author["access_token"], _photo("JPEG", (64, 64)), "image/jpeg"
    )
    hidden = await auth_client.get(unpublished["url"], headers=_headers(viewer["access_token"]))
    assert hidden.status_code == 404


# ── R2 SIMULÉ : publication immédiate, panne de la métadonnée ─────────────────


@pytest.fixture
def r2_media_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[MetadataOperationLimiter]:
    """Bascule l'environnement autouse vers R2 simulé, avec une limite neuve."""
    monkeypatch.setenv("STORY_MEDIA_STORAGE_BACKEND", "r2")
    monkeypatch.setenv("LOCAL_VIDEO_CDN_BASE_URL", "https://media.yunicity.city")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ENDPOINT", "https://r2.example.invalid")
    monkeypatch.setenv("LOCAL_VIDEO_R2_BUCKET", "bucket-test")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ACCESS_KEY_ID", "test-key-id")
    monkeypatch.setenv("LOCAL_VIDEO_R2_SECRET_ACCESS_KEY", "test-secret")
    limiter = MetadataOperationLimiter(metadata_operations.MAX_ACTIVE_OPERATIONS)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    # Cache vidé puis ROUVERT : fermer le cache refuse ensuite toute création.
    r2_metadata_store.close_metadata_clients()
    r2_metadata_store.open_metadata_clients()
    get_settings.cache_clear()
    yield limiter
    get_settings.cache_clear()
    r2_metadata_store.close_metadata_clients()
    r2_metadata_store.open_metadata_clients()


@contextlib.contextmanager
def _r2(client: MagicMock, create: Any = None) -> Iterator[None]:
    """Même double pour les originaux (session par défaut) et pour le client PRIVÉ des
    métadonnées ; `create` remplace la construction de ce dernier."""
    with (
        patch("boto3.client", return_value=client),
        patch.object(
            r2_metadata_store, "_create_client", side_effect=create or (lambda _t: client)
        ),
    ):
        yield


def _r2_double(store: dict[str, bytes], meta_error: Exception | None = None) -> MagicMock:
    """Double R2 adossé à un dictionnaire ; `meta_error` frappe l'écriture des SEULES
    clés `derived/meta/` — l'original, lui, est stocké normalement."""
    client = MagicMock()

    def put_object(**kwargs: Any) -> dict[str, Any]:
        if meta_error is not None and kwargs["Key"].startswith("derived/meta/"):
            raise meta_error
        store[kwargs["Key"]] = kwargs["Body"]
        return {}

    def get_object(**kwargs: Any) -> dict[str, Any]:
        if kwargs["Key"] not in store:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(store[kwargs["Key"]]), "ContentType": "image/jpeg"}

    client.put_object.side_effect = put_object
    client.get_object.side_effect = get_object
    return client


async def test_r2_ten_photos_published_right_after_upload_keep_their_dimensions(
    auth_client: AsyncClient, r2_media_env: MetadataOperationLimiter
) -> None:
    auth = await _register(auth_client, "m03-r2-now")
    token = auth["access_token"]
    store: dict[str, bytes] = {}
    sizes = [(400 + 10 * i, 300) for i in range(10)]
    with _r2(_r2_double(store)):
        uploaded = [
            await _upload(auth_client, token, _photo("JPEG", size), "image/jpeg")
            for size in sizes
        ]
        # Publication IMMÉDIATE, sans attente entre le dernier envoi et la création.
        post_id = await _create_post(
            auth_client, token, [{"url": u["url"], "media_type": "image"} for u in uploaded]
        )
        media = await _feed_media(auth_client, token, post_id)
    assert [(m["width"], m["height"]) for m in media] == sizes
    assert r2_media_env.active == 0


@pytest.mark.parametrize(
    "error",
    [
        EndpointConnectionError(endpoint_url="https://r2.example.invalid"),
        ReadTimeoutError(endpoint_url="https://r2.example.invalid"),
    ],
    ids=["refus", "delai-lecture"],
)
async def test_r2_metadata_write_outage_keeps_upload_and_post_successful(
    auth_client: AsyncClient,
    r2_media_env: MetadataOperationLimiter,
    caplog: pytest.LogCaptureFixture,
    error: Exception,
) -> None:
    auth = await _register(auth_client, f"m03-r2-{type(error).__name__[:8].lower()}")
    token = auth["access_token"]
    store: dict[str, bytes] = {}
    caplog.set_level("WARNING")
    with _r2(_r2_double(store, error)):
        uploaded = await _upload(auth_client, token, _photo("JPEG", (640, 480)), "image/jpeg")
        post_id = await _create_post(
            auth_client, token, [{"url": uploaded["url"], "media_type": "image"}]
        )
        media = await _feed_media(auth_client, token, post_id)
    assert [k for k in store if k.startswith("stories/")], "l'original doit être stocké"
    assert not [k for k in store if k.startswith("derived/")]
    assert (media[0]["width"], media[0]["height"]) == (None, None)
    assert f"story_media_metadata_write_failed error={type(error).__name__}" in caplog.text
    assert "r2.example.invalid" not in caplog.text


async def test_r2_metadata_client_construction_error_keeps_upload_and_post_successful(
    auth_client: AsyncClient,
    r2_media_env: MetadataOperationLimiter,
    caplog: pytest.LogCaptureFixture,
) -> None:
    auth = await _register(auth_client, "m03-r2-ctor")
    token = auth["access_token"]
    store: dict[str, bytes] = {}
    caplog.set_level("WARNING")

    def _broken(_target: object) -> MagicMock:
        raise ValueError("Invalid endpoint: https://r2.example.invalid")

    with _r2(_r2_double(store), _broken):
        uploaded = await _upload(auth_client, token, _photo("JPEG", (640, 480)), "image/jpeg")
        post_id = await _create_post(
            auth_client, token, [{"url": uploaded["url"], "media_type": "image"}]
        )
        media = await _feed_media(auth_client, token, post_id)
    assert [k for k in store if k.startswith("stories/")], "l'original doit être stocké"
    assert (media[0]["width"], media[0]["height"]) == (None, None)
    assert "story_media_metadata_operation_failed error=ValueError" in caplog.text
    assert "r2.example.invalid" not in caplog.text
    assert r2_media_env.active == 0
