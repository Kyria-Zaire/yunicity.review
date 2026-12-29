"""PRD-EVENT-INTEREST-01 (P7) — the operator check that comes BEFORE reopening.

Public writes stay closed while it runs. It must refuse to conclude whenever a command
issued before the restore could still be accepted, or an old writer could still write.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator

import pytest
from app.repositories.event_interest_repository import EventInterestRepository
from scripts import check_event_interest_reopening as reopening

from tests.conftest_event_interest import NewInterest, SetFlags, execute, scalar, sessions

pytestmark = pytest.mark.integration

TABLES = (
    "users",
    "local_events",
    "event_interests",
    "event_interest_revisions",
    "event_interest_protocol",
)


async def _content() -> dict[str, str]:
    return {
        table: str(
            await scalar(
                f"SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, ',' "
                f"ORDER BY t::text)), '-') FROM {table} t"
            )
        )
        for table in TABLES
    }


async def _renew() -> tuple[str, str]:
    async with sessions()() as session:
        repository = EventInterestRepository(session)
        previous = await repository.read_generation()
        assert previous is not None
        renewed = await repository.renew_generation(expected=previous)
        await session.commit()
    return str(previous), str(renewed)


async def _check(*argv: str) -> int:
    return await reopening.run(reopening.build_parser().parse_args(argv))


@pytest.fixture
async def closed(new_interest: NewInterest, set_flags: SetFlags) -> None:
    """One real interest in the base, then both switches closed."""
    api = await new_interest()
    assert (await api.put(0)).status_code == 200
    set_flags(commands=False, toggle_closed=True)


async def test_renewed_generation_and_barrier_pass_without_leaving_a_trace(
    closed: None, capsys: pytest.CaptureFixture[str]
) -> None:
    previous, renewed = await _renew()
    before = await _content()
    assert await _check("--previous-generation", previous) == 0
    assert await _content() == before
    output = capsys.readouterr().out
    assert renewed in output and "ECHEC" not in output
    assert output.count("OK") == 6


async def test_forgotten_renewal_fails(closed: None, capsys: pytest.CaptureFixture[str]) -> None:
    current = str(await scalar("SELECT generation::text FROM event_interest_protocol"))
    before = await _content()
    assert await _check("--previous-generation", current) == 1
    assert "ECHEC  génération renouvelée" in capsys.readouterr().out
    assert await _content() == before


async def test_missing_barrier_fails(
    closed: None, without_barrier: None, capsys: pytest.CaptureFixture[str]
) -> None:
    """A backup older than the barrier, restored and served without ``upgrade head``."""
    previous, _ = await _renew()
    before = await _content()
    assert await _check("--previous-generation", previous) == 1
    assert "ECHEC  barrière" in capsys.readouterr().out
    assert await _content() == before


@pytest.fixture
async def triggers_bypassed(closed: None) -> AsyncIterator[None]:
    database = await scalar("SELECT current_database()")
    await execute(f'ALTER DATABASE "{database}" SET session_replication_role = replica')
    yield
    await execute(f'ALTER DATABASE "{database}" RESET session_replication_role')


async def test_account_that_bypasses_the_barrier_fails(
    triggers_bypassed: None, capsys: pytest.CaptureFixture[str]
) -> None:
    """The catalogue shows a healthy barrier; only a real attempt reveals the bypass."""
    previous, _ = await _renew()
    before = await _content()
    assert await _check("--previous-generation", previous) == 1
    output = capsys.readouterr().out
    assert "OK     barrière active" in output
    assert "ECHEC  écriture d'un ancien serveur refusée" in output
    assert await _content() == before


@pytest.mark.parametrize(("commands", "toggle_closed"), [(True, True), (False, False)])
async def test_refuses_to_run_with_an_open_switch(
    closed: None, set_flags: SetFlags, commands: bool, toggle_closed: bool
) -> None:
    previous, _ = await _renew()
    set_flags(commands=commands, toggle_closed=toggle_closed)
    assert await _check("--previous-generation", previous) == 2


async def test_first_opening_says_what_it_did_not_check(
    closed: None, capsys: pytest.CaptureFixture[str]
) -> None:
    assert await _check("--first-opening") == 0
    assert "aucune restauration contrôlée" in capsys.readouterr().out


def test_the_situation_must_be_stated() -> None:
    parser = reopening.build_parser()
    for argv in ([], ["--first-opening", "--previous-generation", str(uuid.uuid4())]):
        with pytest.raises(SystemExit):
            parser.parse_args(argv)
