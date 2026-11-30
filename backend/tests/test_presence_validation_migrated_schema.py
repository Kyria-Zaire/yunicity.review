"""PASSPORT-PRESENCE-01C — lock plan on the MIGRATED schema (review of 48aa1a27).

The rest of the presence suite builds its schema with ``Base.metadata.create_all``. Here
the schema is built by ``alembic upgrade head`` on an empty database, so foreign keys,
their ``ON DELETE`` actions and the order of their triggers are the migrated ones.

Indirect dependency under test: ``users`` -(CASCADE)-> ``local_events.created_by_user_id``
-(SET NULL)-> ``presence_campaigns.local_event_id``. Deleting an event's creator updates
the campaign row the confirmation locks, although the campaign has no foreign key to
that account.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncGenerator, AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from app.core.config import get_settings
from app.db.seeds.auth_rbac import seed_auth_rbac
from app.db.seeds.passport_tiers import seed_passport_tiers
from app.db.seeds.reims_neighborhoods import seed_reims_neighborhoods
from app.db.seeds.reims_neighborhoods_v2_editorial import seed_reims_neighborhoods_v2_editorial
from app.db.seeds.reims_neighborhoods_v2_hero_assets import seed_reims_neighborhoods_v2_hero_assets
from app.db.seeds.stamp_definitions import seed_stamp_definitions
from app.db.session import dispose_db, get_session_factory, init_db
from app.integrations.redis import close_redis, get_redis_client, init_redis
from app.main import create_app
from app.repositories.presence_validation_repository import PresenceValidationRepository
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from tests.conftest_rbac import RbacUserFactory
from tests.test_presence_validation_api import (
    _TEST_PEPPER,
    _TEST_RATE_LIMIT_PEPPER,
    _assert_rejected,
    _confirm,
    _db_clock,
    _delete_user,
    _factory,
    _operations,
    _participant,
    _presences,
    _qr,
    _scenario,
    _session_rows,
    _wait_for_lock_waiters,
)

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]

BACKEND_ROOT = Path(__file__).resolve().parents[1]
_EVENT_CREATOR_FK = "local_events_created_by_user_id_fkey"
#: Tables whose rows a confirmation locks (or re-reads under lock).
_LOCKED_TABLES = (
    "users",
    "presence_agent_assignments",
    "presence_campaigns",
    "passports",
    "presence_sessions",
    "presence_registrations",
)


# ------------------------------------------------------------------ fixtures


@pytest.fixture
def auth_env(auth_env: None, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Flag on before the application is built (routes are mounted at startup)."""
    monkeypatch.setenv("PRESENCE_VALIDATION_ENABLED", "true")
    monkeypatch.setenv("PRESENCE_TOKEN_PEPPER", _TEST_PEPPER)
    monkeypatch.setenv("RATE_LIMIT_KEY_PEPPER", _TEST_RATE_LIMIT_PEPPER)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def migrated_schema(auth_env: None, migration_env: None) -> None:
    """Empty database (``migration_env``), then every migration up to the head."""
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    command.upgrade(cfg, "head")


@pytest.fixture
async def auth_client(migrated_schema: None) -> AsyncGenerator[AsyncClient, None]:
    """Same client as ``conftest_auth.auth_client``, WITHOUT recreating the schema from
    the ORM models: the migrated schema is kept as is."""
    settings = get_settings()
    init_db(settings)
    await init_redis(settings)
    session_factory = get_session_factory()
    assert session_factory is not None
    async with session_factory() as session:
        await seed_auth_rbac(session)
        await seed_passport_tiers(session)
        await seed_stamp_definitions(session)
        await seed_reims_neighborhoods(session)
        await seed_reims_neighborhoods_v2_editorial(session)
        await seed_reims_neighborhoods_v2_hero_assets(session)
        await session.commit()
    application = create_app()
    async with AsyncClient(transport=ASGITransport(app=application), base_url="http://test") as c:
        yield c
    await close_redis()
    await dispose_db()


