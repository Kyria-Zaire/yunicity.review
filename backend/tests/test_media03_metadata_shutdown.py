"""MEDIA-03 — arrêt ORDONNÉ des opérations de métadonnées (aucune base de données).

Verrouille l'ordre : 1. admission fermée → 2. fin RÉELLE des opérations admises, hors
de la boucle → 3. cache fermé et vidé, clients fermés. Aucun client fermé pendant son
utilisation, aucun repeuplement du cache après nettoyage, et plusieurs cycles
`lifespan` dans le même processus.

Stockage R2 SIMULÉ : aucun accès réseau.
"""

from __future__ import annotations

import asyncio
import io
import logging
import threading
import time
from collections.abc import Iterator
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from app import main
from app.core.config import get_settings
from app.services import post_media_dimensions
from app.services.story_media import metadata_lifecycle, metadata_operations, r2_metadata_store
from app.services.story_media.image_dimensions import DisplaySize
from app.services.story_media.metadata_lifecycle import stop_metadata_operations
from app.services.story_media.metadata_operations import MetadataOperationLimiter
from app.services.story_media.r2_metadata_store import (
    MetadataClientsClosedError,
    StoryMediaR2MetadataStore,
)
from app.services.story_media_service import StoryMediaService
from botocore.exceptions import ClientError  # type: ignore[import-untyped]
from fastapi import FastAPI

from tests.test_media03_metadata_bounds import (
    ENDPOINT,
    _assert_no_secret,
    _items,
    _jpeg,
    _r2,
    _r2_double,
    _reset_metadata_clients,
    _user,
    _wait_until,
)


@pytest.fixture
def r2_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("APP_ENV", "dev")
    monkeypatch.setenv("STORY_MEDIA_STORAGE_BACKEND", "r2")
    monkeypatch.setenv("LOCAL_VIDEO_CDN_BASE_URL", "https://media.yunicity.city")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ENDPOINT", ENDPOINT)
    monkeypatch.setenv("LOCAL_VIDEO_R2_BUCKET", "bucket-test")
    monkeypatch.setenv("LOCAL_VIDEO_R2_ACCESS_KEY_ID", "test-key-id-media03")
    monkeypatch.setenv("LOCAL_VIDEO_R2_SECRET_ACCESS_KEY", "test-secret-media03")
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    monkeypatch.delenv("RAILWAY_PROJECT_ID", raising=False)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def limiter(monkeypatch: pytest.MonkeyPatch) -> Iterator[MetadataOperationLimiter]:
    """Limite NEUVE et cache vide et OUVERT, avant et après chaque test."""
    fresh = MetadataOperationLimiter(metadata_operations.MAX_ACTIVE_OPERATIONS)
    monkeypatch.setattr(metadata_operations, "metadata_operations", fresh)
    _reset_metadata_clients()
    yield fresh
    _reset_metadata_clients()


def _recording_client(
    events: list[str],
    store: dict[str, bytes],
    *,
    gate: threading.Event | None = None,
    gated: str = "",
) -> MagicMock:
    """Client de MÉTADONNÉES qui consigne ses appels et sa fermeture dans `events`.
    L'appel `gated` (`put` ou `get`) attend `gate` : une opération réellement active."""
    client = MagicMock(name="meta")

    def _hold(verb: str) -> None:
        if verb == gated and gate is not None:
            events.append(f"{verb}:start")
            gate.wait(5)

    def put_object(**kwargs: Any) -> dict[str, Any]:
        _hold("put")
        store[kwargs["Key"]] = kwargs["Body"]
        events.append("put:end")
        return {}

    def get_object(**kwargs: Any) -> dict[str, Any]:
        _hold("get")
        if kwargs["Key"] not in store:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        events.append("get:end")
        return {"Body": io.BytesIO(store[kwargs["Key"]])}

    client.put_object.side_effect = put_object
    client.get_object.side_effect = get_object
    client.close.side_effect = lambda: events.append("close")
    return client


async def _assert_loop_is_free() -> None:
    t0 = time.monotonic()
    await asyncio.sleep(0.01)
    assert time.monotonic() - t0 < 0.25, "boucle des requêtes bloquée"


def _stop_in_thread() -> asyncio.Task[None]:
    """Comme le `lifespan` : l'arrêt bloquant tourne HORS de la boucle."""
    return asyncio.create_task(asyncio.to_thread(stop_metadata_operations))


# ── Arrêt pendant une construction lente ─────────────────────────────────────


