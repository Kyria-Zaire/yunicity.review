"""CITIZEN-FOLLOW-01 — 20261205_0069 crée ``user_follows`` ; descente et remontée.

Base jetable vidée par ``migration_env`` puis construite par Alembic depuis la base.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from app.core.config import get_settings
from app.db.session import dispose_db, get_engine, init_db
from sqlalchemy import text

pytestmark = pytest.mark.integration

BACKEND_ROOT = Path(__file__).resolve().parents[1]
BEFORE = "20261126_0068"
FOLLOWS = "20261205_0069"


def _config() -> Config:
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    return cfg


def _run(coro_factory: Callable[[], Awaitable[object]]) -> object:
    async def _phase() -> object:
        init_db(get_settings())
        try:
            return await coro_factory()
        finally:
            await dispose_db()

    return asyncio.run(_phase())


async def _table_exists() -> bool:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        value = await connection.scalar(
            text("SELECT to_regclass('public.user_follows') IS NOT NULL")
        )
        return bool(value)


async def _constraints() -> dict[str, str]:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        rows = await connection.execute(
            text(
                "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint "
                "WHERE conrelid = 'public.user_follows'::regclass"
            )
        )
        return {row[0]: row[1] for row in rows.fetchall()}


async def _indexes() -> set[str]:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        rows = await connection.execute(
            text("SELECT indexname FROM pg_indexes WHERE tablename = 'user_follows'")
        )
        return {row[0] for row in rows.fetchall()}


def test_0069_creates_user_follows_and_downgrades_cleanly(migration_env: None) -> None:
    cfg = _config()
    command.upgrade(cfg, BEFORE)
    assert _run(_table_exists) is False

    command.upgrade(cfg, FOLLOWS)
    assert _run(_table_exists) is True
    constraints = _run(_constraints)
    assert isinstance(constraints, dict)
    assert constraints["uq_user_follows_pair"] == "UNIQUE (follower_id, followed_id)"
    assert constraints["ck_user_follows_not_self"] == "CHECK ((follower_id <> followed_id))"
    foreign_keys = [d for d in constraints.values() if d.startswith("FOREIGN KEY")]
    assert sorted(foreign_keys) == [
        "FOREIGN KEY (followed_id) REFERENCES users(id) ON DELETE CASCADE",
        "FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE",
    ]
    indexes = _run(_indexes)
    assert isinstance(indexes, set)
    assert "ix_user_follows_followed_id" in indexes

    command.downgrade(cfg, BEFORE)
    assert _run(_table_exists) is False

    # Remontée rejouable.
    command.upgrade(cfg, FOLLOWS)
    assert _run(_table_exists) is True


def test_0069_is_the_single_head(migration_env: None) -> None:
    command.upgrade(_config(), "head")
    engine_version = _run(_current_revision)
    assert engine_version == FOLLOWS


async def _current_revision() -> str:
    engine = get_engine()
    assert engine is not None
    async with engine.connect() as connection:
        value = await connection.scalar(text("SELECT version_num FROM alembic_version"))
        return str(value)