@pytest.fixture(autouse=True)
async def _clear_redis_rate_limits(auth_client: AsyncClient) -> AsyncIterator[None]:
    _ = auth_client
    redis = get_redis_client()
    assert redis is not None, "presence requires Redis (D2 of 01B)"
    await redis.flushdb()
    yield
    await redis.flushdb()


# ------------------------------------------------------------------- helpers


async def _scalar(sql: str, params: dict[str, Any] | None = None) -> Any:
    async with _factory()() as session:
        return (await session.execute(text(sql), params or {})).scalar_one()


async def _execute(sql: str, params: dict[str, Any] | None = None) -> None:
    async with _factory()() as session:
        await session.execute(text(sql), params or {})
        await session.commit()


async def _event_of(creator_id: uuid.UUID, campaign_id: uuid.UUID) -> uuid.UUID:
    """A local event created by ``creator_id``, linked to the campaign."""
    starts_at = await _db_clock()
    event_id = uuid.uuid4()
    await _execute(
        "INSERT INTO local_events (id, created_by_user_id, title, city, starts_at, "
        "location_name) VALUES (:id, :u, 'Atelier', 'Reims', :s, 'Maison de quartier')",
        {"id": event_id, "u": creator_id, "s": starts_at},
    )
    await _execute(
        "UPDATE presence_campaigns SET local_event_id = :e WHERE id = :c",
        {"e": event_id, "c": campaign_id},
    )
    return event_id


async def _users_delete_trigger_order() -> list[str]:
    """Tables of the two ``users`` delete actions at stake, in firing order (PostgreSQL
    fires triggers of the same event in name order, and the names carry OIDs)."""
    async with _factory()() as session:
        rows = (
            await session.execute(
                text(
                    "SELECT c.conrelid::regclass::text FROM pg_trigger t "
                    "JOIN pg_constraint c ON c.oid = t.tgconstraint "
                    "JOIN pg_attribute a ON a.attrelid = c.conrelid "
                    "AND a.attnum = ANY (c.conkey) "
                    "WHERE t.tgrelid = 'users'::regclass AND t.tgfoid = "
                    "ANY (ARRAY['\"RI_FKey_cascade_del\"'::regproc, "
                    "'\"RI_FKey_setnull_del\"'::regproc]) "
                    "AND ((c.conrelid = 'local_events'::regclass "
                    "AND a.attname = 'created_by_user_id') "
                    "OR (c.conrelid = 'presence_registrations'::regclass "
                    "AND a.attname = 'changed_by_user_id')) "
                    "ORDER BY t.tgname"
                )
            )
        ).all()
    return [row[0] for row in rows]


async def _recreate_the_event_creator_fk() -> None:
    """Same constraint, created again: its triggers get new OIDs, so they now fire AFTER
    the registration ones. A long-lived database can have either order."""
    await _execute(
        f"ALTER TABLE local_events DROP CONSTRAINT {_EVENT_CREATOR_FK}, "
        f"ADD CONSTRAINT {_EVENT_CREATOR_FK} FOREIGN KEY (created_by_user_id) "
        "REFERENCES users (id) ON DELETE CASCADE"
    )


def _registration_editor_after_the_first_discovery(
    monkeypatch: pytest.MonkeyPatch, campaign_id: uuid.UUID, editor_id: uuid.UUID
) -> list[int]:
    """The event creator becomes the registration editor right after the first unlocked
    read of the registration. Returns the discovery counter (one per attempt)."""
    original = PresenceValidationRepository.registration_state
    discoveries: list[int] = []

    async def _read_then_edit(
        self: PresenceValidationRepository,
        campaign_id_: uuid.UUID,
        user_id: uuid.UUID,
        *,
        lock: bool,
    ) -> Any:
        result = await original(self, campaign_id_, user_id, lock=lock)
        if not lock:
            discoveries.append(1)
            if len(discoveries) == 1:
                await _execute(
                    "UPDATE presence_registrations SET changed_by_user_id = :u "
                    "WHERE campaign_id = :c",
                    {"u": editor_id, "c": campaign_id},
                )
        return result

    monkeypatch.setattr(PresenceValidationRepository, "registration_state", _read_then_edit)
    return discoveries


