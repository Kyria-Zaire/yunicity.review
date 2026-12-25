"""PRD-EVENT-INTEREST-01 (P3, option A) — candidate write barrier, B1…B17.

The barrier is NOT part of the deployed migrations: these tests install it on the
disposable database through the held revision ``20261223_0071``.

Scope of the role tests: roles created here, on a local PostgreSQL. The rights of the
Preview database account are UNKNOWN and nothing below says anything about them.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import uuid
from collections.abc import AsyncIterator, Awaitable
from typing import Any

import asyncpg
import pytest
from alembic import command
from app.core.config import get_settings
from app.db import event_interest_barrier as barrier
from app.db.session import get_engine
from app.models.local_event import EventInterest, LocalEvent
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from tests.conftest_event_interest import (
    BACKEND_ROOT,
    Citizen,
    InterestApi,
    NewInterest,
    SetFlags,
    Stored,
    alembic_config,
    execute,
    new_citizen,
    new_event,
    scalar,
    sessions,
    stored,
    wait_until_blocked,
)
from tests.test_event_interest_concurrency import Pause

pytestmark = pytest.mark.integration

WITHOUT, WITH = "20261223_0070", "20261223_0071"
REFUSED = barrier.REFUSED_SQLSTATE

_INSERT = "INSERT INTO event_interests (id, user_id, event_id) VALUES (:id, :u, :e)"
_DELETE = "DELETE FROM event_interests WHERE user_id = :u AND event_id = :e"


def _engine_connection() -> Any:
    engine = get_engine()
    assert engine is not None
    return engine.connect()


async def _state() -> barrier.BarrierState:
    async with _engine_connection() as connection:
        state: barrier.BarrierState = await connection.run_sync(barrier.read_barrier_state)
        return state


async def _install() -> None:
    """The real path: Alembic, its lock, its transaction (own thread and event loop)."""
    await asyncio.to_thread(command.upgrade, alembic_config(with_held_revisions=True), WITH)


async def _uninstall() -> None:
    await asyncio.to_thread(command.downgrade, alembic_config(with_held_revisions=True), WITHOUT)


async def _version() -> str:
    return str(await scalar("SELECT version_num FROM alembic_version"))


async def _assert_nothing_installed() -> None:
    assert await _state() == barrier.BarrierState(False, False, False)
    assert await _version() == WITHOUT


@pytest.fixture
async def clean_barrier(new_interest: NewInterest) -> AsyncIterator[None]:
    """No barrier before, none after, whatever the test did."""
    await _assert_nothing_installed()
    yield
    async with _engine_connection() as connection:
        await connection.run_sync(barrier.uninstall_barrier)
        await connection.execute(
            text("UPDATE alembic_version SET version_num = :v"), {"v": WITHOUT}
        )
        await connection.commit()


@pytest.fixture
async def installed(clean_barrier: None) -> None:
    await _install()
    assert (await _state()).is_effective


async def _refused(operation: Awaitable[Any]) -> None:
    with pytest.raises(DBAPIError) as caught:
        await operation
    assert barrier.is_barrier_refusal(caught.value), caught.value


def _pair(api: InterestApi) -> dict[str, uuid.UUID]:
    return {"u": api.citizen.user_id, "e": api.event_id}


async def _direct_insert(api: InterestApi) -> None:
    await execute(_INSERT, id=uuid.uuid4(), **_pair(api))


async def _historical_toggle(session: AsyncSession, api: InterestApi) -> None:
    """What the ``POST`` of ``ac89d226`` does to the table: ORM add or delete, no
    revision, no marker."""
    row = (
        await session.execute(
            select(EventInterest).where(
                EventInterest.user_id == api.citizen.user_id,
                EventInterest.event_id == api.event_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        session.add(EventInterest(user_id=api.citizen.user_id, event_id=api.event_id))
    else:
        await session.delete(row)
    await session.flush()


# --- B1, B2, B3 : who may write -----------------------------------------------------


async def test_unmarked_writes_are_refused(new_interest: NewInterest, installed: None) -> None:
    """B1."""
    api = await new_interest()
    await _refused(_direct_insert(api))
    assert (await api.put(0)).status_code == 200
    await _refused(execute(_DELETE, **_pair(api)))
    await _refused(
        execute(
            "UPDATE event_interests SET updated_at = now() WHERE user_id = :u AND event_id = :e",
            **_pair(api),
        )
    )
    assert await api.stored() == Stored(True, 1)


async def test_commands_pass_and_both_generations_of_post_are_refused(
    new_interest: NewInterest, installed: None, set_flags: SetFlags
) -> None:
    """B2 and N5: even with its switch forgotten open, the ``POST`` cannot write."""
    api = await new_interest()
    assert (await api.put(0)).status_code == 200
    assert (await api.delete(1)).status_code == 200

    set_flags(commands=True, toggle_closed=None)
    response = await api.post()
    assert (response.status_code, response.json()["code"]) == (405, "EVENT_INTEREST_TOGGLE_RETIRED")
    assert await api.stored() == Stored(False, 2)

    async with sessions()() as session:
        await _refused(_historical_toggle(session, api))
    assert await api.stored() == Stored(False, 2)

    assert (await api.put(2)).status_code == 200
    async with sessions()() as session:
        await _refused(_historical_toggle(session, api))
    assert await api.stored() == Stored(True, 3)


@pytest.mark.parametrize("ending", ["commit", "rollback"])
async def test_the_marker_dies_with_its_transaction(
    new_interest: NewInterest, installed: None, ending: str
) -> None:
    """B3 — connections are pooled and reused."""
    api = await new_interest()
    async with _engine_connection() as connection:
        backend = await connection.scalar(text("SELECT pg_backend_pid()"))
        await connection.execute(text(barrier.AUTHORIZE_WRITES_SQL))
        await connection.execute(text(_INSERT), {"id": uuid.uuid4(), **_pair(api)})
        await getattr(connection, ending)()

        assert await connection.scalar(text("SELECT pg_backend_pid()")) == backend
        other = await new_event(api.citizen)
        await _refused(
            connection.execute(
                text(_INSERT), {"id": uuid.uuid4(), "u": api.citizen.user_id, "e": other}
            )
        )


# --- B4, B5, B13, B14 : cascades ------------------------------------------------------


async def _interested_in_someone_elses_event(api: InterestApi) -> tuple[Citizen, InterestApi]:
    """``api.citizen`` created the event; another citizen is interested in it."""
    other = await new_citizen()
    theirs = api.as_citizen(other)
    assert (await theirs.put(0)).status_code == 200
    return other, theirs


@pytest.mark.parametrize("parent", ["user", "event"])
async def test_deleting_a_parent_cascades(
    new_interest: NewInterest, installed: None, parent: str
) -> None:
    """B4."""
    api = await new_interest()
    other, theirs = await _interested_in_someone_elses_event(api)
    if parent == "user":
        await execute("DELETE FROM users WHERE id = :u", u=other.user_id)
        assert await scalar("SELECT count(*) FROM local_events WHERE id = :e", e=api.event_id) == 1
    else:
        await execute("DELETE FROM local_events WHERE id = :e", e=api.event_id)
        assert await scalar("SELECT count(*) FROM users WHERE id = :u", u=other.user_id) == 1
    assert await theirs.stored() == Stored(False, None)


async def test_two_step_cascade_reaches_other_peoples_interests(
    new_interest: NewInterest, installed: None
) -> None:
    """B13 — account, then its events, then the interests of others in them."""
    api = await new_interest()
    await api.put(0)
    other, theirs = await _interested_in_someone_elses_event(api)
    await execute("DELETE FROM users WHERE id = :u", u=api.citizen.user_id)
    assert await scalar("SELECT count(*) FROM local_events WHERE id = :e", e=api.event_id) == 0
    assert await theirs.stored() == Stored(False, None)
    assert await scalar("SELECT count(*) FROM users WHERE id = :u", u=other.user_id) == 1


async def test_known_limit_orm_deletion_of_an_event_is_refused(
    new_interest: NewInterest, installed: None
) -> None:
    """B5 — the ORM deletes the interests first, while both parents still exist. No
    application code does this today; a future one must leave the cascade to the base."""
    api = await new_interest()
    await api.put(0)
    async with sessions()() as session:
        event = await session.get(LocalEvent, api.event_id)
        assert event is not None
        await session.refresh(event, ["interests"])
        await session.delete(event)
        await _refused(session.flush())
    assert await api.stored() == Stored(True, 1)


async def test_failure_inside_a_cascade_leaves_no_partial_effect(
    new_interest: NewInterest, installed: None
) -> None:
    """B14 — the second of two interests fails: the first one, the event and the account
    all come back."""
    api = await new_interest()
    await api.put(0)
    _, theirs = await _interested_in_someone_elses_event(api)
    await execute(
        "CREATE FUNCTION evint_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN "
        "IF (SELECT count(*) FROM public.event_interests WHERE event_id = OLD.event_id) < 2 "
        "THEN RAISE EXCEPTION 'provoked'; END IF; RETURN OLD; END $$"
    )
    await execute(
        "CREATE TRIGGER evint_test_fail BEFORE DELETE ON event_interests "
        "FOR EACH ROW EXECUTE FUNCTION evint_test_fail()"
    )
    try:
        for statement, params in (
            ("DELETE FROM local_events WHERE id = :e", {"e": api.event_id}),
            ("DELETE FROM users WHERE id = :u", {"u": api.citizen.user_id}),
        ):
            with pytest.raises(DBAPIError, match="provoked"):
                await execute(statement, **params)
            assert await api.stored() == Stored(True, 1)
            assert await theirs.stored() == Stored(True, 1)
    finally:
        await execute("DROP FUNCTION evint_test_fail() CASCADE")


# --- B6, B7, B17 : cut-off point -------------------------------------------------------


async def test_installation_waits_for_a_transaction_that_already_wrote(
    new_interest: NewInterest, clean_barrier: None
) -> None:
    """B6 — its write is a real one, committed before the cut-off."""
    api = await new_interest()
    async with sessions()() as old:
        await _historical_toggle(old, api)
        installation = asyncio.create_task(_install())
        await wait_until_blocked(installation)
        await old.commit()
    await installation
    assert (await _state()).is_effective
    assert (await api.stored()).interested is True


async def test_transaction_that_only_read_is_refused_when_it_writes(
    new_interest: NewInterest, clean_barrier: None
) -> None:
    """B7 — it neither delays the installation nor escapes it."""
    api = await new_interest()
    async with sessions()() as old:
        await old.execute(select(EventInterest).where(EventInterest.event_id == api.event_id))
        await _install()
        await _refused(_historical_toggle(old, api))
    assert await api.stored() == Stored(False, None)


async def test_prepared_write_waiting_during_the_installation_is_refused(
    new_interest: NewInterest, clean_barrier: None
) -> None:
    """B17 — the statement was prepared and used before the barrier existed."""
    api = await new_interest()
    earlier = await new_event(api.citizen)
    dsn = (get_settings().database_url or "").replace("+asyncpg", "")
    old = await asyncpg.connect(dsn)
    try:
        statement = await old.prepare(
            "INSERT INTO event_interests (id, user_id, event_id) VALUES ($1, $2, $3)"
        )
        await statement.fetch(uuid.uuid4(), api.citizen.user_id, earlier)
        async with _engine_connection() as installer:
            await installer.run_sync(barrier.install_barrier)
            write = asyncio.create_task(
                statement.fetch(uuid.uuid4(), api.citizen.user_id, api.event_id)
            )
            await wait_until_blocked(write)
            await installer.commit()
        with pytest.raises(asyncpg.PostgresError) as caught:
            await write
        assert caught.value.sqlstate == REFUSED
    finally:
        await old.close()
    assert await api.stored() == Stored(False, None)
    assert (await stored(api.citizen.user_id, earlier)).interested is True


# --- B8, B9, B10, B12 : failures, removal, presence -------------------------------------


async def test_installation_gives_up_cleanly_after_its_lock_timeout(
    new_interest: NewInterest, clean_barrier: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """B8."""
    monkeypatch.setattr(barrier, "INSTALL_LOCK_TIMEOUT_MS", 300)
    api, waiting = await new_interest(), await new_interest()
    async with sessions()() as old:
        await _historical_toggle(old, api)
        installation = asyncio.create_task(_install())
        await wait_until_blocked(installation)
        # A write that queued behind the installation goes through once it gave up.
        queued = asyncio.create_task(_direct_insert(waiting))
        with pytest.raises(DBAPIError) as caught:
            await installation
        assert getattr(caught.value.orig, "sqlstate", None) == "55P03"
        await queued
        await _assert_nothing_installed()
        await old.commit()
    assert (await api.stored()).interested and (await waiting.stored()).interested
    await _install()
    assert (await _state()).is_effective


_KILLED_INSTALLER = """
import sys, time
from alembic import command
from app.db import event_interest_barrier as barrier
from tests.conftest_event_interest import alembic_config
original = barrier.install_barrier
def install(connection):
    print("before", flush=True)
    original(connection)
    print("created", flush=True)
    time.sleep(120)
