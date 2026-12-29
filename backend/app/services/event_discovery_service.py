"""Event discovery (EV-01): search, period, cursor and days of the public list."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.event_discovery_constants import EVENT_DISCOVERY_HORIZON_DAYS
from app.core.event_discovery_criteria import (
    EventCriteria,
    clean_city,
    clean_organization_slug,
    clean_search,
    parse_period,
)
from app.core.event_discovery_cursor import (
    EventCursor,
    decode_cursor,
    encode_cursor,
    invalid_cursor,
)
from app.core.paris_days import paris_day
from app.models.user import User
from app.repositories.event_discovery_repository import EventDiscoveryRepository
from app.schemas.event_discovery import (
    EventDay,
    EventDaysApplied,
    EventDaysResponse,
    EventDiscoveryListResponse,
    EventListApplied,
)
from app.services.local_event_service import LocalEventService


def utc_now() -> datetime:
    return datetime.now(UTC)


class EventDiscoveryService:
    def __init__(self, session: AsyncSession) -> None:
        self._discovery = EventDiscoveryRepository(session)
        self._events = LocalEventService(session)

    async def list_events(
        self,
        user: User | None,
        *,
        city: str | None,
        organization_slug: str | None,
        q: str | None,
        date_from: str | None,
        date_to: str | None,
        cursor: str | None,
        page: int | None,
        page_size: int,
    ) -> EventDiscoveryListResponse:
        now = utc_now()
        first_day, last_day = parse_period(date_from, date_to)
        criteria = EventCriteria(
            city=clean_city(city, user.city if user else None),
            q=clean_search(q),
            date_from=first_day,
            date_to=last_day,
            organization_slug=clean_organization_slug(organization_slug),
        )
        position = _read_position(cursor, page, criteria, now)
        # The first page freezes who is still listed; its data stay alive.
        as_of = position.as_of if position else now
        number = page or 1
        found = await self._discovery.fetch_page(
            criteria,
            as_of=as_of,
            limit=page_size,
            offset=(number - 1) * page_size,
            after=position,
        )
        next_cursor = None
        if found.has_more:
            last = found.events[-1]
            next_cursor = encode_cursor(EventCursor(as_of, last.starts_at, last.id), criteria)
        return EventDiscoveryListResponse(
            items=await self._events.present_page(found.events, user, now=now),
            total=found.total,
            page=number,
            page_size=page_size,
            next_cursor=next_cursor,
            applied=EventListApplied(
                city=criteria.city,
                q=criteria.q,
                date_from=criteria.date_from,
                date_to=criteria.date_to,
                organization_slug=criteria.organization_slug,
            ),
        )

    async def list_days(
        self, user: User | None, *, city: str | None, q: str | None
    ) -> EventDaysResponse:
        now = utc_now()
        criteria = EventCriteria(
            city=clean_city(city, user.city if user else None), q=clean_search(q)
        )
        today = paris_day(now)
        days = [today + timedelta(days=n) for n in range(EVENT_DISCOVERY_HORIZON_DAYS)]
        counts = await self._discovery.count_days(criteria, as_of=now, days=days)
        return EventDaysResponse(
            days=[EventDay(date=day, count=count) for day, count in counts],
            date_from=days[0],
            date_to=days[-1],
            applied=EventDaysApplied(city=criteria.city, q=criteria.q),
        )


def _read_position(
    cursor: str | None, page: int | None, criteria: EventCriteria, now: datetime
) -> EventCursor | None:
    if cursor is None:
        return None
    if page is not None:
        raise invalid_cursor("Un curseur ne s'utilise pas avec un numéro de page.")
    return decode_cursor(cursor, criteria, now)