# --------------------------------------------------------------------- tests


@pytest.mark.parametrize("trigger_order", ["as_migrated", "event_cascade_last"])
async def test_deleting_an_event_creator_turned_registration_editor_never_deadlocks(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    trigger_order: str,
) -> None:
    """The campaign belongs to an event; its creator becomes the registration editor
    after the confirmation's first read. The confirmation waits on the participant's
    Passport (held by a blocker) while the creator's hard deletion runs. Both
    transactions must complete: no deadlock, whatever the order in which the deletion
    reaches the campaign (through the event) and the registration."""
    s = await _scenario(auth_client, rbac_user_factory)
    creator = await rbac_user_factory()
    await _event_of(creator.user_id, s.campaign_id)
    if trigger_order == "event_cascade_last":
        await _recreate_the_event_creator_fk()
    expected_order = ["local_events", "presence_registrations"]
    if trigger_order == "event_cascade_last":
        expected_order.reverse()
    assert await _users_delete_trigger_order() == expected_order
    discoveries = _registration_editor_after_the_first_discovery(
        monkeypatch, s.campaign_id, creator.user_id
    )

    async with _factory()() as blocker:
        await blocker.execute(
            text("SELECT id FROM passports WHERE id = :p FOR UPDATE"), {"p": s.passport_id}
        )
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)  # the confirmation waits on the Passport
        assert discoveries == [1]
        deletion = asyncio.create_task(_delete_user(creator.user_id))
        await _wait_for_lock_waiters(2)  # the deletion waits on the confirmation
        await blocker.commit()
    response, deleted = await asyncio.wait_for(
        asyncio.gather(confirmation, deletion, return_exceptions=True), timeout=30
    )

    assert not isinstance(deleted, BaseException), repr(deleted)
    assert not isinstance(response, BaseException), repr(response)
    assert response.status_code == 201, response.text
    # The event's creator was in the lock plan from the first attempt: no restart.
    assert discoveries == [1]
    assert len(await _presences(s.campaign_id)) == 1
    (operation,) = await _operations(s.campaign_id)
    assert operation.result == "posted"
    # The deletion ran to its end: account gone, event gone, references set to NULL.
    assert await _scalar("SELECT count(*) FROM users WHERE id = :u", {"u": creator.user_id}) == 0
    assert (
        await _scalar(
            "SELECT local_event_id FROM presence_campaigns WHERE id = :c", {"c": s.campaign_id}
        )
        is None
    )
    assert (
        await _scalar(
            "SELECT changed_by_user_id FROM presence_registrations WHERE campaign_id = :c",
            {"c": s.campaign_id},
        )
        is None
    )


@pytest.mark.parametrize("path", ["campaign_closed", "full"])
async def test_the_event_creator_account_is_awaited_before_the_business_rows(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, path: str
) -> None:
    """The event creator's deletion holds its ``users`` row and is stopped on its own
    Passport (first cascade). The confirmation, refusal before any lookup or full path,
    must wait on that account BEFORE locking the assignment or the campaign; once the
    deletion committed (event gone, link set to NULL), it answers as usual."""
    s = await _scenario(auth_client, rbac_user_factory)
    creator, creator_passport = await _participant(
        auth_client, rbac_user_factory, full_name="Camille Organisatrice"
    )
    await _event_of(creator.user_id, s.campaign_id)
    if path == "campaign_closed":
        await _execute(
            "UPDATE presence_campaigns SET status = 'closed' WHERE id = :c", {"c": s.campaign_id}
        )

    async with _factory()() as blocker:
        await blocker.execute(
            text("SELECT id FROM passports WHERE id = :p FOR UPDATE"), {"p": creator_passport}
        )
        deletion = asyncio.create_task(_delete_user(creator.user_id))
        await _wait_for_lock_waiters(1)
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(2)  # the confirmation waits on the creator account
        assert not confirmation.done()
        await blocker.commit()
    await asyncio.wait_for(deletion, timeout=15)
    response = await asyncio.wait_for(confirmation, timeout=15)

    assert (
        await _scalar(
            "SELECT local_event_id FROM presence_campaigns WHERE id = :c", {"c": s.campaign_id}
        )
        is None
    )
    if path == "full":
        assert response.status_code == 201, response.text
        assert len(await _presences(s.campaign_id)) == 1
        return
    body = _assert_rejected(response, "PRESENCE_CAMPAIGN_NOT_OPEN", 409)
    (operation,) = await _operations(s.campaign_id)
    assert (str(operation.id), operation.result) == (body["operation_id"], "rejected")
    assert await _presences(s.campaign_id) == []
    assert all(row.consumed_at is None for row in await _session_rows(s.passport_id))


