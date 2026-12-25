"""Event interest tests (PRD-EVENT-INTEREST-01): MIGRATED schema, several connections.

The schema is built once per module by ``alembic upgrade head`` on the disposable
``yunicity_test_*`` database, never by ``create_all``: the generation row and the foreign
keys under test are the ones the migrations create.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from app.core.config import get_settings
from app.core.local_event_constants import LocalEventModerationStatus
from app.core.security import create_access_token
from app.db import event_interest_barrier
from app.db.session import dispose_db, get_engine, get_session_factory, init_db
from app.integrations.redis import close_redis, get_redis_client, init_redis
from app.main import create_app
from app.models.local_event import LocalEvent
from app.models.user import User
from httpx import ASGITransport, AsyncClient, Response
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.conftest_migration import _reset_schema_to_empty
from tests.qa_support import configure_destructive_qa_db

BACKEND_ROOT = Path(__file__).resolve().parents[1]
_TEST_JWT_SECRET = "test-secret-key-at-least-32-characters-long!!"

SetFlags = Callable[..., None]


def alembic_config() -> Config:
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    return cfg


def sessions() -> async_sessionmaker[AsyncSession]:
    factory = get_session_factory()
    assert factory is not None
    return factory


async def scalar(sql: str, **params: object) -> Any:
    async with sessions()() as session:
        return (await session.execute(text(sql), params)).scalar_one_or_none()


async def execute(sql: str, **params: object) -> None:
    async with sessions()() as session:
        await session.execute(text(sql), params)
        await session.commit()


@dataclass(frozen=True)
class Citizen:
    user_id: uuid.UUID
    headers: dict[str, str]


async def new_citizen() -> Citizen:
    user_id = uuid.uuid4()
    async with sessions()() as session:
        session.add(
            User(
                id=user_id,
                email=f"interet-{user_id.hex[:12]}@example.com",
                hashed_password="unused",
                full_name="Citoyen Fictif",
                city="Reims",
            )
        )
        await session.commit()
    return Citizen(user_id, {"Authorization": f"Bearer {create_access_token(user_id)}"})


async def new_event(creator: Citizen, **fields: Any) -> uuid.UUID:
    event_id = uuid.uuid4()
    values: dict[str, Any] = {
        "title": "Atelier fictif",
        "city": "Reims",
        "location_name": "Maison de quartier",
        "starts_at": datetime.now(UTC) + timedelta(days=3),
        "moderation_status": LocalEventModerationStatus.APPROVED.value,
        **fields,
    }
    async with sessions()() as session:
        session.add(LocalEvent(id=event_id, created_by_user_id=creator.user_id, **values))
        await session.commit()
    return event_id


@dataclass(frozen=True)
class Stored:
    """What the database holds for one pair; ``revision`` is ``None`` without a row."""

    interested: bool
    revision: int | None


async def stored(user_id: uuid.UUID, event_id: uuid.UUID) -> Stored:
    pair = {"u": user_id, "e": event_id}
    rows = await scalar(
        "SELECT count(*) FROM event_interests WHERE user_id = :u AND event_id = :e", **pair
    )
    assert rows in (0, 1)
    revision = await scalar(
        "SELECT revision FROM event_interest_revisions WHERE user_id = :u AND event_id = :e",
        **pair,
    )
    return Stored(rows == 1, revision)


class InterestApi:
    """One citizen, one event. ``generation`` is read once from the server."""

    def __init__(
        self, client: AsyncClient, citizen: Citizen, event_id: uuid.UUID, generation: str
    ) -> None:
        self._client = client
        self.citizen = citizen
        self.event_id = event_id
        self.generation = generation
        self.url = f"/api/v1/events/{event_id}/interest"

    def as_citizen(self, citizen: Citizen) -> InterestApi:
        return InterestApi(self._client, citizen, self.event_id, self.generation)

    async def get(self) -> Response:
        return await self._client.get(self.url, headers=self.citizen.headers)

    async def command(
        self, method: str, revision: object, generation: object | None = None
    ) -> Response:
        return await self._client.request(
            method,
            self.url,
            params={
                "expected_revision": str(revision),
                "expected_generation": str(generation or self.generation),
            },
            headers=self.citizen.headers,
        )

    async def put(self, revision: object, generation: object | None = None) -> Response:
        return await self.command("PUT", revision, generation)

    async def delete(self, revision: object, generation: object | None = None) -> Response:
        return await self.command("DELETE", revision, generation)

    async def post(self) -> Response:
        return await self._client.post(self.url, headers=self.citizen.headers)

    async def stored(self) -> Stored:
        return await stored(self.citizen.user_id, self.event_id)


async def wait_until_blocked(task: asyncio.Task[Any], timeout: float = 15.0) -> None:
    """Return once a connection waits for a lock. Fails if ``task`` ends first: the
    statement that should have waited did not."""
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        waiting = await scalar(
            "SELECT count(*) FROM pg_stat_activity "
            "WHERE datname = current_database() AND wait_event_type = 'Lock'"
        )
        if waiting:
            return
        if task.done():
            raise AssertionError(f"expected a lock wait, got {task.result()!r}")
        await asyncio.sleep(0.02)
    raise AssertionError("no lock waiter observed")


@pytest.fixture(scope="module")
def interest_schema() -> Iterator[None]:
    with pytest.MonkeyPatch.context() as patch:
        # Fail-closed: the guard runs before the destructive reset.
        database_url = configure_destructive_qa_db(patch)
        patch.setenv("JWT_SECRET_KEY", _TEST_JWT_SECRET)
        get_settings.cache_clear()
        asyncio.run(_reset_schema_to_empty(database_url))
        command.upgrade(alembic_config(), "head")
    get_settings.cache_clear()
    yield


@pytest.fixture
def set_flags(monkeypatch: pytest.MonkeyPatch) -> SetFlags:
    def _set(*, commands: bool | None, toggle_closed: bool | None) -> None:
        for name, value in (
            ("EVENT_INTEREST_COMMANDS_ENABLED", commands),
            ("EVENT_INTEREST_TOGGLE_CLOSED", toggle_closed),
        ):
            if value is None:
                monkeypatch.delenv(name, raising=False)
            else:
                monkeypatch.setenv(name, "true" if value else "false")
        get_settings.cache_clear()

    return _set


@pytest.fixture
async def interest_client(
    interest_schema: None, monkeypatch: pytest.MonkeyPatch, set_flags: SetFlags
) -> AsyncIterator[AsyncClient]:
    """Target state by default: commands open, historical ``POST`` closed."""
    configure_destructive_qa_db(monkeypatch)
    monkeypatch.setenv("JWT_SECRET_KEY", _TEST_JWT_SECRET)
    set_flags(commands=True, toggle_closed=True)
    settings = get_settings()
    if not settings.redis_url:
        pytest.skip("event interest commands require Redis (REDIS_URL)")
    init_db(settings)
    await init_redis(settings)
    redis = get_redis_client()
    assert redis is not None
    await redis.flushdb()
    transport = ASGITransport(app=create_app())
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield client
    await close_redis()
    await dispose_db()


async def _set_barrier(*, installed: bool) -> None:
    engine = get_engine()
    assert engine is not None
    async with engine.begin() as connection:
        await connection.run_sync(event_interest_barrier.uninstall_barrier)
        if installed:
            await connection.run_sync(event_interest_barrier.install_barrier)
        await connection.execute(
            text("UPDATE alembic_version SET version_num = :v"),
            {"v": "20261223_0071" if installed else "20261223_0070"},
        )


@pytest.fixture
async def without_barrier(interest_client: AsyncClient) -> AsyncIterator[None]:
    """The schema as it was before ``20261223_0071``, whatever the test then does."""
    await _set_barrier(installed=False)
    yield
    await _set_barrier(installed=True)


@pytest.fixture
def open_historical_toggle(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """For tests that only use the retired ``POST`` to create interests, on a schema
    built without migrations and therefore without the barrier."""
    monkeypatch.setenv("EVENT_INTEREST_TOGGLE_CLOSED", "false")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


NewInterest = Callable[..., Awaitable[InterestApi]]


@pytest.fixture
async def new_interest(interest_client: AsyncClient) -> NewInterest:
    async def _new(**event_fields: Any) -> InterestApi:
        citizen = await new_citizen()
        event_id = await new_event(citizen, **event_fields)
        generation = await scalar("SELECT generation::text FROM event_interest_protocol")
        return InterestApi(interest_client, citizen, event_id, str(generation))

    return _new
