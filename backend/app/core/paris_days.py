"""Calendar days in Paris, whatever the clock changes."""

from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

_PARIS = ZoneInfo("Europe/Paris")
#: Midnight of year 1 in Paris does not exist in UTC.
_FIRST_DAY = date(2, 1, 1)


def paris_day(at: datetime) -> date:
    return at.astimezone(_PARIS).date()


def paris_midnight(day: date) -> datetime:
    """The instant ``day`` starts."""
    return datetime.combine(max(day, _FIRST_DAY), time.min, _PARIS).astimezone(UTC)


def next_paris_midnight(day: date) -> datetime:
    """The instant ``day`` is over."""
    return paris_midnight(day + timedelta(days=1))