async def test_an_event_link_changed_before_the_campaign_lock_restarts_before_the_next_wait(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The campaign is linked to another event, created by another account, between the
    discovery and the campaign lock. The event creator is checked as soon as the
    campaign is locked: the attempt restarts BEFORE waiting on the Passport (held by a
    blocker), with the new creator locked first."""
    s = await _scenario(auth_client, rbac_user_factory)
    first_creator = await rbac_user_factory()
    late_creator = await rbac_user_factory()
    await _event_of(first_creator.user_id, s.campaign_id)
    original_find = PresenceValidationRepository.find_session
    lookups: list[int] = []

    async def _find_then_relink(self: PresenceValidationRepository, digest: Any) -> Any:
        result = await original_find(self, digest)
        lookups.append(1)
        if len(lookups) == 1:
            await _event_of(late_creator.user_id, s.campaign_id)
        return result

    monkeypatch.setattr(PresenceValidationRepository, "find_session", _find_then_relink)
    async with _factory()() as blocker:
        await blocker.execute(
            text("SELECT id FROM passports WHERE id = :p FOR UPDATE"), {"p": s.passport_id}
        )
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        assert len(lookups) == 2  # restarted at the campaign lock, not after the wait
        await blocker.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)
    assert response.status_code == 201, response.text
    assert len(lookups) == 2
    assert len(await _presences(s.campaign_id)) == 1


async def test_every_indirect_cascade_from_users_to_a_locked_table_is_in_the_lock_plan() -> None:
    """Guard on the MIGRATED catalog: every chain ``users`` -(CASCADE)-> table ->
    (CASCADE / SET NULL / SET DEFAULT) -> table the confirmation locks. A new chain must
    be added to the lock plan (and to this list); the direct references are guarded by
    ``test_every_users_reference_of_a_locked_table_is_in_the_lock_plan``."""
    async with _factory()() as session:
        rows = (
            await session.execute(
                text(
                    "WITH RECURSIVE fk AS ("
                    " SELECT c.conrelid::regclass::text AS child,"
                    " c.confrelid::regclass::text AS parent, a.attname AS col,"
                    " c.confdeltype::text AS act"
                    " FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid"
                    " AND a.attnum = ANY (c.conkey) WHERE c.contype = 'f'),"
                    " walk(tbl, path, depth) AS ("
                    " SELECT child, child || '.' || col || ':' || act, 1 FROM fk"
                    " WHERE parent = 'users' AND act = 'c'"
                    " UNION ALL"
                    " SELECT fk.child, w.path || ' > ' || fk.child || '.' || fk.col || ':'"
                    " || fk.act, w.depth + 1 FROM walk w JOIN fk ON fk.parent = w.tbl"
                    " WHERE w.depth < 5 AND w.path LIKE '%\\:c' AND fk.act IN ('c', 'n', 'd')"
                    " AND fk.child <> w.tbl)"
                    " SELECT DISTINCT path FROM walk"
                    " WHERE depth > 1 AND tbl = ANY (:locked)"
                ),
                {"locked": list(_LOCKED_TABLES)},
            )
        ).all()
    assert sorted(row[0] for row in rows) == [
        # Creator of the campaign's event: locked before the campaign (review of 48aa1a27).
        "local_events.created_by_user_id:c > presence_campaigns.local_event_id:n",
        # Participant's own Passport and sessions: participant locked first, then the
        # Passport before its sessions.
        "passports.user_id:c > presence_sessions.passport_id:c",
    ]