@pytest.mark.asyncio
async def test_stop_during_a_slow_construction_waits_for_it_then_closes_the_client(
    r2_env: None,
    limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 0.1)
    events: list[str] = []
    store: dict[str, bytes] = {}
    meta = _recording_client(events, store)
    gate = threading.Event()

    def _slow_constructor(_target: object) -> MagicMock:
        events.append("construct:start")
        gate.wait(5)
        events.append("construct:end")
        return meta

    caplog.set_level(logging.INFO)
    user = _user()
    with _r2(_r2_double(store), _slow_constructor) as constructor:
        service = StoryMediaService(get_settings())
        try:
            await service.upload_post_media(user, _jpeg())
            assert limiter.active == 1, "la construction lente occupe sa place"

            stop = _stop_in_thread()
            await _wait_until(lambda: not limiter.accepting)
            await _assert_loop_is_free()
            await asyncio.sleep(0.2)
            assert not stop.done(), "l'arrêt attend la fin réelle de la construction"
            assert "close" not in events

            # Admission refusée PENDANT l'arrêt : l'envoi réussit, rien n'est construit.
            url, media_type = await service.upload_post_media(user, _jpeg())
            assert media_type == "image" and url.startswith("/api/v1/story-media/")
            assert constructor.call_count == 1
            assert limiter.active == 1
        finally:
            gate.set()
        await asyncio.wait_for(stop, 5)

    # La construction finit, son écriture aboutit, PUIS le client est fermé.
    assert events == ["construct:start", "construct:end", "put:end", "close"]
    meta.close.assert_called_once_with()
    assert limiter.active == 0
    assert r2_metadata_store._clients == {}
    assert "story_media_display_size_store_degraded status=closed" in caplog.text
    assert "story_media_metadata_operations_stopped" in caplog.text


# ── Arrêt pendant une lecture ou une écriture active ─────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize("verb", ["put", "get"], ids=["ecriture", "lecture"])
async def test_stop_during_an_active_operation_never_closes_the_client_under_it(
    r2_env: None,
    limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    verb: str,
) -> None:
    monkeypatch.setattr(metadata_operations, "UPLOAD_WRITE_WAIT_SECONDS", 0.1)
    monkeypatch.setattr(metadata_operations, "LOOKUP_WAIT_SECONDS", 0.1)
    events: list[str] = []
    store: dict[str, bytes] = {}
    gate = threading.Event()
    meta = _recording_client(events, store, gate=gate, gated=verb)
    settings = get_settings()
    user = _user()

    with _r2(_r2_double(store), lambda _target: meta):
        service = StoryMediaService(settings)
        try:
            if verb == "get":
                url, _ = await service.upload_post_media(user, _jpeg())  # écriture normale
                sizes = await post_media_dimensions.resolve_display_sizes(
                    settings, user.id, _items(url)
                )
                assert sizes == {}, "l'appelant a cessé d'attendre (délai)"
            else:
                await service.upload_post_media(user, _jpeg())
            assert f"{verb}:start" in events and limiter.active == 1

            stop = _stop_in_thread()
            await _wait_until(lambda: not limiter.accepting)
            await _assert_loop_is_free()
            await asyncio.sleep(0.2)
            assert not stop.done(), "l'arrêt attend l'opération en cours"
            assert "close" not in events, "client fermé pendant son utilisation"
        finally:
            gate.set()
        await asyncio.wait_for(stop, 5)

    assert events[-3:] == [f"{verb}:start", f"{verb}:end", "close"]
    meta.close.assert_called_once_with()
    assert limiter.active == 0
    assert r2_metadata_store._clients == {}


# ── Après l'arrêt : repos, cache vide, chaque client fermé, aucun repeuplement ─


