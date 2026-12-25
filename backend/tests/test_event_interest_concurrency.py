"""PRD-EVENT-INTEREST-01 — ordering proofs on several real connections.

The order is imposed by the test (a transaction is held open), never by a delay. Each
test names what it protects; the mutation run recorded with the lot shows it turning red
when that mechanism is removed.
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable
from typing import Any

import pytest
from app.main import create_app
from app.repositories.event_interest_repository import EventInterestRepository, InterestState
from httpx import ASGITransport, AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession

from tests.conftest_event_interest import (
    InterestApi,
    NewInterest,
    SetFlags,
    Stored,
    wait_until_blocked,
)

pytestmark = pytest.mark.integration


class Pause:
    """Stops the FIRST command right after it has read the state, before it writes."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, *, then_fail: bool = False) -> None:
        self.reached = asyncio.Event()
        self.release = asyncio.Event()
        original = EventInterestRepository.read_state
        pause = self

        async def _read_then_wait(
            repository: EventInterestRepository, *, user_id: uuid.UUID, event_id: uuid.UUID
        ) -> InterestState | None:
            state = await original(repository, user_id=user_id, event_id=event_id)
            if not pause.reached.is_set():
                pause.reached.set()
                await asyncio.wait_for(pause.release.wait(), 30)
                if then_fail:
                    raise RuntimeError("simulated failure before commit")
            return state

        monkeypatch.setattr(EventInterestRepository, "read_state", _read_then_wait)


def _summary(response: Response) -> tuple[int, bool, int]:
    body = response.json()
    return response.status_code, body["interested"], body["revision"]


