"""MEDIA-03 — bornes et repli des opérations de métadonnées (aucune base de données).

Verrouille :
- la limite de concurrence : admission sans attente, saturation → repli immédiat,
  place rendue par le THREAD (une opération qui dépasse son délai continue de compter),
  aucune file qui grossit, retour au repos ;
- le client R2 DÉDIÉ : délais et tentatives explicites, client des originaux inchangé ;
- le repli sur erreur réseau botocore (connexion refusée, délais de connexion et de
  lecture, connexion coupée), injectée sur la MÉTADONNÉE seulement, sans secret au
  journal ; et les délais réels de botocore contre un serveur local muet ;
- l'envoi : la réponse reste un succès quand l'écriture de la métadonnée échoue.

Stockage R2 SIMULÉ ou serveur TCP LOCAL (127.0.0.1) : aucun accès réseau extérieur.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import logging
import re
import socket
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import MagicMock, patch

import pytest
from app.core.config import get_settings
from app.models.user import User
from app.schemas.post import PostMediaItemInput
from app.services import post_media_dimensions
from app.services.story_media import display_size_store, metadata_operations, r2_metadata_store
from app.services.story_media.display_size_store import build_metadata_storage
from app.services.story_media.image_dimensions import DisplaySize
from app.services.story_media.metadata_operations import MetadataOperationLimiter
from app.services.story_media.r2_metadata_store import StoryMediaR2MetadataStore
from app.services.story_media.r2_storage import StoryMediaR2Storage
from app.services.story_media.storage_keys import build_story_media_key, story_media_metadata_key
from app.services.story_media_service import StoryMediaService
from botocore.exceptions import (  # type: ignore[import-untyped]
    ClientError,
    ConnectionClosedError,
    ConnectTimeoutError,
    EndpointConnectionError,
    ReadTimeoutError,
)
from fastapi import UploadFile
from PIL import Image
from starlette.datastructures import Headers

ENDPOINT = "https://r2.example.invalid"
ACCESS_KEY_ID = "test-key-id-media03"
SECRET = "test-secret-media03"


def _reset_metadata_clients() -> None:
    """Ferme et vide le cache, puis le ROUVRE : fermé, il refuserait toute création."""
    r2_metadata_store.close_metadata_clients()
    r2_metadata_store.open_metadata_clients()


@pytest.fixture(autouse=True)
def no_cached_metadata_client() -> Iterator[None]:
    """Aucun client de métadonnées hérité d'un autre test, et fermeture à la fin."""
    _reset_metadata_clients()
    yield
    _reset_metadata_clients()


@pytest.fixture
def fresh_limiter(monkeypatch: pytest.MonkeyPatch) -> MetadataOperationLimiter:
    """Limite NEUVE pour chaque test : aucune place héritée d'un autre test."""
    limiter = MetadataOperationLimiter(metadata_operations.MAX_ACTIVE_OPERATIONS)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    return limiter


