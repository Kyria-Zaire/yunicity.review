"""Event discovery tests (EV-01): the real route on a MIGRATED PostgreSQL.

These proofs are worth nothing when skipped, so a missing PostgreSQL or Redis is a
FAILURE. Only a run that declares itself unit-only (``YUNICITY_UNIT_ONLY=1``, Backend CI)
skips them; Docker CI runs them.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import asyncpg
import pytest
from alembic import command
from app.core.config import get_settings
from app.core.security import create_access_token
from app.db.session import dispose_db, init_db
from app.integrations.redis import close_redis, get_redis_client, init_redis
from app.main import create_app
from app.qa.guard import TEST_DB_ENV
from app.services import event_discovery_service
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient, Response

from tests.conftest_event_interest import alembic_config
from tests.conftest_migration import _reset_schema_to_empty
from tests.qa_support import configure_destructive_qa_db

EVENTS = "/api/v1/events"
DAYS = "/api/v1/events/days"
PARIS = ZoneInfo("Europe/Paris")
OWNER_ID = uuid.UUID("e7010000-0000-4000-8000-000000000001")
UNIT_ONLY_ENV = "YUNICITY_UNIT_ONLY"
_TEST_JWT_SECRET = "test-secret-key-at-least-32-characters-long!!"
_MODEL = Path(__file__).parent / "fixtures" / "event_discovery_model.json"

Row = dict[str, Any]


def model_situations() -> list[dict[str, Any]]:
    """Fictional events of the mobile team, with the pages and days its model expects."""
    situations: list[dict[str, Any]] = json.loads(_MODEL.read_text(encoding="utf-8"))
    return situations


def event_id(number: int) -> uuid.UUID:
    return uuid.UUID(f"00000000-0000-4000-8000-{number:012d}")


def instant(iso: str) -> datetime:
    return datetime.fromisoformat(iso).astimezone(UTC)


def paris(day: date, at: str = "00:00") -> datetime:
    return datetime.combine(day, time.fromisoformat(at), PARIS).astimezone(UTC)


def row(number: int, starts_at: datetime, ends_at: datetime | None = None, **fields: Any) -> Row:
    return {
        "id": event_id(number),
        "title": f"Moment fictif {number}",
        "description": None,
        "city": "Reims",
        "location_name": "Lieu fictif",
        "starts_at": starts_at,
        "ends_at": ends_at,
        "moderation_status": "approved",
        "is_cancelled": False,
        **fields,
    }


def model_rows(situation: Mapping[str, Any]) -> list[Row]:
    return [
        {
            **{key: value for key, value in item.items() if key != "key"},
            "id": uuid.UUID(item["id"]),
            "starts_at": instant(item["starts_at"]),
            "ends_at": instant(item["ends_at"]) if item["ends_at"] else None,
        }
        for item in situation["rows"]
    ]


class Table:
    """A SECOND connection, outside the application, that writes and commits on its own."""

    def __init__(self, connection: Any) -> None:
        self.connection = connection

    async def replace(self, rows: Sequence[Row]) -> None:
        await self.connection.execute("DELETE FROM local_events")
        await self.add(*rows)

    async def add(self, *rows: Row) -> None:
        for columns in {tuple(item) for item in rows}:
            names = ", ".join(("created_by_user_id", *columns))
            slots = ", ".join(f"${index}" for index in range(1, len(columns) + 2))
            await self.connection.executemany(
                f"INSERT INTO local_events ({names}) VALUES ({slots})",
                [(OWNER_ID, *item.values()) for item in rows if tuple(item) == columns],
            )

    async def update(self, target: uuid.UUID, **fields: Any) -> None:
        assignments = ", ".join(f"{name} = ${n}" for n, name in enumerate(fields, start=2))
        done = await self.connection.execute(
            f"UPDATE local_events SET {assignments} WHERE id = $1", target, *fields.values()
        )
        assert done == "UPDATE 1"

    async def delete(self, target: uuid.UUID) -> None:
        assert (
            await self.connection.execute("DELETE FROM local_events WHERE id = $1", target)
            == "DELETE 1"
        )


class Discovery:
    """The API as the app calls it, with the clock of the server in the hands of the test."""

    def __init__(self, client: AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
        self.client = client
        self._monkeypatch = monkeypatch

    def at(self, now: datetime) -> None:
        self._monkeypatch.setattr(event_discovery_service, "utc_now", lambda: now)

    async def get(
        self, path: str = EVENTS, headers: Mapping[str, str] | None = None, **params: Any
    ) -> Response:
        return await self.client.get(path, params=params, headers=dict(headers or {}))

    async def page(self, **params: Any) -> dict[str, Any]:
        response = await self.get(**{"city": "Reims", **params})
        assert response.status_code == 200, response.text
        body: dict[str, Any] = response.json()
        return body

    async def days(self, **params: Any) -> dict[str, Any]:
        response = await self.get(DAYS, **{"city": "Reims", **params})
        assert response.status_code == 200, response.text
        body: dict[str, Any] = response.json()
        return body

    async def read_all(self, **params: Any) -> list[dict[str, Any]]:
        pages = [await self.page(**params)]
        while pages[-1]["next_cursor"]:
            assert len(pages) < 60, "endless pagination"
            pages.append(await self.page(**params, cursor=pages[-1]["next_cursor"]))
        return pages


def ids(*pages: Mapping[str, Any]) -> list[str]:
    return [item["id"] for page in pages for item in page["items"]]


def refusal(response: Response) -> tuple[int, str | None]:
    return response.status_code, response.json().get("code")


def _require_postgres() -> None:
    if os.environ.get(TEST_DB_ENV, "").strip():
        return
    if os.environ.get(UNIT_ONLY_ENV) == "1":
        pytest.skip("unit-only run: event discovery is proven by Docker CI")
    pytest.fail(
        f"event discovery needs PostgreSQL ({TEST_DB_ENV}); "
        f"set {UNIT_ONLY_ENV}=1 to skip it knowingly"
    )


@pytest.fixture(scope="module")
def discovery_app() -> Iterator[FastAPI]:
    _require_postgres()
    with pytest.MonkeyPatch.context() as patch:
        # Fail-closed: the guard runs before the destructive reset.
        database_url = configure_destructive_qa_db(patch)
        patch.setenv("JWT_SECRET_KEY", _TEST_JWT_SECRET)
        get_settings.cache_clear()
        asyncio.run(_reset_schema_to_empty(database_url))
        command.upgrade(alembic_config(), "head")
        app = create_app()
    get_settings.cache_clear()
    yield app


@pytest.fixture
async def discovery(
    discovery_app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[Discovery]:
    configure_destructive_qa_db(monkeypatch)
    monkeypatch.setenv("JWT_SECRET_KEY", _TEST_JWT_SECRET)
    get_settings.cache_clear()
    settings = get_settings()
    init_db(settings)
    await init_redis(settings)
    redis = get_redis_client()
    assert redis is not None, "event discovery needs Redis (REDIS_URL)"
    await redis.flushdb()
    transport = ASGITransport(app=discovery_app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield Discovery(client, monkeypatch)
    await close_redis()
    await dispose_db()


@pytest.fixture
async def table(discovery: Discovery) -> AsyncIterator[Table]:
    url = os.environ[TEST_DB_ENV].replace("+asyncpg", "")
    connection = await asyncpg.connect(url)
    try:
        await connection.execute("DELETE FROM local_events")
        await add_user(connection, OWNER_ID, city="Reims")
        yield Table(connection)
    finally:
        await connection.close()


async def add_user(connection: Any, user_id: uuid.UUID, *, city: str | None) -> dict[str, str]:
    await connection.execute(
        "INSERT INTO users (id, email, hashed_password, full_name, city, is_active, "
        "is_system_account, force_password_reset) "
        "VALUES ($1, $2, 'unused', 'Citoyen Fictif', $3, true, false, false) "
        "ON CONFLICT (id) DO NOTHING",
        user_id,
        f"decouverte-{user_id.hex}@example.com",
        city,
    )
    return {"Authorization": f"Bearer {create_access_token(user_id)}"}


@pytest.fixture
def no_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    """For readings longer than the quota. The quota has its own tests."""
    monkeypatch.setattr("app.api.v1.event_discovery.EVENT_DISCOVERY_RATE_LIMIT", 1_000_000)


NOW = datetime(2027, 1, 4, 9, 24, tzinfo=UTC)
TODAY = date(2027, 1, 4)
HOUR = timedelta(hours=1)