barrier.install_barrier = install
command.upgrade(alembic_config(with_held_revisions=True), "20261223_0071")
"""


def _start_installer() -> subprocess.Popen[str]:
    return subprocess.Popen(
        [sys.executable, "-c", _KILLED_INSTALLER],
        cwd=BACKEND_ROOT,
        env=dict(os.environ),
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )


async def _read_line(process: subprocess.Popen[str]) -> str:
    assert process.stdout is not None
    return (await asyncio.wait_for(asyncio.to_thread(process.stdout.readline), 60)).strip()


async def _no_other_connection() -> None:
    """The server has noticed the dead client and dropped its session and its locks."""
    for _ in range(500):
        others = await scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
            "AND query LIKE '%event_interests_write_barrier%' AND pid <> pg_backend_pid()"
        )
        if others == 0:
            return
        await asyncio.sleep(0.02)
    raise AssertionError("the killed installer still holds a session")


@pytest.mark.parametrize("moment", ["while_waiting", "created_not_committed"])
async def test_killed_installer_leaves_nothing_and_can_be_retried(
    new_interest: NewInterest, clean_barrier: None, moment: str
) -> None:
    """B9 — the operating system process is really killed."""
    api = await new_interest()
    process: subprocess.Popen[str] | None = None
    try:
        async with sessions()() as old:
            if moment == "while_waiting":
                await _historical_toggle(old, api)
            process = _start_installer()
            assert await _read_line(process) == "before"
            if moment == "while_waiting":
                await _wait_for_installer_lock()
            else:
                assert await _read_line(process) == "created"
            process.kill()
            process.wait(30)
            await old.commit()
        await _no_other_connection()
        await _assert_nothing_installed()
        await asyncio.wait_for(_install(), 60)
        assert (await _state()).is_effective
    finally:
        if process is not None:
            process.kill()
            process.wait(30)


async def _wait_for_installer_lock() -> None:
    async def _never() -> None:
        await asyncio.Event().wait()

    watcher = asyncio.create_task(_never())
    try:
        await wait_until_blocked(watcher)
    finally:
        watcher.cancel()


async def test_removal_keeps_the_data_and_lets_an_open_post_write_again(
    new_interest: NewInterest, installed: None, set_flags: SetFlags
) -> None:
    """B10."""
    api = await new_interest()
    await api.put(0)
    await _uninstall()
    await _assert_nothing_installed()
    assert await api.stored() == Stored(True, 1)
    set_flags(commands=False, toggle_closed=False)
    assert (await api.post()).json()["interested"] is False


@pytest.mark.parametrize(
    "statements",
    [
        ["DROP TRIGGER trg_event_interests_write_barrier ON event_interests"],
        [
            "ALTER TABLE event_interests DISABLE TRIGGER trg_event_interests_write_barrier",
        ],
        [
            "ALTER TABLE event_interests ENABLE REPLICA TRIGGER "
            "trg_event_interests_write_barrier",
        ],
        [
            "CREATE OR REPLACE FUNCTION yunicity_event_interests_write_barrier() "
            "RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN COALESCE(NEW, OLD); END $$",
        ],
        [
            "DROP TRIGGER trg_event_interests_write_barrier ON event_interests",
            "CREATE TRIGGER trg_event_interests_write_barrier BEFORE INSERT ON event_interests "
            "FOR EACH ROW EXECUTE FUNCTION yunicity_event_interests_write_barrier()",
        ],
        [
            "DROP TRIGGER trg_event_interests_write_barrier ON event_interests",
            "CREATE TRIGGER trg_event_interests_write_barrier "
            "BEFORE INSERT OR UPDATE OR DELETE ON event_interests FOR EACH ROW "
            "WHEN (false) EXECUTE FUNCTION yunicity_event_interests_write_barrier()",
        ],
    ],
    ids=["dropped", "disabled", "replica_only", "emptied", "insert_only", "never_fires"],
)
async def test_presence_check_sees_a_weakened_barrier(
    new_interest: NewInterest, installed: None, statements: list[str]
) -> None:
    """B12 — a restore of an earlier backup is the ``dropped`` case."""
    for statement in statements:
        await execute(statement)
    assert not (await _state()).is_effective


# --- B15 : command and parent deletion at the same time ----------------------------------


async def test_parent_deletion_waits_for_a_command_in_progress(
    new_interest: NewInterest, installed: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    api = await new_interest()
    pause = Pause(monkeypatch)
    put = asyncio.create_task(api.put(0))
    await asyncio.wait_for(pause.reached.wait(), 15)
    deletion = asyncio.create_task(
        execute("DELETE FROM local_events WHERE id = :e", e=api.event_id)
    )
    try:
        await wait_until_blocked(deletion)
    finally:
        pause.release.set()
    assert (await put).status_code == 200
    await deletion
    assert await api.stored() == Stored(False, None)


async def test_command_arriving_during_a_parent_deletion_writes_nothing(
    new_interest: NewInterest, installed: None
) -> None:
    """The command fails (``500``, result unknown to the client): no application code
    deletes an event today, so this is recorded rather than translated."""
    api = await new_interest()
    async with sessions()() as deleting:
        await deleting.execute(
            text("DELETE FROM local_events WHERE id = :e"), {"e": api.event_id}
        )
        put = asyncio.create_task(api.put(0))
        await wait_until_blocked(put)
        await deleting.commit()
    with pytest.raises(DBAPIError):
        await put
    assert await api.stored() == Stored(False, None)


async def test_crossed_command_and_deletion_abort_at_most_one(
    new_interest: NewInterest, installed: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Known pair: the command holds the revision row, the deletion holds the event, and
    each then needs the other. PostgreSQL aborts one; the state stays coherent."""
    api = await new_interest()
    await api.delete(0)
    pause = Pause(monkeypatch)
    put = asyncio.create_task(api.put(1))
    await asyncio.wait_for(pause.reached.wait(), 15)
    deletion = asyncio.create_task(
        execute("DELETE FROM local_events WHERE id = :e", e=api.event_id)
    )
    try:
        await wait_until_blocked(deletion)
    finally:
        pause.release.set()
    results = await asyncio.wait_for(asyncio.gather(put, deletion, return_exceptions=True), 60)
    failures = [r for r in results if isinstance(r, BaseException)]
    assert len(failures) <= 1, failures
    event_left = await scalar("SELECT count(*) FROM local_events WHERE id = :e", e=api.event_id)
    expected = Stored(False, None) if event_left == 0 else Stored(True, 2)
    assert await api.stored() == expected


