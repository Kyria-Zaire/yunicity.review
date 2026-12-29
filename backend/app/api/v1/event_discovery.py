"""Public event discovery (EV-01). Declared before ``events``: ``/days`` is not an id.

Order of the checks: session, quota, then criteria. A refused criterion counts.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.no_store_route import NoStoreRoute
from app.core.dependencies import get_current_user_optional
from app.core.errors import AppError
from app.core.event_discovery_constants import (
    EVENT_DISCOVERY_RATE_LIMIT,
    EVENT_DISCOVERY_RATE_WINDOW_SECONDS,
)
from app.core.event_discovery_criteria import is_blank
from app.core.local_event_constants import (
    LOCAL_EVENT_LIST_PAGE_SIZE_DEFAULT,
    LOCAL_EVENT_LIST_PAGE_SIZE_MAX,
)
from app.core.rate_limit import (
    RATE_LIMIT_BACKEND_UNAVAILABLE,
    count_in_window,
    rate_limit_identity,
)
from app.db.session import get_db
from app.integrations.redis import get_redis_client
from app.models.user import User
from app.schemas.event_discovery import EventDaysResponse, EventDiscoveryListResponse
from app.services.event_discovery_service import EventDiscoveryService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/events", tags=["events"], route_class=NoStoreRoute)

Session = Annotated[AsyncSession, Depends(get_db)]
OptionalUser = Annotated[User | None, Depends(get_current_user_optional)]
#: PostgreSQL has no NUL character: refused here (422), it would be a 500 there.
Text = Annotated[str | None, Query(pattern=r"^[^\x00]*$")]


@router.get("", response_model=EventDiscoveryListResponse)
async def list_local_events(
    request: Request,
    session: Session,
    current_user: OptionalUser,
    city: Text = None,
    organization_slug: Text = None,
    q: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    cursor: str | None = None,
    page: Annotated[int | None, Query(ge=1)] = None,
    page_size: Annotated[
        int, Query(ge=1, le=LOCAL_EVENT_LIST_PAGE_SIZE_MAX)
    ] = LOCAL_EVENT_LIST_PAGE_SIZE_DEFAULT,
) -> EventDiscoveryListResponse:
    # Without them, this is the request of older clients: never limited.
    if not is_blank(q) or any(value is not None for value in (date_from, date_to, cursor)):
        await _enforce_quota(request, current_user)
    return await EventDiscoveryService(session).list_events(
        current_user,
        city=city,
        organization_slug=organization_slug,
        q=q,
        date_from=date_from,
        date_to=date_to,
        cursor=cursor,
        page=page,
        page_size=page_size,
    )


@router.get("/days", response_model=EventDaysResponse)
async def list_event_days(
    request: Request,
    session: Session,
    current_user: OptionalUser,
    city: Text = None,
    q: str | None = None,
) -> EventDaysResponse:
    await _enforce_quota(request, current_user)
    return await EventDiscoveryService(session).list_days(current_user, city=city, q=q)


async def _enforce_quota(request: Request, user: User | None) -> None:
    """One counter for both routes. ``enforce_rate_limit`` gives no ``Retry-After``."""
    client = get_redis_client()
    if client is None:
        return  # Not configured: no limit, as everywhere (see ``rate_limit``).
    who = f"user:{user.id}" if user else f"ip:{rate_limit_identity(_client_ip(request))}"
    try:
        count, remaining = await count_in_window(
            client, f"rl:event-discovery:{who}", EVENT_DISCOVERY_RATE_WINDOW_SECONDS
        )
    except Exception:
        logger.error("event_discovery_limiter_unavailable", exc_info=True)
        raise AppError(
            status_code=503,
            code=RATE_LIMIT_BACKEND_UNAVAILABLE,
            detail="Service momentanément indisponible. Réessayez dans un instant.",
        ) from None
    if count > EVENT_DISCOVERY_RATE_LIMIT:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            detail="Trop de requêtes. Réessayez dans un instant.",
            headers={"Retry-After": str(max(remaining, 1))},
        )


def _client_ip(request: Request) -> str:
    # TODO(debt): same function in the other routers, and the first X-Forwarded-For entry
    # is chosen by the caller. To be fixed for all of them at once, not in EV-01.
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"
