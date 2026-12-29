"""Event discovery API contract (EV-01)."""

from __future__ import annotations

from datetime import date

from pydantic import BaseModel

from app.schemas.local_event import LocalEventListResponse


class EventDaysApplied(BaseModel):
    """Criteria really filtered. ``null`` means no filter, never an ignored one."""

    city: str | None
    q: str | None


class EventListApplied(EventDaysApplied):
    date_from: date | None
    date_to: date | None
    organization_slug: str | None


class EventDiscoveryListResponse(LocalEventListResponse):
    """``total`` counts every page. ``page`` has no meaning with a cursor."""

    next_cursor: str | None
    applied: EventListApplied


class EventDay(BaseModel):
    date: date
    count: int


class EventDaysResponse(BaseModel):
    """``date_from`` and ``date_to`` bound the horizon, both included."""

    days: list[EventDay]
    date_from: date
    date_to: date
    applied: EventDaysApplied