# --- Roles : proven with TEST roles only --------------------------------------------------


@pytest.fixture
async def roles(clean_barrier: None) -> AsyncIterator[tuple[str, str]]:
    """(owner, writer), neither superuser: ``owner`` owns the tables, ``writer`` only has
    row rights. The database keeps its superuser for the rest of the suite."""
    suffix = uuid.uuid4().hex[:8]
    owner, writer = f"evint_owner_{suffix}", f"evint_writer_{suffix}"
    original = await scalar("SELECT current_user")
    for role in (owner, writer):
        await execute(f"CREATE ROLE {role} NOSUPERUSER NOLOGIN")
        await execute(f"GRANT USAGE ON SCHEMA public TO {role}")
    await execute(f"GRANT CREATE ON SCHEMA public TO {owner}")
    for table in ("users", "local_events", "event_interests", "event_interest_revisions"):
        await execute(f"ALTER TABLE {table} OWNER TO {owner}")
        await execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {writer}")
    yield owner, writer
    for table in ("users", "local_events", "event_interests", "event_interest_revisions"):
        await execute(f"ALTER TABLE {table} OWNER TO {original}")
    for role in (owner, writer):
        await execute(f"DROP OWNED BY {role} CASCADE")
        await execute(f"DROP ROLE {role}")


