"""EVENTS-PAST-SERVER-01 — end of an event, as decided by the server.

The cases mirror ``frontend/packages/utils/src/event-time-status.test.ts``: both sides must
give the same answer for the same event.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from app.core.local_event_timing import (
    LocalEventTimeStatus,
    describe_timing,
    effective_end,
    resolve_time_status,
)

TICK = timedelta(microseconds=1)


def at(value: str) -> datetime:
    return datetime.fromisoformat(value)


@pytest.mark.parametrize(
    ("starts_at", "expected"),
    [
        # Midnight in Paris wins over start + 2 h.
        ("2026-11-12T10:00:00+01:00", "2026-11-13T00:00:00+01:00"),
        ("2026-07-14T10:00:00+02:00", "2026-07-15T00:00:00+02:00"),
        # Both limits fall together at 22:00, then start + 2 h wins.
        ("2026-11-12T22:00:00+01:00", "2026-11-13T00:00:00+01:00"),
        ("2026-11-12T22:59:00+01:00", "2026-11-13T00:59:00+01:00"),
        ("2026-11-12T23:30:00+01:00", "2026-11-13T01:30:00+01:00"),
        # A start at midnight belongs to the day that begins.
        ("2026-11-12T00:00:00+01:00", "2026-11-13T00:00:00+01:00"),
        # The day is the one in Paris, not the UTC one: 23:30Z is already the 13th there.
        ("2026-11-12T23:30:00+00:00", "2026-11-14T00:00:00+01:00"),
        # Clock changes: 23 h day in March, 25 h day in October.
        ("2026-03-28T23:30:00+01:00", "2026-03-29T01:30:00+01:00"),
        ("2026-03-29T00:30:00+01:00", "2026-03-30T00:00:00+02:00"),
        ("2026-03-29T10:00:00+02:00", "2026-03-30T00:00:00+02:00"),
        ("2026-10-24T23:30:00+02:00", "2026-10-25T01:30:00+02:00"),
        ("2026-10-25T00:30:00+02:00", "2026-10-26T00:00:00+01:00"),
        # Year change.
        ("2026-12-31T20:00:00+01:00", "2027-01-01T00:00:00+01:00"),
    ],
)
def test_end_without_an_end_time(starts_at: str, expected: str) -> None:
    assert effective_end(at(starts_at), None) == at(expected)


def test_two_hours_are_elapsed_time_across_the_spring_change() -> None:
    # 01:00 to 02:00 lasts one hour, then the clock jumps to 03:00. Midnight still wins.
    start = at("2026-03-28T23:59:00+01:00")
    assert effective_end(start, None) - start == timedelta(hours=2)


def test_a_given_end_time_is_used_as_is() -> None:
    start = at("2026-11-12T10:00:00+01:00")
    assert effective_end(start, at("2026-11-12T10:30:00+01:00")) == at("2026-11-12T10:30:00+01:00")
    assert effective_end(start, at("2026-11-15T18:00:00+01:00")) == at("2026-11-15T18:00:00+01:00")
    assert effective_end(start, start) == start


def test_an_end_before_the_start_is_ignored() -> None:
    start = at("2026-11-12T10:00:00+01:00")
    assert effective_end(start, start - TICK) == at("2026-11-13T00:00:00+01:00")


@pytest.mark.parametrize("ends_at", ["2026-11-12T12:00:00+01:00", None])
def test_status_limits_are_exact(ends_at: str | None) -> None:
    start = at("2026-11-12T10:00:00+01:00")
    end = at(ends_at) if ends_at else None
    limit = end or at("2026-11-13T00:00:00+01:00")

    def status(now: datetime) -> LocalEventTimeStatus:
        return resolve_time_status(start, end, now.astimezone(UTC))

    assert status(start - TICK) is LocalEventTimeStatus.UPCOMING
    assert status(start) is LocalEventTimeStatus.ONGOING
    assert status(limit - TICK) is LocalEventTimeStatus.ONGOING
    assert status(limit) is LocalEventTimeStatus.ENDED
    assert status(limit + TICK) is LocalEventTimeStatus.ENDED


@pytest.mark.parametrize(
    ("starts_at", "ends_at", "end"),
    [
        ("2026-11-12T10:00:00+01:00", None, "2026-11-12T23:00:00+00:00"),
        ("2026-11-12T10:00:00+01:00", "2026-11-12T12:00:00+01:00", "2026-11-12T11:00:00+00:00"),
        ("2026-03-29T10:00:00+02:00", None, "2026-03-29T22:00:00+00:00"),
    ],
)
def test_described_timing_is_in_utc_and_consistent(
    starts_at: str, ends_at: str | None, end: str
) -> None:
    start, given = at(starts_at), at(ends_at) if ends_at else None
    limit = at(end)
    for now, expected in (
        (limit - TICK, LocalEventTimeStatus.ONGOING),
        (limit, LocalEventTimeStatus.ENDED),
    ):
        timing = describe_timing(start, given, now.astimezone(ZoneInfo("Europe/Paris")))
        assert timing.time_status is expected
        assert (timing.effective_ends_at, timing.server_time) == (limit, now)
        # One instant, three fields: the status can be recomputed from the two others.
        assert (timing.server_time >= timing.effective_ends_at) == (expected == "ended")
        assert timing.effective_ends_at.tzinfo is timing.server_time.tzinfo is UTC