async def _wait_until(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "état attendu non atteint"
        await asyncio.sleep(0.01)


# ── Limite de concurrence ────────────────────────────────────────────────────


def test_limiter_refuses_an_empty_capacity() -> None:
    with pytest.raises(ValueError):
        MetadataOperationLimiter(0)


@pytest.mark.asyncio
async def test_limiter_returns_the_value_and_comes_back_to_rest() -> None:
    limiter = MetadataOperationLimiter(2)
    outcome = await limiter.run(lambda: 42, timeout=1.0)
    assert (outcome.status, outcome.value) == ("done", 42)
    assert limiter.active == 0


@pytest.mark.asyncio
async def test_saturation_falls_back_at_once_without_queueing() -> None:
    limiter = MetadataOperationLimiter(3)
    release = threading.Event()
    started: list[int] = []

    def blocked() -> None:
        started.append(1)
        release.wait(5)

    try:
        first = [asyncio.create_task(limiter.run(blocked, timeout=5)) for _ in range(3)]
        await _wait_until(lambda: len(started) == 3)

        t0 = time.monotonic()
        burst = await asyncio.gather(*(limiter.run(blocked, timeout=5) for _ in range(50)))
        assert time.monotonic() - t0 < 0.5, "la saturation doit replier sans attendre"
        assert {o.status for o in burst} == {"saturated"}
        # Aucune des 50 n'a été soumise : rien n'attend dans le pool.
        assert len(started) == 3
        assert limiter.active == 3
    finally:
        release.set()
    assert {o.status for o in await asyncio.gather(*first)} == {"done"}
    await _wait_until(lambda: limiter.active == 0)


@pytest.mark.asyncio
async def test_an_operation_past_its_timeout_keeps_its_place_until_it_ends() -> None:
    limiter = MetadataOperationLimiter(1)
    release = threading.Event()
    finished = threading.Event()

    def slow() -> str:
        release.wait(5)
        finished.set()
        return "fin"

    t0 = time.monotonic()
    outcome = await limiter.run(slow, timeout=0.1)
    assert outcome.status == "timeout"
    assert time.monotonic() - t0 < 1.0
    # Toujours en cours : la place reste prise, une nouvelle opération est refusée.
    assert limiter.active == 1
    assert (await limiter.run(lambda: "x", timeout=1)).status == "saturated"

    release.set()
    assert finished.wait(5)
    await _wait_until(lambda: limiter.active == 0)
    # Récupération après saturation : la place libérée resert.
    assert (await limiter.run(lambda: "x", timeout=1)).status == "done"


@pytest.mark.asyncio
async def test_a_failure_is_logged_once_by_type_and_never_raised(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING)
    limiter = MetadataOperationLimiter(2)

    def broken() -> None:
        raise RuntimeError("https://r2.example.invalid/bucket/derived/meta/x.json")

    outcome = await limiter.run(broken, timeout=1)
    await asyncio.sleep(0)  # laisse passer le rappel de fin
    assert outcome.status == "failed"
    assert caplog.text.count("story_media_metadata_operation_failed error=RuntimeError") == 1
    assert "r2.example.invalid" not in caplog.text
    assert limiter.active == 0


@pytest.mark.asyncio
async def test_a_late_failure_after_timeout_is_logged_and_releases_its_place(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING)
    limiter = MetadataOperationLimiter(1)
    release = threading.Event()

    def late_failure() -> None:
        release.wait(5)
        raise ReadTimeoutError(endpoint_url=ENDPOINT)

    assert (await limiter.run(late_failure, timeout=0.05)).status == "timeout"
    release.set()
    await _wait_until(lambda: limiter.active == 0)
    await _wait_until(lambda: "error=ReadTimeoutError" in caplog.text)
    assert "never retrieved" not in caplog.text


# ── Client R2 DÉDIÉ ──────────────────────────────────────────────────────────


@pytest.fixture
def r2_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("APP_ENV", "dev")
    monkeypatch.setenv("STORY_MEDIA_STORAGE_BACKEND", "r2")
    monkeypatch.setenv("LOCAL_VIDEO_CDN_BASE_URL", "https://media.yunicity.city")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ENDPOINT", ENDPOINT)
    monkeypatch.setenv("LOCAL_VIDEO_R2_BUCKET", "bucket-test")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ACCESS_KEY_ID", ACCESS_KEY_ID)
    monkeypatch.setenv("LOCAL_VIDEO_R2_SECRET_ACCESS_KEY", SECRET)
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    monkeypatch.delenv("RAILWAY_PROJECT_ID", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


USER = uuid.uuid4()
SOURCE_KEY = build_story_media_key(USER, uuid.uuid4(), ".jpg")
META_KEY = story_media_metadata_key(SOURCE_KEY)


def test_metadata_client_has_explicit_bounds_and_originals_keep_theirs(r2_env: None) -> None:
    settings = get_settings()
    with patch("boto3.session.Session") as session_cls, patch("boto3.client") as default:
        StoryMediaR2MetadataStore(settings)
        # La session PAR DÉFAUT n'est jamais utilisée pour les métadonnées.
        default.assert_not_called()
        StoryMediaR2Storage(settings)
    meta_config = session_cls.return_value.client.call_args.kwargs["config"]
    original_config = default.call_args.kwargs["config"]

    assert meta_config.connect_timeout == r2_metadata_store.CONNECT_TIMEOUT_SECONDS == 1.0
    assert meta_config.read_timeout == r2_metadata_store.READ_TIMEOUT_SECONDS == 2.0
    assert meta_config.retries == {"total_max_attempts": 2, "mode": "standard"}
    assert meta_config.max_pool_connections == metadata_operations.MAX_ACTIVE_OPERATIONS

    # Originaux et variantes : réglages par défaut de botocore, INCHANGÉS.
    assert original_config.connect_timeout == 60
    assert original_config.read_timeout == 60
    assert original_config.retries is None


def test_build_metadata_storage_selects_the_dedicated_client(r2_env: None) -> None:
    with patch.object(r2_metadata_store, "_create_client", return_value=MagicMock()):
        assert isinstance(build_metadata_storage(get_settings()), StoryMediaR2MetadataStore)


def test_the_client_is_created_once_per_target_and_shared_between_threads(
    r2_env: None,
) -> None:
    created: list[object] = []

    def _create(_target: object) -> MagicMock:
        time.sleep(0.05)  # fenêtre de concurrence volontaire
        client = MagicMock()
        created.append(client)
        return client

    settings = get_settings()
    clients: list[object] = []
    with patch.object(r2_metadata_store, "_create_client", side_effect=_create):
        threads = [
            threading.Thread(
                target=lambda: clients.append(StoryMediaR2MetadataStore(settings)._client)
            )
            for _ in range(8)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
    assert len(created) == 1, "un seul client par destination"
    assert clients == [created[0]] * 8


def test_a_failed_construction_is_not_cached_and_close_releases_clients(r2_env: None) -> None:
    client = MagicMock()
    with patch.object(
        r2_metadata_store, "_create_client", side_effect=[OSError("boom"), client]
    ):
        with pytest.raises(OSError):
            StoryMediaR2MetadataStore(get_settings())
        assert StoryMediaR2MetadataStore(get_settings())._client is client
    r2_metadata_store.close_metadata_clients()
    client.close.assert_called_once_with()
    assert r2_metadata_store._clients == {}


def test_the_cache_key_never_holds_the_secret(r2_env: None) -> None:
    with patch.object(r2_metadata_store, "_create_client", return_value=MagicMock()):
        StoryMediaR2MetadataStore(get_settings())
    assert all(SECRET not in key and ACCESS_KEY_ID not in key for key in r2_metadata_store._clients)


NETWORK_ERRORS = [
    EndpointConnectionError(endpoint_url=ENDPOINT),
    ConnectTimeoutError(endpoint_url=ENDPOINT),
    ReadTimeoutError(endpoint_url=ENDPOINT),
    ConnectionClosedError(endpoint_url=ENDPOINT),
]
NETWORK_IDS = ["refus", "delai-connexion", "delai-lecture", "connexion-coupee"]


def _assert_no_secret(text: str) -> None:
    for secret in (ENDPOINT, "r2.example.invalid", ACCESS_KEY_ID, SECRET, META_KEY, str(USER)):
        assert secret not in text, f"fuite au journal : {secret}"


@pytest.mark.parametrize("error", NETWORK_ERRORS, ids=NETWORK_IDS)
def test_network_errors_on_metadata_write_are_contained(
    r2_env: None, caplog: pytest.LogCaptureFixture, error: Exception
) -> None:
    client = MagicMock()
    client.put_object.side_effect = error
    caplog.set_level(logging.INFO)
    with patch.object(r2_metadata_store, "_create_client", return_value=client):
        store = StoryMediaR2MetadataStore(get_settings())
    store.write_metadata(META_KEY, b"{}")  # ne lève pas
    assert f"story_media_metadata_write_failed error={type(error).__name__}" in caplog.text
    _assert_no_secret(caplog.text)


@pytest.mark.parametrize("error", NETWORK_ERRORS, ids=NETWORK_IDS)
def test_network_errors_on_metadata_read_fall_back(
    r2_env: None, caplog: pytest.LogCaptureFixture, error: Exception
) -> None:
    client = MagicMock()
    client.get_object.side_effect = error
    caplog.set_level(logging.INFO)
    with patch.object(r2_metadata_store, "_create_client", return_value=client):
        store = StoryMediaR2MetadataStore(get_settings())
    assert store.read_metadata(META_KEY) is None
    assert f"story_media_metadata_read_failed error={type(error).__name__}" in caplog.text
    _assert_no_secret(caplog.text)


def test_a_timeout_while_reading_the_body_falls_back(
    r2_env: None, caplog: pytest.LogCaptureFixture
) -> None:
    body = MagicMock()
    body.read.side_effect = ReadTimeoutError(endpoint_url=ENDPOINT)
    client = MagicMock()
    client.get_object.return_value = {"Body": body}
    caplog.set_level(logging.WARNING)
    with patch.object(r2_metadata_store, "_create_client", return_value=client):
        store = StoryMediaR2MetadataStore(get_settings())
    assert store.read_metadata(META_KEY) is None
    assert "story_media_metadata_read_failed error=ReadTimeoutError" in caplog.text


def test_absent_metadata_stays_silent(r2_env: None, caplog: pytest.LogCaptureFixture) -> None:
    client = MagicMock()
    client.get_object.side_effect = ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
    caplog.set_level(logging.INFO)
    with patch.object(r2_metadata_store, "_create_client", return_value=client):
        store = StoryMediaR2MetadataStore(get_settings())
    assert store.read_metadata(META_KEY) is None
    assert "metadata" not in caplog.text


# ── Délais RÉELS de botocore, contre un serveur local ────────────────────────


class _SilentServer:
    """Accepte les connexions TCP et ne répond jamais : un stockage figé."""

    def __init__(self) -> None:
        self._socket = socket.socket()
        self._socket.bind(("127.0.0.1", 0))
        self._socket.listen(16)
        self._socket.settimeout(0.2)
        self.port = self._socket.getsockname()[1]
        self.accepted = 0
        self._held: list[socket.socket] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._socket.accept()
            except TimeoutError:
                continue
            self.accepted += 1
            self._held.append(conn)

    def close(self) -> None:
        self._stop.set()
        self._thread.join(2)
        for conn in self._held:
            conn.close()
        self._socket.close()


#: Attente de botocore avant d'envoyer le corps d'un `PUT` (`Expect: 100-continue`),
#: observée à 1,0 s contre un serveur muet (botocore 1.43.29).
_EXPECT_CONTINUE_WAIT = 1.0


def _closed_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


@pytest.fixture
def short_network_bounds(monkeypatch: pytest.MonkeyPatch) -> None:
    """Mêmes mécanismes, délais raccourcis pour que le test reste bref."""
    monkeypatch.setattr(r2_metadata_store, "CONNECT_TIMEOUT_SECONDS", 0.3)
    monkeypatch.setattr(r2_metadata_store, "READ_TIMEOUT_SECONDS", 0.3)


def _local_store(monkeypatch: pytest.MonkeyPatch, port: int) -> StoryMediaR2MetadataStore:
    monkeypatch.setenv("LOCAL_VIDEO_R2_ENDPOINT", f"http://127.0.0.1:{port}")
    get_settings.cache_clear()
    return StoryMediaR2MetadataStore(get_settings())


def test_real_read_timeout_is_bounded_and_retried_exactly_as_configured(
    r2_env: None,
    short_network_bounds: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    server = _SilentServer()
    caplog.set_level(logging.WARNING)
    try:
        store = _local_store(monkeypatch, server.port)
        t0 = time.monotonic()
        store.write_metadata(META_KEY, b"{}")
        elapsed = time.monotonic() - t0
    finally:
        server.close()
    assert "story_media_metadata_write_failed error=ReadTimeoutError" in caplog.text
    # Deux tentatives : deux connexions, chacune coupée au délai de lecture.
    assert server.accepted == r2_metadata_store.MAX_ATTEMPTS == 2
    # Par tentative : attente `Expect: 100-continue` de botocore (1 s, non réglable)
    # puis délai de lecture ; plus une pause de reprise inférieure à 1 s.
    bound = r2_metadata_store.MAX_ATTEMPTS * (_EXPECT_CONTINUE_WAIT + 0.3) + 1.0
    assert elapsed < bound + 0.5, f"opération non bornée : {elapsed:.2f} s (borne {bound:.1f})"


def test_real_refused_connection_falls_back(
    r2_env: None,
    short_network_bounds: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING)
    store = _local_store(monkeypatch, _closed_port())
    t0 = time.monotonic()
    assert store.read_metadata(META_KEY) is None
    assert time.monotonic() - t0 < 3.0
    # Linux refuse aussitôt (`EndpointConnectionError`) ; Windows réessaie la connexion
    # au niveau TCP, et c'est alors le délai de connexion qui tranche.
    assert re.search(
        r"story_media_metadata_read_failed error=(EndpointConnectionError|ConnectTimeoutError)",
        caplog.text,
    )
    assert "127.0.0.1" not in caplog.text


# ── Envoi : la réponse reste un succès ───────────────────────────────────────


def _jpeg() -> UploadFile:
    buffer = io.BytesIO()
    Image.new("RGB", (400, 200)).save(buffer, format="JPEG")
    return UploadFile(
        file=io.BytesIO(buffer.getvalue()),
        filename="photo.jpg",
        headers=Headers({"content-type": "image/jpeg"}),
    )


def _r2_double(store: dict[str, bytes], meta_put: Callable[[], None] | None = None) -> MagicMock:
    """Double R2 adossé à un dictionnaire. `meta_put` s'exécute à la place de
    l'écriture des SEULES clés `derived/meta/` : l'original n'est jamais touché."""
    client = MagicMock()

    def put_object(**kwargs: Any) -> dict[str, Any]:
        if kwargs["Key"].startswith("derived/meta/") and meta_put is not None:
            meta_put()
        store[kwargs["Key"]] = kwargs["Body"]
        return {}

    def get_object(**kwargs: Any) -> dict[str, Any]:
        if kwargs["Key"] not in store:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(store[kwargs["Key"]])}

    client.put_object.side_effect = put_object
    client.get_object.side_effect = get_object
    return client


@contextlib.contextmanager
def _r2(
    client: MagicMock, create: Callable[[object], MagicMock] | None = None
) -> Iterator[MagicMock]:
    """Le même double sert les originaux (`boto3.client`, session par défaut) et les
    métadonnées (`_create_client`, session privée). `create` remplace la construction
    du client de métadonnées (lente, en erreur, comptée)."""
    factory = create if create is not None else (lambda _target: client)
    with (
        patch("boto3.client", return_value=client),
        patch.object(r2_metadata_store, "_create_client", side_effect=factory) as spy,
    ):
        yield spy


def _user() -> User:
    return cast(User, SimpleNamespace(id=uuid.uuid4()))


def _raiser(error: BaseException) -> Callable[[], None]:
    def _raise() -> None:
        raise error

    return _raise


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error", [*NETWORK_ERRORS, RuntimeError("inattendu")], ids=[*NETWORK_IDS, "inattendue"]
)
async def test_upload_succeeds_when_only_the_metadata_write_fails(
    r2_env: None,
    fresh_limiter: MetadataOperationLimiter,
    caplog: pytest.LogCaptureFixture,
    error: BaseException,
) -> None:
    store: dict[str, bytes] = {}
    caplog.set_level(logging.WARNING)
    with _r2(_r2_double(store, _raiser(error))):
        url, media_type = await StoryMediaService(get_settings()).upload_post_media(
            _user(), _jpeg()
        )
    assert media_type == "image" and url.startswith("/api/v1/story-media/")
    assert [k for k in store if k.startswith("stories/")], "l'original doit être stocké"
    assert not [k for k in store if k.startswith("derived/")]
    assert f"error={type(error).__name__}" in caplog.text
    _assert_no_secret(caplog.text)
    assert fresh_limiter.active == 0


@pytest.mark.asyncio
async def test_a_slow_metadata_write_bounds_the_upload_and_keeps_counting(
    r2_env: None,
    fresh_limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 0.1)
    release = threading.Event()
    store: dict[str, bytes] = {}
    caplog.set_level(logging.WARNING)
    def _slow_meta_put() -> None:
        release.wait(5)

    with _r2(_r2_double(store, _slow_meta_put)):
        t0 = time.monotonic()
        await StoryMediaService(get_settings()).upload_post_media(_user(), _jpeg())
        assert time.monotonic() - t0 < 1.0
        assert "story_media_display_size_store_degraded status=timeout" in caplog.text
        # L'écriture continue et occupe sa place jusqu'à sa fin réelle.
        assert fresh_limiter.active == 1
        release.set()
        await _wait_until(lambda: fresh_limiter.active == 0)
    assert [k for k in store if k.startswith("derived/meta/")], "l'écriture a abouti ensuite"


@pytest.mark.asyncio
async def test_a_saturated_limiter_skips_the_write_without_delaying_the_upload(
    r2_env: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    limiter = MetadataOperationLimiter(1)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    release = threading.Event()
    blocker = asyncio.create_task(limiter.run(lambda: release.wait(5), timeout=5))
    await _wait_until(lambda: limiter.active == 1)
    store: dict[str, bytes] = {}
    caplog.set_level(logging.WARNING)
    try:
        with _r2(_r2_double(store)):
            await StoryMediaService(get_settings()).upload_post_media(_user(), _jpeg())
    finally:
        release.set()
    await blocker
    assert "story_media_display_size_store_degraded status=saturated" in caplog.text
    assert [k for k in store if k.startswith("stories/")]
    assert not [k for k in store if k.startswith("derived/")]


# ── Construction du stockage de métadonnées : admise, isolée, bornée ─────────


def _items(*urls: str) -> list[PostMediaItemInput]:
    return [PostMediaItemInput(url=url, media_type="image") for url in urls]


def _count_builds(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Compte TOUTE construction du stockage de métadonnées (validation comprise)."""
    calls: list[int] = []
    real = display_size_store.build_metadata_storage

    def _spy(settings: Any) -> Any:
        calls.append(1)
        return real(settings)

    monkeypatch.setattr(display_size_store, "build_metadata_storage", _spy)
    return calls


@pytest.mark.asyncio
async def test_1_saturated_pool_never_calls_the_constructor(
    r2_env: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    limiter = MetadataOperationLimiter(1)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    builds = _count_builds(monkeypatch)
    release = threading.Event()
    blocker = asyncio.create_task(limiter.run(lambda: release.wait(5), timeout=5))
    await _wait_until(lambda: limiter.active == 1)
    user = _user()
    store: dict[str, bytes] = {}
    caplog.set_level(logging.WARNING)
    try:
        with _r2(_r2_double(store)) as constructor:
            url, _ = await StoryMediaService(get_settings()).upload_post_media(user, _jpeg())
            sizes = await post_media_dimensions.resolve_display_sizes(
                get_settings(), user.id, _items(url, url)
            )
            assert constructor.call_count == 0, "client construit malgré la saturation"
    finally:
        release.set()
    await blocker
    assert builds == [], "stockage construit pour une requête refusée"
    assert sizes == {}
    assert "story_media_display_size_store_degraded status=saturated" in caplog.text
    assert "post_media_dimensions_degraded photos=2 saturated=2" in caplog.text


@pytest.mark.asyncio
async def test_2_slow_constructor_keeps_the_loop_free_bounds_the_wait_and_keeps_its_place(
    r2_env: None,
    fresh_limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(metadata_operations, "LOOKUP_WAIT_SECONDS", 0.2)
    store: dict[str, bytes] = {}
    double = _r2_double(store)
    release = threading.Event()

    def _slow_constructor(_target: object) -> MagicMock:
        release.wait(5)  # construction BLOQUANTE, comme un vrai client lent à créer
        return double

    # Témoin de la boucle : si la construction s'y faisait, un tic manquerait.
    gaps: list[float] = []
    ticking = True

    async def _ticker() -> None:
        last = time.monotonic()
        while ticking:
            await asyncio.sleep(0.01)
            now = time.monotonic()
            gaps.append(now - last)
            last = now

    ticker = asyncio.create_task(_ticker())
    user = _user()
    caplog.set_level(logging.WARNING)
    try:
        with _r2(double, _slow_constructor) as constructor:
            t0 = time.monotonic()
            url, _ = await StoryMediaService(get_settings()).upload_post_media(user, _jpeg())
            upload_seconds = time.monotonic() - t0
            assert fresh_limiter.active == 1, "la construction en cours garde sa place"

            t1 = time.monotonic()
            sizes = await post_media_dimensions.resolve_display_sizes(
                get_settings(), user.id, _items(url)
            )
            create_seconds = time.monotonic() - t1
            # La lecture attend le verrou de construction DANS sa place : deux actives.
            assert fresh_limiter.active == 2

            release.set()
            await _wait_until(lambda: fresh_limiter.active == 0)
            assert constructor.call_count == 1, "un seul client, puis réutilisé"
    finally:
        release.set()
        ticking = False
        await ticker
    assert upload_seconds < 1.0 and create_seconds < 1.0
    assert sizes == {}
    assert max(gaps) < 0.25, f"boucle bloquée {max(gaps):.2f} s"
    assert "story_media_display_size_store_degraded status=timeout" in caplog.text
    assert "post_media_dimensions_degraded photos=1 saturated=0 timeout=1" in caplog.text
    # La construction a fini dans sa place : l'écriture a abouti ensuite.
    assert [k for k in store if k.startswith("derived/meta/")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [ValueError("Invalid endpoint: https://r2.example.invalid"), OSError("indisponible")],
    ids=["valeur", "systeme"],
)
async def test_3_constructor_error_keeps_upload_and_creation_successful(
    r2_env: None,
    fresh_limiter: MetadataOperationLimiter,
    caplog: pytest.LogCaptureFixture,
    error: Exception,
) -> None:
    store: dict[str, bytes] = {}
    user = _user()
    caplog.set_level(logging.WARNING)

    def _broken(_target: object) -> MagicMock:
        raise error

    with _r2(_r2_double(store), _broken):
        url, media_type = await StoryMediaService(get_settings()).upload_post_media(
            user, _jpeg()
        )
        sizes = await post_media_dimensions.resolve_display_sizes(
            get_settings(), user.id, _items(url)
        )
    assert media_type == "image" and [k for k in store if k.startswith("stories/")]
    assert not [k for k in store if k.startswith("derived/")]
    assert sizes == {}
    name = type(error).__name__
    assert caplog.text.count(f"story_media_metadata_operation_failed error={name}") == 2
    assert "story_media_display_size_store_degraded status=failed" in caplog.text
    assert "post_media_dimensions_degraded photos=1 saturated=0 timeout=0 failed=1" in caplog.text
    _assert_no_secret(caplog.text)
    assert fresh_limiter.active == 0
    assert r2_metadata_store._clients == {}, "une construction en échec n'est pas retenue"


@pytest.mark.asyncio
async def test_4_back_to_rest_then_an_immediate_publication_gets_its_dimensions(
    r2_env: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    limiter = MetadataOperationLimiter(2)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 0.1)
    store: dict[str, bytes] = {}
    double = _r2_double(store)
    release = threading.Event()
    slow = True

    def _constructor(_target: object) -> MagicMock:
        if slow:
            release.wait(5)
        return double

    user = _user()
    with _r2(double, _constructor):
        # Le service construit le client des ORIGINAUX : sous le double, donc ici.
        service = StoryMediaService(get_settings())
        # Saturation : deux constructions lentes occupent les deux places.
        await service.upload_post_media(user, _jpeg())
        await service.upload_post_media(user, _jpeg())
        assert limiter.active == 2
        refused, _ = await service.upload_post_media(user, _jpeg())
        assert limiter.active == 2

        # Retour au repos.
        slow = False
        release.set()
        await _wait_until(lambda: limiter.active == 0)

        # Publication IMMÉDIATE après un envoi normal : dimensions disponibles.
        monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 2.0)
        url, _ = await service.upload_post_media(user, _jpeg())
        sizes = await post_media_dimensions.resolve_display_sizes(
            get_settings(), user.id, _items(url, refused)
        )
    assert sizes == {url: DisplaySize(400, 200)}, "seule la photo refusée en est privée"
    assert limiter.active == 0