async def _as(role: str, *statements: tuple[str, dict[str, Any]]) -> None:
    async with _engine_connection() as connection:
        await connection.execute(text(f"SET LOCAL ROLE {role}"))
        assert await connection.scalar(text("SELECT current_user")) == role
        for sql, params in statements:
            await connection.execute(text(sql), params)
        await connection.commit()


async def _install_as(role: str) -> None:
    async with _engine_connection() as connection:
        await connection.execute(text(f"SET LOCAL ROLE {role}"))
        await connection.run_sync(barrier.install_barrier)
        await connection.commit()


async def test_table_owner_without_superuser_can_install_and_cascade(
    new_interest: NewInterest, roles: tuple[str, str]
) -> None:
    owner, writer = roles
    api = await new_interest()
    _, theirs = await _interested_in_someone_elses_event(api)
    await _install_as(owner)
    assert (await _state()).is_effective
    for role in roles:
        await _refused(_as(role, (_INSERT, {"id": uuid.uuid4(), **_pair(api)})))
        await _refused(_as(role, (_DELETE, _pair(theirs))))
        await _as(
            role,
            (barrier.AUTHORIZE_WRITES_SQL, {}),
            (_INSERT, {"id": uuid.uuid4(), **_pair(api)}),
            (_DELETE, _pair(api)),
        )
    await _as(writer, ("DELETE FROM users WHERE id = :u", {"u": api.citizen.user_id}))
    assert await theirs.stored() == Stored(False, None)


