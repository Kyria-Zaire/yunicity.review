"""Event interest rules (PRD-EVENT-INTEREST-01).

A command is applied only if it carries the current generation and revision. An accepted
command therefore invalidates every command issued before it, however late it arrives.

Once the event has ended, interest can only be withdrawn (EVENTS-PAST-SERVER-01).
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.event_interest_constants import EVENT_INTEREST_NO_STORE
from app.core.local_event_timing import LocalEventTimeStatus, resolve_time_status
from app.db.event_interest_barrier import is_barrier_refusal
from app.models.local_event import LocalEvent
from app.models.user import User
from app.repositories.event_interest_repository import EventInterestRepository, InterestState
from app.repositories.local_event_repository import LocalEventRepository
from app.schemas.event_interest import EventInterestStateResponse
from app.schemas.local_event import EventInterestToggleResponse
from app.services.local_event_service import LocalEventService


def commands_not_enabled() -> AppError:
    return AppError(
        status_code=503,
        code="EVENT_INTEREST_NOT_ENABLED",
        detail="Cette action n'est pas disponible pour le moment.",
    )


def toggle_retired() -> AppError:
    return AppError(
        status_code=405,
        code="EVENT_INTEREST_TOGGLE_RETIRED",
        detail="Cette version n'est plus à jour. Rechargez la page pour modifier votre choix.",
        headers={"Allow": "GET, PUT, DELETE", **EVENT_INTEREST_NO_STORE},
    )


def _refuse_if_ended(event: LocalEvent) -> None:
    """Not a 409: clients read a 409 as a conflict that carries the current state."""
    status = resolve_time_status(event.starts_at, event.ends_at, datetime.now(UTC))
    if status is LocalEventTimeStatus.ENDED:
        raise AppError(
            status_code=422,
            code="EVENT_ENDED",
            detail="Cet événement est terminé.",
        )


def _response(event_id: uuid.UUID, state: InterestState) -> EventInterestStateResponse:
    return EventInterestStateResponse(
        event_id=event_id,
        interested=state.interested,
        interest_count=state.interest_count,
        revision=state.revision,
        generation=state.generation,
    )


class EventInterestService:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self._events = LocalEventService(session)
        self._event_rows = LocalEventRepository(session)
        self._interests = EventInterestRepository(session)

    async def get_state(self, user: User, event_id: uuid.UUID) -> EventInterestStateResponse:
        await self._events.require_public_event(event_id)
        return _response(event_id, await self._read_state(user.id, event_id))

    async def set_interest(
        self,
        user: User,
        event_id: uuid.UUID,
        *,
        interested: bool,
        expected_revision: int,
        expected_generation: uuid.UUID,
    ) -> EventInterestStateResponse:
        user_id = user.id
        event = await self._events.require_public_event(event_id)
        if interested:
            # Before the lock, which creates the revision row.
            _refuse_if_ended(event)
        await self._interests.lock_pair(user_id=user_id, event_id=event_id)
        current = await self._read_state(user_id, event_id)
        if (current.generation, current.revision) != (expected_generation, expected_revision):
            await self._session.rollback()
            raise AppError(
                status_code=409,
                code="EVENT_INTEREST_REVISION_CONFLICT",
                detail="Votre choix a changé entre-temps.",
                metadata=_response(event_id, current).model_dump(mode="json"),
            )
        await self._interests.authorize_writes()
        await self._interests.write(user_id=user_id, event_id=event_id, interested=interested)
        applied = await self._read_state(user_id, event_id)
        await self._session.commit()
        return _response(event_id, applied)

    async def toggle(self, user: User, event_id: uuid.UUID) -> EventInterestToggleResponse:
        """Historical ``POST``: inverts whatever it finds, so a late call cannot be told
        from a wanted one. It advances the revision like a command, but independently of
        the generation and without the barrier marker."""
        user_id = user.id
        await self._events.require_public_event(event_id)
        await self._interests.lock_pair(user_id=user_id, event_id=event_id)
        existing = await self._event_rows.get_interest(user_id=user_id, event_id=event_id)
        interested = existing is None
        try:
            await self._interests.write(user_id=user_id, event_id=event_id, interested=interested)
        except DBAPIError as error:
            if not is_barrier_refusal(error):
                raise
            # The barrier outlives a forgotten switch: same answer as a closed ``POST``.
            await self._session.rollback()
            raise toggle_retired() from error
        interest_count = await self._event_rows.count_interests_for_event(event_id)
        await self._session.commit()
        return EventInterestToggleResponse(
            event_id=event_id, interested=interested, interest_count=interest_count
        )

    async def _read_state(self, user_id: uuid.UUID, event_id: uuid.UUID) -> InterestState:
        state = await self._interests.read_state(user_id=user_id, event_id=event_id)
        if state is None:
            raise commands_not_enabled()
        return state