async def test_opposite_commands_on_a_known_pair_run_one_after_the_other(
    new_interest: NewInterest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T7 — the ``FOR UPDATE`` lock. The revision row exists and is committed, so the
    initial insert protects nothing here."""
    api = await new_interest()
    assert (await api.delete(0)).status_code == 200
    pause = Pause(monkeypatch)
    put = asyncio.create_task(api.put(1))
    await asyncio.wait_for(pause.reached.wait(), 15)
    delete = asyncio.create_task(api.delete(1))
    try:
        await wait_until_blocked(delete)
    finally:
        pause.release.set()
    assert _summary(await put) == (200, True, 2)
    assert _summary(await delete) == (409, True, 2)
    assert await api.stored() == Stored(True, 2)


async def test_first_commands_of_a_pair_do_not_collide(
    new_interest: NewInterest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T8a — ``ON CONFLICT DO NOTHING``: the second insert meets an uncommitted one,
    which is then committed."""
    api = await new_interest()
    pause = Pause(monkeypatch)
    first = asyncio.create_task(api.put(0))
    await asyncio.wait_for(pause.reached.wait(), 15)
    second = asyncio.create_task(api.put(0))
    try:
        await wait_until_blocked(second)
    finally:
        pause.release.set()
    assert _summary(await first) == (200, True, 1)
    assert _summary(await second) == (409, True, 1)
    assert await api.stored() == Stored(True, 1)


async def test_second_command_starts_the_pair_when_the_first_fails(
    new_interest: NewInterest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T8b — same start, but the first transaction is rolled back."""
    api = await new_interest()
    pause = Pause(monkeypatch, then_fail=True)
    first = asyncio.create_task(api.put(0))
    await asyncio.wait_for(pause.reached.wait(), 15)
    second = asyncio.create_task(api.put(0))
    try:
        await wait_until_blocked(second)
    finally:
        pause.release.set()
    with pytest.raises(RuntimeError, match="simulated failure"):
        await first
    assert _summary(await second) == (200, True, 1)
    assert await api.stored() == Stored(True, 1)


async def test_simultaneous_posts_run_one_after_the_other(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    """T9."""
    api = await new_interest()
    await api.delete(0)
    set_flags(commands=True, toggle_closed=False)
    calls = 7
    responses = await asyncio.gather(*(api.post() for _ in range(calls)))
    assert [r.status_code for r in responses] == [200] * calls
    assert sorted(r.json()["interested"] for r in responses) == [False] * 3 + [True] * 4
    assert await api.stored() == Stored(True, 1 + calls)


async def test_other_accounts_do_not_wait(
    new_interest: NewInterest, monkeypatch: pytest.MonkeyPatch
) -> None:
    from tests.conftest_event_interest import new_citizen

    api = await new_interest()
    other = api.as_citizen(await new_citizen())
    pause = Pause(monkeypatch)
    held = asyncio.create_task(api.put(0))
    await asyncio.wait_for(pause.reached.wait(), 15)
    try:
        assert _summary(await asyncio.wait_for(other.put(0), 10)) == (200, True, 1)
    finally:
        pause.release.set()
    assert _summary(await held) == (200, True, 1)


def _failing_commit(*, commits_first: bool) -> Callable[[AsyncSession], Any]:
    original = AsyncSession.commit

    async def _commit(session: AsyncSession) -> None:
        if commits_first:
            await original(session)
        raise ConnectionError("simulated outage around the commit")

    return _commit


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
async def test_failure_before_the_commit_changes_nothing(
    new_interest: NewInterest, method: str
) -> None:
    """T13 — interest and revision move together or not at all."""
    api = await new_interest()
    revision = 0
    if method == "DELETE":
        await api.put(0)
        revision = 1
    before = await api.stored()
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(AsyncSession, "commit", _failing_commit(commits_first=False))
        with pytest.raises(ConnectionError):
            await api.command(method, revision)
    assert await api.stored() == before
    assert (await api.command(method, revision)).status_code == 200


async def test_retry_after_a_lost_answer_reports_the_applied_state(
    new_interest: NewInterest,
) -> None:
    """T12 (S3) — applied, answer lost, same command again."""
    api = await new_interest()
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(AsyncSession, "commit", _failing_commit(commits_first=True))
        with pytest.raises(ConnectionError):
            await api.put(0)
    assert _summary(await api.put(0)) == (409, True, 1)


async def _answer_seen_by_a_client(
    api: InterestApi, method: str, revision: int, target: type, name: str, failure: object
) -> Response:
    """The real HTTP answer: the test client swallows the exception, as a server does."""
    transport = ASGITransport(app=create_app(), raise_app_exceptions=False)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(target, name, failure)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.request(
                method,
                api.url,
                params={"expected_revision": revision, "expected_generation": api.generation},
                headers=api.citizen.headers,
            )


def _assert_unknown_outcome(response: Response) -> None:
    """Never cached, and nothing in it claims that the command was refused or applied."""
    assert (response.status_code, response.text) == (500, "Internal Server Error")
    assert response.headers.get_list("cache-control") == ["private, no-store"]


@pytest.mark.parametrize("method", ["GET", "PUT", "DELETE"])
async def test_unexpected_error_is_never_cached(new_interest: NewInterest, method: str) -> None:
    """T21."""
    api = await new_interest()

    async def _fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("simulated unexpected failure")

    answer = await _answer_seen_by_a_client(
        api, method, 0, EventInterestRepository, "read_state", _fail
    )
    _assert_unknown_outcome(answer)
    assert await api.stored() == Stored(False, None)


@pytest.mark.parametrize("applied", [False, True], ids=["before-commit", "after-commit"])
@pytest.mark.parametrize("method", ["PUT", "DELETE"])
async def test_failure_around_the_commit_is_an_unknown_outcome(
    new_interest: NewInterest, method: str, applied: bool
) -> None:
    """T12, T13 and T21 — same answer whether or not the command was applied."""
    api = await new_interest()
    revision = 0
    if method == "DELETE":
        await api.put(0)
        revision = 1
    before = await api.stored()
    answer = await _answer_seen_by_a_client(
        api, method, revision, AsyncSession, "commit", _failing_commit(commits_first=applied)
    )
    _assert_unknown_outcome(answer)
    after = Stored(method == "PUT", revision + 1) if applied else before
    assert await api.stored() == after
    # Only a read tells the client what happened.
    assert _summary(await api.get()) == (200, after.interested, after.revision or 0)


async def test_get_never_mixes_two_moments(
    new_interest: NewInterest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T19 — a full command commits right after each statement of the ``GET`` that reads
    interest data. State and revision must still belong together (odd = interested)."""
    api = await new_interest()
    original = AsyncSession.execute
    interleaved: list[Response] = []
    reading = False

    async def _execute(session: AsyncSession, statement: Any, *args: Any, **kwargs: Any) -> Any:
        nonlocal reading
        result = await original(session, statement, *args, **kwargs)
        if reading and "event_interest" in str(statement):
            reading = False
            interleaved.append(await _flip(api, len(interleaved)))
            reading = True
        return result

    async def _flip(target: InterestApi, revision: int) -> Response:
        command = target.put if revision % 2 == 0 else target.delete
        return await command(revision)

    monkeypatch.setattr(AsyncSession, "execute", _execute)
    reading = True
    response = await api.get()
    reading = False
    assert interleaved and all(r.status_code == 200 for r in interleaved)
    body = response.json()
    assert body["interested"] is (body["revision"] % 2 == 1)