async def test_role_with_row_rights_only_can_neither_install_nor_remove(
    new_interest: NewInterest, roles: tuple[str, str]
) -> None:
    owner, writer = roles
    with pytest.raises(DBAPIError) as caught:
        await _install_as(writer)
    assert getattr(caught.value.orig, "sqlstate", None) == "42501"
    await _install_as(owner)
    disable = "ALTER TABLE event_interests DISABLE TRIGGER trg_event_interests_write_barrier"
    with pytest.raises(DBAPIError):
        await _as(writer, (disable, {}))
    assert (await _state()).is_effective
    # The owner can: the barrier stops old code and accidents, not a privileged account.
    await _as(owner, (disable, {}))
    assert not (await _state()).is_effective


async def test_known_limit_a_superuser_can_bypass_the_barrier(
    new_interest: NewInterest, installed: None
) -> None:
    """``session_replication_role`` leaves the barrier in place, and the check cannot see
    it: this is why the rights of the real account must be read before relying on it."""
    api = await new_interest()
    async with _engine_connection() as connection:
        await connection.execute(text("SET LOCAL session_replication_role = replica"))
        await connection.execute(text(_INSERT), {"id": uuid.uuid4(), **_pair(api)})
        await connection.commit()
    assert (await api.stored()).interested is True
    assert (await _state()).is_effective
