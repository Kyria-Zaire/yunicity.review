"""EVENTS-PAST-SERVER-01 — the server decides that an event has ended.

Once it has, interest can only be withdrawn. Replaces T17 of PRD-EVENT-INTEREST-01 (V3),
which accepted every command after the end.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone

import pytest
from app.core.event_interest_constants import EVENT_INTEREST_WRITE_LIMIT
from httpx import AsyncClient, Response

from tests.conftest_event_interest import (
    InterestApi,
    NewInterest,
    SetFlags,
    Stored,
    execute,
    new_citizen,
    scalar,
)

pytestmark = pytest.mark.integration


def _ago(**duration: int) -> datetime:
    return datetime.now(UTC) - timedelta(**duration)


def _refusal(response: Response) -> tuple[int, str]:
    return response.status_code, response.json()["code"]


def _state(response: Response) -> tuple[int, bool, int]:
    body = response.json()
    assert "interested" in body, response.text
    return response.status_code, body["interested"], body["revision"]


async def _end(api: InterestApi) -> None:
    await execute(
        "UPDATE local_events SET starts_at = now() - interval '3 hours', "
        "ends_at = now() - interval '1 second' WHERE id = :e",
        e=api.event_id,
    )


ENDED = (422, "EVENT_ENDED")


async def test_put_after_the_end_is_refused_and_writes_nothing(new_interest: NewInterest) -> None:
    api = await new_interest(starts_at=_ago(hours=3), ends_at=_ago(seconds=1))
    response = await api.put(0)
    assert _refusal(response) == ENDED
    assert response.headers["cache-control"] == "private, no-store"
    # Not even the revision row that an accepted command would have created.
    assert await api.stored() == Stored(False, None)


async def test_put_is_accepted_until_the_end(new_interest: NewInterest) -> None:
    api = await new_interest(
        starts_at=_ago(hours=3), ends_at=datetime.now(UTC) + timedelta(minutes=5)
    )
    assert _state(await api.put(0)) == (200, True, 1)


async def test_without_an_end_time_the_default_end_applies(new_interest: NewInterest) -> None:
    ongoing = await new_interest(starts_at=_ago(hours=1), ends_at=None)
    assert _state(await ongoing.put(0)) == (200, True, 1)
    # More than the longest day in Paris (25 h).
    ended = await new_interest(starts_at=_ago(hours=27), ends_at=None)
    assert _refusal(await ended.put(0)) == ENDED


async def test_interest_can_be_withdrawn_after_the_end(new_interest: NewInterest) -> None:
    api = await new_interest()
    await api.put(0)
    await _end(api)
    assert _state(await api.get()) == (200, True, 1)
    assert _state(await api.delete(1)) == (200, False, 2)
    assert _refusal(await api.put(2)) == ENDED
    assert await api.stored() == Stored(False, 2)


async def test_refused_put_changes_neither_interest_revision_nor_generation(
    new_interest: NewInterest,
) -> None:
    api = await new_interest()
    await api.put(0)
    await _end(api)
    before = (await api.get()).json()
    # Current, stale, future revision, then another generation: the end is checked first.
    for response in (
        await api.put(1),
        await api.put(0),
        await api.put(7),
        await api.put(1, uuid.uuid4()),
    ):
        assert _refusal(response) == ENDED
    assert (await api.get()).json() == before
    assert await api.stored() == Stored(True, 1)
    generation = await scalar("SELECT generation::text FROM event_interest_protocol")
    assert generation == api.generation


async def test_withdrawal_after_the_end_still_checks_revision_and_generation(
    new_interest: NewInterest,
) -> None:
    api = await new_interest()
    await api.put(0)
    await _end(api)
    for response in (await api.delete(0), await api.delete(1, uuid.uuid4())):
        assert _state(response) == (409, True, 1)
        assert response.json()["code"] == "EVENT_INTEREST_REVISION_CONFLICT"
    assert await api.stored() == Stored(True, 1)


async def test_ended_event_leaves_other_accounts_untouched(new_interest: NewInterest) -> None:
    a = await new_interest()
    b = a.as_citizen(await new_citizen())
    await a.put(0)
    await _end(a)
    assert _refusal(await b.put(0)) == ENDED
    assert _state(await a.get()) == (200, True, 1)
    assert await b.stored() == Stored(False, None)


async def test_earlier_checks_still_come_first(
    new_interest: NewInterest, interest_client: AsyncClient, set_flags: SetFlags
) -> None:
    api = await new_interest(starts_at=_ago(hours=3), ends_at=_ago(seconds=1))
    params = {"expected_revision": "0", "expected_generation": api.generation}
    assert (await interest_client.put(api.url, params=params)).status_code == 401
    for _ in range(EVENT_INTEREST_WRITE_LIMIT):
        assert _refusal(await api.put(0)) == ENDED
    assert _refusal(await api.put(0)) == (429, "RATE_LIMITED")
    set_flags(commands=False, toggle_closed=True)
    assert _refusal(await api.put(0)) == (503, "EVENT_INTEREST_NOT_ENABLED")


@pytest.mark.parametrize(
    ("column", "value", "expected"),
    [
        ("is_cancelled", True, (410, "EVENT_CANCELLED")),
        ("moderation_status", "rejected", (404, "EVENT_NOT_FOUND")),
    ],
)
async def test_ended_event_no_longer_public_allows_nothing(
    new_interest: NewInterest, column: str, value: object, expected: tuple[int, str]
) -> None:
    api = await new_interest()
    await api.put(0)
    await _end(api)
    await execute(f"UPDATE local_events SET {column} = :v WHERE id = :e", v=value, e=api.event_id)
    assert _refusal(await api.put(1)) == expected
    assert _refusal(await api.delete(1)) == expected
    assert await api.stored() == Stored(True, 1)


async def test_event_reads_carry_the_server_status(
    new_interest: NewInterest, interest_client: AsyncClient
) -> None:
    api = await new_interest()
    await api.put(0)
    url = f"/api/v1/events/{api.event_id}"

    async def statuses() -> tuple[str, ...]:
        visitor = await interest_client.get(url)
        detail = await interest_client.get(url, headers=api.citizen.headers)
        saved = await interest_client.get("/api/v1/events/me/saved", headers=api.citizen.headers)
        reads = [visitor.json(), detail.json(), *saved.json()["items"]]
        for read in reads:
            assert read["server_time"].endswith("Z") and read["effective_ends_at"].endswith("Z")
            now = datetime.fromisoformat(read["server_time"])
            assert abs(datetime.now(UTC) - now) < timedelta(minutes=1)
            end = datetime.fromisoformat(read["effective_ends_at"])
            assert (now >= end) == (read["time_status"] == "ended")
        return tuple(read["time_status"] for read in reads)

    assert await statuses() == ("upcoming",) * 3
    await execute(
        "UPDATE local_events SET starts_at = now() - interval '1 hour' WHERE id = :e",
        e=api.event_id,
    )
    assert await statuses() == ("ongoing",) * 3
    await _end(api)
    assert await statuses() == ("ended",) * 3


async def test_event_read_gives_the_end_kept_by_the_server(
    new_interest: NewInterest, interest_client: AsyncClient
) -> None:
    async def read(**fields: object) -> dict[str, object]:
        api = await new_interest(**fields)
        response = await interest_client.get(f"/api/v1/events/{api.event_id}")
        body: dict[str, object] = response.json()
        return body

    paris = timezone(timedelta(hours=1))
    start = datetime(2027, 1, 12, 10, tzinfo=paris)
    default = await read(starts_at=start, ends_at=None)
    # ``ends_at`` keeps saying what the organiser entered: nothing.
    assert default["ends_at"] is None
    assert default["effective_ends_at"] == "2027-01-12T23:00:00Z"
    given = await read(starts_at=start, ends_at=start + timedelta(hours=1))
    assert given["effective_ends_at"] == "2027-01-12T10:00:00Z"
