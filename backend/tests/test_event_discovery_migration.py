"""EV-01 — 20261229_0072 is additive: one computed column, one index, nothing else."""

from __future__ import annotations

import asyncio
import io
import os
from datetime import UTC, datetime
from typing import Any

import asyncpg
import pytest
from alembic import command
from alembic.script import ScriptDirectory
from app.db.base import Base
from app.models.local_event import LocalEvent
from app.qa.guard import TEST_DB_ENV
from sqlalchemy import create_mock_engine, select
from sqlalchemy.exc import DBAPIError

from tests.conftest_event_discovery import OWNER_ID, Table, add_user, row
from tests.conftest_event_interest import alembic_config

pytestmark = pytest.mark.integration

BEFORE = "20261223_0071"
DISCOVERY = "20261229_0072"

_COLUMNS = """
SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
       a.attgenerated::text AS generated, pg_get_expr(d.adbin, d.adrelid) AS expression
FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = 'local_events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
"""
_OTHERS = """
SELECT 'index', indexdef FROM pg_indexes WHERE schemaname = 'public'
UNION ALL SELECT 'constraint', conrelid::regclass || ' ' || pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace
UNION ALL SELECT 'trigger', pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
UNION ALL SELECT 'column', table_name || '.' || column_name FROM information_schema.columns
  WHERE table_schema = 'public'
"""


def _run(action: Any) -> Any:
    async def _phase() -> Any:
        connection = await asyncpg.connect(os.environ[TEST_DB_ENV].replace("+asyncpg", ""))
        try:
            return await action(connection)
        finally:
            await connection.close()

    return asyncio.run(_phase())


async def _columns(connection: Any) -> dict[str, tuple[Any, ...]]:
    return {r["name"]: tuple(r)[1:] for r in await connection.fetch(_COLUMNS)}


async def _objects(connection: Any) -> set[tuple[str, str]]:
    return {tuple(r) for r in await connection.fetch(_OTHERS)}


async def _rows(connection: Any) -> list[dict[str, Any]]:
    found = [dict(r) for r in await connection.fetch("SELECT * FROM local_events ORDER BY id")]
    for item in found:
        item.pop("discovery_vector", None)
    return found


def test_it_is_the_only_new_revision() -> None:
    script = ScriptDirectory.from_config(alembic_config())
    assert script.get_heads() == [DISCOVERY]
    assert script.get_revision(DISCOVERY).down_revision == BEFORE


def test_it_adds_one_column_and_one_index_and_keeps_every_row(migration_env: None) -> None:
    async def _seed(connection: Any) -> None:
        await add_user(connection, OWNER_ID, city="Reims")
        now = datetime(2027, 1, 4, tzinfo=UTC)
        await Table(connection).add(
            row(1, now, title="Théâtre"), row(2, now, now, description="Cœur, été à Reims")
        )

    cfg = alembic_config()
    command.upgrade(cfg, BEFORE)
    _run(_seed)
    columns, objects, rows = _run(_columns), _run(_objects), _run(_rows)

    command.upgrade(cfg, DISCOVERY)
    after = _run(_columns)
    added = {name: after[name] for name in after.keys() - columns.keys()}
    assert {name: spec[:3] for name, spec in added.items()} == {
        "discovery_vector": ("tsvector", True, "s")
    }
    assert {name: after[name] for name in columns} == columns
    assert _run(_objects) - objects == {
        ("column", "local_events.discovery_vector"),
        (
            "index",
            "CREATE INDEX ix_local_events_discovery_vector ON public.local_events "
            "USING gin (discovery_vector)",
        ),
    }
    assert objects <= _run(_objects)
    assert _run(_rows) == rows

    command.downgrade(cfg, BEFORE)
    assert (_run(_columns), _run(_objects), _run(_rows)) == (columns, objects, rows)
    command.upgrade(cfg, DISCOVERY)
    assert _run(_columns) == after


def test_the_model_declares_the_column_of_the_migration(migration_env: None) -> None:
    """The rest of the suite builds its schema with ``create_all``."""
    command.upgrade(alembic_config(), DISCOVERY)
    migrated = _run(_columns)["discovery_vector"]
    statements: list[str] = []
    engine: Any = create_mock_engine(
        "postgresql://", lambda sql, *_a, **_k: statements.append(str(sql.compile(engine)))
    )
    Base.metadata.create_all(engine, checkfirst=False)
    wanted = [s for s in statements if "discovery_vector" in s]
    assert len(wanted) == 2, "the table and its index"

    async def _created(connection: Any) -> Any:
        await connection.execute("DROP TABLE local_events CASCADE")
        for statement in wanted:
            await connection.execute(statement)
        return (await _columns(connection))["discovery_vector"]

    assert _run(_created) == migrated


