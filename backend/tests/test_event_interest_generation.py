"""PRD-EVENT-INTEREST-01 (P7, option G) — generations and restored databases.

``_restore`` really replaces the database by an earlier physical copy of itself. What is
proven is limited to that: the procedure renews the generation, THEN old commands are
refused. Nothing detects a forgotten renewal, and one test records exactly that.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import AsyncIterator

import asyncpg
import pytest
from app.core.config import get_settings
from app.db.session import dispose_db, init_db
from app.qa.guard import TEST_DB_ENV, evaluate_pytest_database_target
from app.repositories.event_interest_repository import EventInterestRepository
from httpx import AsyncClient
from scripts import renew_event_interest_generation as renewal
from sqlalchemy.engine import make_url

from tests.conftest_event_interest import InterestApi, NewInterest, Stored, scalar, sessions

pytestmark = pytest.mark.integration


def _database(suffix: str = "") -> tuple[str, str]:
    """(name, maintenance DSN), both validated by the disposable-database guard."""
    url = make_url(os.environ[TEST_DB_ENV])
    url = url.set(database=f"{url.database}{suffix}")
    rendered = url.render_as_string(hide_password=False)
    target = evaluate_pytest_database_target({**os.environ, TEST_DB_ENV: rendered})
    maintenance = url.set(drivername="postgresql", database="postgres")
    return target.dbname, maintenance.render_as_string(hide_password=False)


async def _copy_database(source: str, destination: str, dsn: str) -> None:
    await dispose_db()
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(f'DROP DATABASE IF EXISTS "{destination}" WITH (FORCE)')
        await connection.execute(f'CREATE DATABASE "{destination}" TEMPLATE "{source}"')
    finally:
        await connection.close()
    init_db(get_settings())


class Backup:
    def __init__(self) -> None:
        self._live, self._dsn = _database()
        self._copy, _ = _database("_backup")

    async def take(self) -> None:
        await _copy_database(self._live, self._copy, self._dsn)

    async def restore(self) -> None:
        await _copy_database(self._copy, self._live, self._dsn)

    async def drop(self) -> None:
        connection = await asyncpg.connect(self._dsn)
        try:
            await connection.execute(f'DROP DATABASE IF EXISTS "{self._copy}" WITH (FORCE)')
        finally:
            await connection.close()


@pytest.fixture
async def backup(interest_client: AsyncClient) -> AsyncIterator[Backup]:
    value = Backup()
    yield value
    await value.drop()


async def _renew() -> str:
    async with sessions()() as session:
        repository = EventInterestRepository(session)
        current = await repository.read_generation()
        assert current is not None
        renewed = await repository.renew_generation(expected=current)
        await session.commit()
    assert renewed is not None
    return str(renewed)


async def _restored_to_revision_one(new_interest: NewInterest, backup: Backup) -> InterestApi:
    """Backup at revision 1 « interested »; the person then withdraws; restore.

    ``PUT(1)`` and ``DELETE(1)`` were both issued before the restore, for a state the
    server has since moved past."""
    api = await new_interest()
    assert (await api.put(0)).status_code == 200
    await backup.take()
    assert (await api.delete(1)).status_code == 200
    assert (await api.put(1)).status_code == 409
    await backup.restore()
    assert await api.stored() == Stored(True, 1)
    assert await scalar("SELECT generation::text FROM event_interest_protocol") == api.generation
    return api


async def test_commands_issued_before_a_restore_are_refused_once_renewed(
    new_interest: NewInterest, backup: Backup
) -> None:
    api = await _restored_to_revision_one(new_interest, backup)
    renewed = await _renew()
    assert renewed != api.generation

    for response in (await api.delete(1), await api.put(1), await api.put(0)):
        body = response.json()
        assert (response.status_code, body["code"]) == (409, "EVENT_INTEREST_REVISION_CONFLICT")
        # The answer carries the new context, which a fresh GET confirms.
        assert (body["generation"], body["interested"], body["revision"]) == (renewed, True, 1)
    assert await api.stored() == Stored(True, 1)

    assert (await api.get()).json()["generation"] == renewed
    accepted = await api.delete(1, renewed)
    assert (accepted.status_code, accepted.json()["generation"]) == (200, renewed)
    assert await api.stored() == Stored(False, 2)


async def test_known_limit_a_forgotten_renewal_accepts_old_commands(
    new_interest: NewInterest, backup: Backup
) -> None:
    """NO guarantee here: without the renewal, the server cannot tell. If this test ever
    fails, a protection was added and the documentation must change with it."""
    api = await _restored_to_revision_one(new_interest, backup)
    late = await api.delete(1)
    assert late.status_code == 200
    assert await api.stored() == Stored(False, 2)


async def test_renewal_requires_the_generation_it_replaces(new_interest: NewInterest) -> None:
    api = await new_interest()
    async with sessions()() as session:
        repository = EventInterestRepository(session)
        assert await repository.renew_generation(expected=uuid.uuid4()) is None
        await session.commit()
    assert (await api.get()).json()["generation"] == api.generation


# --- Operator command ---------------------------------------------------------------


async def _run(*argv: str) -> int:
    return await renewal.run(renewal.build_parser().parse_args(argv))


async def test_operator_command_only_simulates_by_default(
    new_interest: NewInterest, capsys: pytest.CaptureFixture[str]
) -> None:
    api = await new_interest()
    assert await _run() == 0
    output = capsys.readouterr().out
    assert api.generation in output and "Simulation" in output
    assert (await api.get()).json()["generation"] == api.generation


async def test_operator_command_refuses_an_unexpected_target(new_interest: NewInterest) -> None:
    api = await new_interest()
    name, _ = _database()
    for argv in (
        ["--execute"],
        ["--execute", "--expected-database", name],
        ["--execute", "--expected-database", "another", "--expected-generation", api.generation],
        ["--execute", "--expected-database", name, "--expected-generation", str(uuid.uuid4())],
    ):
        assert await _run(*argv) == 2, argv
    assert (await api.get()).json()["generation"] == api.generation


async def test_operator_command_renews_and_invalidates_old_commands(
    new_interest: NewInterest,
) -> None:
    api = await new_interest()
    name, _ = _database()
    argv = ["--execute", "--expected-database", name, "--expected-generation", api.generation]
    assert await _run(*argv) == 0
    refused = await api.put(0)
    assert refused.status_code == 409
    assert refused.json()["generation"] != api.generation
    # Replaying the same command line cannot renew a second time by accident.
    assert await _run(*argv) == 2
