"""When does an event end? The server decides (EVENTS-PAST-SERVER-01).

Same rule as the web ``event-time-status.ts`` (EVENTS-PAST-01): keep both in step, their
tests share the same cases.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from enum import StrEnum
from zoneinfo import ZoneInfo

_PARIS = ZoneInfo("Europe/Paris")
_MINIMUM_DURATION = timedelta(hours=2)


class LocalEventTimeStatus(StrEnum):
    UPCOMING = "upcoming"
    ONGOING = "ongoing"
    ENDED = "ended"


@dataclass(frozen=True)
class LocalEventTiming:
    """What the server knew at one instant. ``effective_ends_at - server_time`` is the time
    left, which a client can count down without trusting its own clock. Both are in UTC."""

    time_status: LocalEventTimeStatus
    effective_ends_at: datetime
    server_time: datetime


def effective_end(starts_at: datetime, ends_at: datetime | None) -> datetime:
    """``ends_at`` when given and not before the start. Otherwise the later of start + 2 h
    and the first midnight in Paris after the start."""
    if ends_at is not None and ends_at >= starts_at:
        return ends_at
    # In UTC: adding hours to a Paris time would ignore a clock change.
    start = starts_at.astimezone(UTC)
    next_day = starts_at.astimezone(_PARIS).date() + timedelta(days=1)
    return max(start + _MINIMUM_DURATION, datetime.combine(next_day, time.min, _PARIS))


def resolve_time_status(
    starts_at: datetime, ends_at: datetime | None, now: datetime
) -> LocalEventTimeStatus:
    if now >= effective_end(starts_at, ends_at):
        return LocalEventTimeStatus.ENDED
    return LocalEventTimeStatus.ONGOING if now >= starts_at else LocalEventTimeStatus.UPCOMING


def describe_timing(
    starts_at: datetime, ends_at: datetime | None, now: datetime
) -> LocalEventTiming:
    return LocalEventTiming(
        time_status=resolve_time_status(starts_at, ends_at, now),
        effective_ends_at=effective_end(starts_at, ends_at).astimezone(UTC),
        server_time=now.astimezone(UTC),
    )