def test_it_gives_up_when_the_table_stays_busy(
    migration_env: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A long transaction must not leave every reader queued behind the migration."""
    cfg = alembic_config()
    command.upgrade(cfg, BEFORE)

    async def _upgrade_while_read(connection: Any) -> float:
        async with connection.transaction():
            await connection.fetch("SELECT id FROM local_events")
            started = asyncio.get_running_loop().time()
            with pytest.raises(Exception, match="lock timeout"):
                await asyncio.to_thread(command.upgrade, cfg, DISCOVERY)
            return asyncio.get_running_loop().time() - started

    assert _run(_upgrade_while_read) < 20
    assert "discovery_vector" not in _run(_columns)
    assert _run(lambda c: c.fetchval("SELECT version_num FROM alembic_version")) == BEFORE
    command.upgrade(cfg, DISCOVERY)
    assert "discovery_vector" in _run(_columns)


#: Slows one step down while the table is already held: ``table_rewrite`` fires just before
#: the rewrite, and the index is created in the transaction that rewrote the table.
_SLOW = """
CREATE FUNCTION slow_step() RETURNS event_trigger LANGUAGE plpgsql
AS $$ BEGIN PERFORM pg_sleep(60); END $$;
CREATE EVENT TRIGGER slow_step ON {event} EXECUTE FUNCTION slow_step();
"""


@pytest.mark.parametrize(
    ("event", "interrupted"),
    [
        ("table_rewrite", "ALTER TABLE local_events ADD COLUMN discovery_vector"),
        (
            "ddl_command_start WHEN TAG IN ('CREATE INDEX')",
            "CREATE INDEX ix_local_events_discovery_vector",
        ),
    ],
    ids=["rewrite", "index"],
)
def test_it_gives_up_when_a_step_takes_too_long(
    migration_env: None, event: str, interrupted: str
) -> None:
    """``lock_timeout`` bounds the wait for the table, not the work done once it is held."""
    cfg = alembic_config()
    command.upgrade(cfg, BEFORE)

    async def _seed(connection: Any) -> None:
        await add_user(connection, OWNER_ID, city="Reims")
        await Table(connection).add(row(1, datetime(2027, 1, 4, tzinfo=UTC), title="Théâtre"))

    _run(_seed)
    before = (_run(_columns), _run(_objects), _run(_rows))

    async def _upgrade_and_release(connection: Any) -> float:
        await connection.execute(_SLOW.format(event=event))
        started = asyncio.get_running_loop().time()
        try:
            with pytest.raises(DBAPIError, match="statement timeout") as failure:
                await asyncio.to_thread(command.upgrade, cfg, DISCOVERY)
            assert interrupted in str(failure.value)
            # NOWAIT: nothing holds the table any more.
            async with connection.transaction():
                await connection.execute("LOCK TABLE local_events IN ACCESS EXCLUSIVE MODE NOWAIT")
            return asyncio.get_running_loop().time() - started
        finally:
            await connection.execute("DROP EVENT TRIGGER slow_step; DROP FUNCTION slow_step()")

    assert 10 <= _run(_upgrade_and_release) < 25
    assert (_run(_columns), _run(_objects), _run(_rows)) == before
    assert _run(lambda c: c.fetchval("SELECT version_num FROM alembic_version")) == BEFORE
    command.upgrade(cfg, DISCOVERY)
    assert "discovery_vector" in _run(_columns)


def test_its_time_limit_ends_with_it(migration_env: None) -> None:
    """Later revisions run in the same transaction: they must not inherit the limit."""
    script = io.StringIO()
    cfg = alembic_config()
    cfg.output_buffer = script
    command.upgrade(cfg, f"{BEFORE}:{DISCOVERY}", sql=True)
    statements = [line for line in script.getvalue().splitlines() if "statement_timeout" in line]
    assert statements == [
        "SET LOCAL statement_timeout = '10s';",
        "SET LOCAL statement_timeout TO DEFAULT;",
    ]


def test_reading_events_does_not_load_the_column() -> None:
    assert "discovery_vector" not in str(select(LocalEvent))
