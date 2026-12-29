"""PRD-EVENT-INTEREST-01 — 20261223_0070 is additive and replayable; 0071 is the barrier."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from alembic import command
from alembic.script import ScriptDirectory
from app.core.config import get_settings
from app.db.event_interest_barrier import read_barrier_state
from app.db.session import dispose_db, get_engine, init_db
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from tests.conftest_event_interest import alembic_config, execute, scalar

pytestmark = pytest.mark.integration

BEFORE = "20261205_0069"
REVISIONS = "20261223_0070"
BARRIER = "20261223_0071"
HEAD = "20261229_0072"


def _run[T](factory: Callable[[], Awaitable[T]]) -> T:
    async def _phase() -> T:
        init_db(get_settings())
        try:
            return await factory()
        finally:
            await dispose_db()

    return asyncio.run(_phase())


async def _tables() -> set[str]:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        rows = await connection.execute(
            text("SELECT tablename FROM pg_tables WHERE tablename LIKE 'event_interest%'")
        )
        return {row[0] for row in rows}


async def _constraints(table: str) -> set[str]:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        rows = await connection.execute(
            text(
                "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
                "WHERE conrelid = to_regclass(:t)"
            ),
            {"t": table},
        )
        return {row[0] for row in rows}


async def _seed_interest() -> uuid.UUID:
    user_id, event_id, interest_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await execute(
        "INSERT INTO users (id, email, hashed_password, full_name, is_system_account, "
        "force_password_reset) VALUES (:id, 'migration@example.com', 'x', 'Fictif', false, false)",
        id=user_id,
    )
    await execute(
        "INSERT INTO local_events (id, created_by_user_id, title, city, starts_at, "
        "location_name) VALUES (:id, :u, 'Atelier', 'Reims', now(), 'Maison de quartier')",
        id=event_id,
        u=user_id,
    )
    await execute(
        "INSERT INTO event_interests (id, user_id, event_id) VALUES (:id, :u, :e)",
        id=interest_id,
        u=user_id,
        e=event_id,
    )
    return interest_id


async def _generation() -> Any:
    return await scalar("SELECT generation::text FROM event_interest_protocol")


def test_0070_adds_two_tables_and_leaves_existing_interests_alone(migration_env: None) -> None:
    """T23."""
    cfg = alembic_config()
    command.upgrade(cfg, BEFORE)
    interest_id = _run(_seed_interest)
    existing = {"event_interests"}
    assert _run(_tables) == existing

    command.upgrade(cfg, REVISIONS)
    added = {"event_interest_revisions", "event_interest_protocol"}
    assert _run(_tables) == existing | added
    assert _run(lambda: scalar("SELECT id FROM event_interests")) == interest_id
    assert _run(lambda: scalar("SELECT count(*) FROM event_interest_revisions")) == 0
    assert _run(lambda: _constraints("event_interest_revisions")) == {
        "PRIMARY KEY (user_id, event_id)",
        "CHECK ((revision >= 0))",
        "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
        "FOREIGN KEY (event_id) REFERENCES local_events(id) ON DELETE CASCADE",
    }
    first = _run(_generation)
    assert uuid.UUID(first)

    command.downgrade(cfg, BEFORE)
    assert _run(_tables) == existing
    assert _run(lambda: scalar("SELECT id FROM event_interests")) == interest_id

    # Replaying resets the revisions, so it must also change the generation.
    command.upgrade(cfg, REVISIONS)
    assert _run(_generation) != first


def test_protocol_table_holds_a_single_row(migration_env: None) -> None:
    command.upgrade(alembic_config(), REVISIONS)
    for row_id in (1, 2):
        with pytest.raises(IntegrityError):
            _run(
                lambda row_id=row_id: execute(  # type: ignore[misc]
                    "INSERT INTO event_interest_protocol (id, generation) VALUES (:id, :g)",
                    id=row_id,
                    g=uuid.uuid4(),
                )
            )


async def _version_and_barrier() -> tuple[str, bool, bool]:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        state = await connection.run_sync(read_barrier_state)
    version = await scalar("SELECT version_num FROM alembic_version")
    return version, state.trigger_present, state.is_effective


def test_a_normal_upgrade_installs_the_barrier_after_the_revisions(migration_env: None) -> None:
    """Deployments run ``alembic upgrade head``: delivering this revision installs it."""
    script = ScriptDirectory.from_config(alembic_config())
    assert script.get_heads() == [HEAD]
    assert [item.revision for item in script.iterate_revisions(HEAD, REVISIONS)] == [HEAD, BARRIER]
    command.upgrade(alembic_config(), REVISIONS)
    interest_id = _run(_seed_interest)
    assert _run(_version_and_barrier) == (REVISIONS, False, False)

    command.upgrade(alembic_config(), "head")
    assert _run(_version_and_barrier) == (HEAD, True, True)
    assert _run(lambda: scalar("SELECT id FROM event_interests")) == interest_id
