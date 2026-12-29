"""Event discovery queries (EV-01): the public list, its real total, and its days.

Two rules, never to be merged:
- presence, ``_still_listed``: is the event still worth showing? D9 end;
- belonging to a day, ``_touches``: which days does it occupy? Without a real end, the day
  it starts and no other.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Any

from sqlalchemy import (
    ARRAY,
    CTE,
    Date,
    DateTime,
    Select,
    and_,
    cast,
    column,
    func,
    or_,
    select,
    true,
    tuple_,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload
from sqlalchemy.sql.elements import ColumnElement, SQLColumnExpression

from app.core.event_discovery_criteria import EventCriteria
from app.core.event_discovery_cursor import EventCursor
from app.core.local_event_constants import LocalEventModerationStatus, LocalEventVisibility
from app.core.paris_days import next_paris_midnight, paris_day, paris_midnight
from app.db.event_discovery_fts import discovery_query
from app.models.local_event import LocalEvent
from app.models.organization import Organization

#: Beyond it, PostgreSQL refuses the offset.
_OFFSET_MAX = 2**62


@dataclass(frozen=True)
class EventPage:
    events: list[LocalEvent]
    total: int
    has_more: bool


class EventDiscoveryRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def fetch_page(
        self,
        criteria: EventCriteria,
        *,
        as_of: datetime,
        limit: int,
        offset: int = 0,
        after: EventCursor | None = None,
    ) -> EventPage:
        """ONE statement for the page and the total: two would read two states (G7).

        The total starts the join, so it is returned even when the page is empty.
        """
        filtered = _in_period(_matching(criteria, as_of), criteria).cte("filtered")
        totals = select(func.count().label("total")).select_from(filtered).cte("totals")
        wanted = select(filtered.c.id, filtered.c.starts_at)
        if after is not None:
            wanted = wanted.where(_after(filtered, after))
        page = (
            wanted.order_by(filtered.c.starts_at, filtered.c.id)
            .limit(limit + 1)
            .offset(min(offset, _OFFSET_MAX))
            .cte("page")
        )
        result = await self._session.execute(
            select(totals.c.total, LocalEvent)
            .select_from(
                totals.outerjoin(page, true()).outerjoin(LocalEvent, LocalEvent.id == page.c.id)
            )
            .order_by(page.c.starts_at, page.c.id)
            .options(
                selectinload(LocalEvent.organization).selectinload(Organization.partner_profile),
                selectinload(LocalEvent.neighborhood),
            )
        )
        rows = result.all()
        events = [event for _, event in rows if event is not None]
        return EventPage(events[:limit], rows[0].total, len(events) > limit)

    async def count_days(
        self, criteria: EventCriteria, *, as_of: datetime, days: Sequence[date]
    ) -> list[tuple[date, int]]:
        """Days with at least one event, in order. The bounds of each day come from the
        server; the filters are evaluated once for all of them."""
        found = (
            _matching(criteria, as_of)
            .add_columns(LocalEvent.ends_at)
            .cte("filtered")
            .prefix_with("MATERIALIZED")
        )
        instants = ARRAY(DateTime(timezone=True))
        calendar = (
            func.unnest(
                cast(list(days), ARRAY(Date)),
                cast([paris_midnight(day) for day in days], instants),
                cast([next_paris_midnight(day) for day in days], instants),
            )
            .table_valued(
                column("day", Date),
                column("opens_at", DateTime(timezone=True)),
                column("closes_at", DateTime(timezone=True)),
                name="calendar",
            )
            .render_derived()
        )
        touches = and_(
            found.c.starts_at < calendar.c.closes_at,
            _touches(found.c.starts_at, found.c.ends_at, calendar.c.opens_at),
        )
        result = await self._session.execute(
            select(calendar.c.day, func.count())
            .select_from(calendar.join(found, touches))
            .group_by(calendar.c.day)
            .order_by(calendar.c.day)
        )
        return [(day, count) for day, count in result.all()]


def _matching(criteria: EventCriteria, as_of: datetime) -> Select[Any]:
    """Every filter but the period."""
    stmt = select(LocalEvent.id, LocalEvent.starts_at).where(
        LocalEvent.moderation_status == LocalEventModerationStatus.APPROVED.value,
        LocalEvent.is_cancelled.is_(False),
        LocalEvent.visibility == LocalEventVisibility.PUBLIC.value,
        _still_listed(as_of),
    )
    if criteria.city is not None:
        stmt = stmt.where(func.lower(LocalEvent.city) == criteria.city.lower())
    if criteria.organization_slug is not None:
        stmt = stmt.join(Organization, Organization.id == LocalEvent.organization_id).where(
            Organization.slug == criteria.organization_slug
        )
    if criteria.q is not None:
        stmt = stmt.where(LocalEvent.discovery_vector.op("@@")(discovery_query(criteria.q)))
    return stmt


def _in_period(stmt: Select[Any], criteria: EventCriteria) -> Select[Any]:
    if criteria.date_to is not None:
        stmt = stmt.where(LocalEvent.starts_at < next_paris_midnight(criteria.date_to))
    if criteria.date_from is not None:
        opens_at = paris_midnight(criteria.date_from)
        stmt = stmt.where(_touches(LocalEvent.starts_at, LocalEvent.ends_at, opens_at))
    return stmt


def _still_listed(as_of: datetime) -> ColumnElement[bool]:
    """``effective_end(starts_at, ends_at) > as_of``, in SQL (``local_event_timing``)."""
    starts_at, ends_at = LocalEvent.starts_at, LocalEvent.ends_at
    return or_(
        and_(ends_at >= starts_at, ends_at > as_of),
        and_(
            or_(ends_at.is_(None), ends_at < starts_at),
            or_(
                starts_at >= paris_midnight(paris_day(as_of)),
                starts_at > as_of - timedelta(hours=2),
            ),
        ),
    )


def _touches(
    starts_at: SQLColumnExpression[datetime],
    ends_at: SQLColumnExpression[datetime | None],
    opens_at: SQLColumnExpression[datetime] | datetime,
) -> ColumnElement[bool]:
    """Not over when the day opens. An end at midnight sharp excludes the day it opens."""
    return or_(starts_at >= opens_at, and_(ends_at > starts_at, ends_at > opens_at))


def _after(page: CTE, position: EventCursor) -> ColumnElement[bool]:
    """``id`` separates identical starts: without it, some would be skipped."""
    return tuple_(page.c.starts_at, page.c.id) > (position.starts_at, position.event_id)