def test_after_stop_every_created_client_is_closed_and_nothing_refills_the_cache(
    r2_env: None,
    limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    created: list[MagicMock] = []

    def _create(_target: object) -> MagicMock:
        client = MagicMock()
        created.append(client)
        return client

    with patch.object(r2_metadata_store, "_create_client", side_effect=_create):
        StoryMediaR2MetadataStore(get_settings())
        monkeypatch.setenv("LOCAL_VIDEO_R2_BUCKET", "autre-bucket")  # 2e destination
        get_settings.cache_clear()
        StoryMediaR2MetadataStore(get_settings())
        assert len(r2_metadata_store._clients) == 2
        # Un échec de fermeture n'empêche pas de fermer les autres.
        created[0].close.side_effect = OSError(f"indisponible {ENDPOINT}")

        stop_metadata_operations()

        assert len(created) == 2
        for client in created:
            client.close.assert_called_once_with()
        assert limiter.active == 0
        assert r2_metadata_store._clients == {}

        # Aucun repeuplement après nettoyage, même par un appel hors du pool.
        with pytest.raises(MetadataClientsClosedError):
            StoryMediaR2MetadataStore(get_settings())
        assert len(created) == 2 and r2_metadata_store._clients == {}

    assert "story_media_metadata_client_close_failed error=OSError" in caplog.text
    _assert_no_secret(caplog.text)


# ── Admission refusée pendant l'arrêt ────────────────────────────────────────


@pytest.mark.asyncio
async def test_admission_is_refused_at_once_during_shutdown_and_nothing_is_submitted(
    limiter: MetadataOperationLimiter,
) -> None:
    gate = threading.Event()
    started: list[int] = []

    def _blocked() -> None:
        started.append(1)
        gate.wait(5)

    first = asyncio.create_task(limiter.run(_blocked, timeout=5))
    await _wait_until(lambda: limiter.active == 1)
    try:
        stop = _stop_in_thread()
        await _wait_until(lambda: not limiter.accepting)

        t0 = time.monotonic()
        burst = await asyncio.gather(*(limiter.run(_blocked, timeout=5) for _ in range(20)))
        assert time.monotonic() - t0 < 0.5, "le refus doit être immédiat"
        assert {o.status for o in burst} == {"closed"}
        assert len(started) == 1, "aucune opération refusée n'est soumise"
        assert limiter.active == 1
        assert not stop.done()
    finally:
        gate.set()
    assert (await first).status == "done"
    await asyncio.wait_for(stop, 5)
    assert limiter.active == 0
    # Après l'arrêt : toujours fermée, jusqu'au prochain démarrage.
    assert (await limiter.run(lambda: 1, timeout=1)).status == "closed"


@pytest.mark.asyncio
async def test_after_stop_upload_and_creation_fall_back_without_building_anything(
    r2_env: None,
    limiter: MetadataOperationLimiter,
    caplog: pytest.LogCaptureFixture,
) -> None:
    store: dict[str, bytes] = {}
    stop_metadata_operations()
    user = _user()
    caplog.set_level(logging.WARNING)
    with _r2(_r2_double(store)) as constructor:
        url, media_type = await StoryMediaService(get_settings()).upload_post_media(
            user, _jpeg()
        )
        sizes = await post_media_dimensions.resolve_display_sizes(
            get_settings(), user.id, _items(url)
        )
        assert constructor.call_count == 0
    assert media_type == "image" and [k for k in store if k.startswith("stories/")]
    assert not [k for k in store if k.startswith("derived/")]
    assert sizes == {}
    assert "story_media_display_size_store_degraded status=closed" in caplog.text
    assert (
        "post_media_dimensions_degraded photos=1 saturated=0 timeout=0 failed=0 closed=1"
        in caplog.text
    )
    assert r2_metadata_store._clients == {}


def test_waiting_for_rest_requires_a_closed_admission(limiter: MetadataOperationLimiter) -> None:
    with pytest.raises(RuntimeError):
        limiter.wait_until_idle()


# ── Plusieurs cycles `lifespan` dans le même processus ───────────────────────


@pytest.mark.asyncio
async def test_two_lifespan_cycles_reopen_then_stop_in_order_off_the_loop(
    r2_env: None,
    limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _noop_async(*_args: object) -> None:
        return None

    monkeypatch.setattr(main, "configure_logging", lambda _s: None)
    monkeypatch.setattr(main, "init_sentry", lambda _s: False)
    monkeypatch.setattr(main, "init_db", lambda _s: None)
    monkeypatch.setattr(main, "init_redis", _noop_async)
    monkeypatch.setattr(main, "close_redis", _noop_async)
    monkeypatch.setattr(main, "dispose_db", _noop_async)

    stop_threads: list[int] = []
    real_stop = metadata_lifecycle.stop_metadata_operations

    def _spy_stop() -> None:
        stop_threads.append(threading.get_ident())
        real_stop()

    monkeypatch.setattr(metadata_lifecycle, "stop_metadata_operations", _spy_stop)

    store: dict[str, bytes] = {}
    created: list[MagicMock] = []

    def _create(_target: object) -> MagicMock:
        client = _r2_double(store)
        created.append(client)
        return client

    user = _user()
    with _r2(_r2_double(store), _create):
        service = StoryMediaService(get_settings())
        for cycle in range(2):
            async with main.lifespan(FastAPI()):
                assert limiter.accepting
                url, _ = await service.upload_post_media(user, _jpeg())
                sizes = await post_media_dimensions.resolve_display_sizes(
                    get_settings(), user.id, _items(url)
                )
                assert sizes == {url: DisplaySize(400, 200)}, f"cycle {cycle}"
            assert not limiter.accepting and limiter.active == 0
            assert r2_metadata_store._clients == {}
            created[cycle].close.assert_called_once_with()

    assert len(created) == 2, "un client par cycle, recréé après réouverture"
    assert len(stop_threads) == 2
    assert threading.get_ident() not in stop_threads, "arrêt exécuté dans la boucle"
