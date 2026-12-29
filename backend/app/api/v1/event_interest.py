"""Event interest commands (PRD-EVENT-INTEREST-01).

Order of the checks: switch, session, quota, event, then revision. Each one stops the
request before the next, and none of them writes.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable, Coroutine
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import PlainTextResponse
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.exceptions import HTTPException
from starlette.types import Message, Receive, Scope, Send

from app.core.config import get_settings
from app.core.dependencies import require_authenticated_user
from app.core.errors import AppError, app_error_handler
from app.core.event_interest_constants import (
    EVENT_INTEREST_NO_STORE,
    EVENT_INTEREST_READ_LIMIT,
    EVENT_INTEREST_READ_WINDOW_SECONDS,
    EVENT_INTEREST_REVISION_MAX,
    EVENT_INTEREST_WRITE_LIMIT,
    EVENT_INTEREST_WRITE_WINDOW_SECONDS,
)
from app.core.rate_limit import count_in_window
from app.db.session import get_db
from app.integrations.redis import get_redis_client
from app.models.user import User
from app.schemas.event_interest import EventInterestStateResponse
from app.services.event_interest_service import (
    EventInterestService,
    commands_not_enabled,
    toggle_retired,
)

logger = logging.getLogger(__name__)


class _NoStoreRoute(APIRoute):
    """``no-store`` on every answer of the route: refusals, validation, unexpected errors."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def _handle(request: Request) -> Response:
            response: Response
            try:
                response = await handler(request)
            except AppError as error:
                response = await app_error_handler(request, error)
            except RequestValidationError as error:
                response = await request_validation_exception_handler(request, error)
            response.headers.update(EVENT_INTEREST_NO_STORE)
            return response

        return _handle

    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Send Starlette's usual 500 from here: its own is built outside the application,
        out of reach of the route. The error still propagates, so the server logs and
        reports it as for any other route. The outcome of the command is then unknown:
        the answer must not look like a refusal."""
        started = False

        async def _send(message: Message) -> None:
            nonlocal started
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await super().handle(scope, receive, _send)
        except HTTPException:
            raise  # Method not allowed: an answer, made by the application.
        except Exception:
            if not started:
                answer = PlainTextResponse(
                    "Internal Server Error", status_code=500, headers=EVENT_INTEREST_NO_STORE
                )
                await answer(scope, receive, send)
            raise


async def _require_commands_enabled() -> None:
    if not get_settings().event_interest_commands_enabled:
        raise commands_not_enabled()


async def refuse_retired_toggle() -> None:
    """Dependency of the historical ``POST``, declared on its route so that it runs before
    the session and the database."""
    if get_settings().event_interest_toggle_closed:
        raise toggle_retired()


async def _enforce_limit(key: str, limit: int, window_seconds: int) -> None:
    """Unlike the shared limiter, refuses when Redis is not configured either (P8)."""
    client = get_redis_client()
    unavailable = AppError(
        status_code=503,
        code="EVENT_INTEREST_LIMITER_UNAVAILABLE",
        detail="Service momentanément indisponible. Réessayez dans un instant.",
    )
    if client is None:
        logger.error("event_interest_limiter_not_configured")
        raise unavailable
    try:
        count, remaining = await count_in_window(client, key, window_seconds)
    except Exception:
        logger.error("event_interest_limiter_unavailable", exc_info=True)
        raise unavailable from None
    if count > limit:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            detail="Trop de tentatives. Réessayez plus tard.",
            headers={"Retry-After": str(max(remaining, 1))},
        )


CurrentUser = Annotated[User, Depends(require_authenticated_user)]


async def _limit_reads(user: CurrentUser) -> None:
    await _enforce_limit(
        f"event-interest:read:{user.id}",
        EVENT_INTEREST_READ_LIMIT,
        EVENT_INTEREST_READ_WINDOW_SECONDS,
    )


async def _limit_writes(user: CurrentUser) -> None:
    await _enforce_limit(
        f"event-interest:write:{user.id}",
        EVENT_INTEREST_WRITE_LIMIT,
        EVENT_INTEREST_WRITE_WINDOW_SECONDS,
    )


Session = Annotated[AsyncSession, Depends(get_db)]
ExpectedRevision = Annotated[int, Query(ge=0, le=EVENT_INTEREST_REVISION_MAX)]
ExpectedGeneration = Annotated[uuid.UUID, Query()]

router = APIRouter(
    prefix="/events",
    tags=["events"],
    route_class=_NoStoreRoute,
    dependencies=[Depends(_require_commands_enabled)],
)


@router.get(
    "/{event_id}/interest",
    response_model=EventInterestStateResponse,
    dependencies=[Depends(_limit_reads)],
)
async def get_event_interest(
    event_id: uuid.UUID, current_user: CurrentUser, session: Session
) -> EventInterestStateResponse:
    return await EventInterestService(session).get_state(current_user, event_id)


@router.put(
    "/{event_id}/interest",
    response_model=EventInterestStateResponse,
    dependencies=[Depends(_limit_writes)],
)
async def put_event_interest(
    event_id: uuid.UUID,
    current_user: CurrentUser,
    session: Session,
    expected_revision: ExpectedRevision,
    expected_generation: ExpectedGeneration,
) -> EventInterestStateResponse:
    return await EventInterestService(session).set_interest(
        current_user,
        event_id,
        interested=True,
        expected_revision=expected_revision,
        expected_generation=expected_generation,
    )


@router.delete(
    "/{event_id}/interest",
    response_model=EventInterestStateResponse,
    dependencies=[Depends(_limit_writes)],
)
async def delete_event_interest(
    event_id: uuid.UUID,
    current_user: CurrentUser,
    session: Session,
    expected_revision: ExpectedRevision,
    expected_generation: ExpectedGeneration,
) -> EventInterestStateResponse:
    return await EventInterestService(session).set_interest(
        current_user,
        event_id,
        interested=False,
        expected_revision=expected_revision,
        expected_generation=expected_generation,
    )
