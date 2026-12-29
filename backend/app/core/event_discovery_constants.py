"""Event discovery (EV-01): limits of the contract, ``CONTRAT-EV-01.md``."""

from __future__ import annotations

from datetime import date, timedelta

EVENT_DISCOVERY_QUERY_MIN = 2
EVENT_DISCOVERY_QUERY_MAX = 120

EVENT_DISCOVERY_LAST_DATE = date(2100, 12, 31)

#: Today included.
EVENT_DISCOVERY_HORIZON_DAYS = 60

#: Counted from the FIRST page: reading a page does not extend it.
EVENT_DISCOVERY_CURSOR_MAX_AGE = timedelta(hours=1)
#: Clocks of two servers may differ.
EVENT_DISCOVERY_CURSOR_CLOCK_SKEW = timedelta(seconds=60)

#: One counter for search, period, cursor and days.
EVENT_DISCOVERY_RATE_LIMIT = 60
EVENT_DISCOVERY_RATE_WINDOW_SECONDS = 60
