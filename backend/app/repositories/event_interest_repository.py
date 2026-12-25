"""Event interest persistence (PRD-EVENT-INTEREST-01) — the only writer of the table.

Expected order inside ONE transaction: ``lock_pair``, then ``read_state`` (or a read of
the interest) as a separate statement, then the writes. A write made elsewhere would not
advance the revision and old commands would stay valid.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import delete, func, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.event_interest_barrier import AUTHORIZE_WRITES_SQL
from app.models.event_interest_protocol import EventInterestProtocol, EventInterestRevision
from app.models.local_event import EventInterest


@dataclass(frozen=True)
class InterestState:
    interested: bool
    interest_count: int
    revision: int
    generation: uuid.UUID


class EventInterestRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def read_state(
        self, *, user_id: uuid.UUID, event_id: uuid.UUID
    ) -> InterestState | None:
        """State, revision and generation of the same instant: a SINGLE statement. In two
        reads, an old state could be paired with a recent revision, then accepted.

        ``None`` when the generation is missing: no command can be judged.
        """
        interested = (
            select(EventInterest.id)
            .where(EventInterest.user_id == user_id, EventInterest.event_id == event_id)
            .exists()
        )
        interest_count = (
            select(func.count())
            .select_from(EventInterest)
            .where(EventInterest.event_id == event_id)
            .scalar_subquery()
        )
        revision = (
            select(EventInterestRevision.revision)
            .where(
                EventInterestRevision.user_id == user_id,
                EventInterestRevision.event_id == event_id,
            )
            .scalar_subquery()
        )
        row = (
            await self._session.execute(
                select(
                    interested.label("interested"),
                    interest_count.label("interest_count"),
                    func.coalesce(revision, 0).label("revision"),
                    EventInterestProtocol.generation,
                ).where(EventInterestProtocol.id == 1)
            )
        ).one_or_none()
        if row is None:
            return None
        return InterestState(
            interested=bool(row.interested),
            interest_count=int(row.interest_count),
            revision=int(row.revision),
            generation=row.generation,
        )

    async def lock_pair(self, *, user_id: uuid.UUID, event_id: uuid.UUID) -> None:
        """One command at a time per account/event pair, even if the pair is new: the row
        to lock is created first, and a second creation waits for the first one."""
        await self._session.execute(
            insert(EventInterestRevision)
            .values(user_id=user_id, event_id=event_id, revision=0)
            .on_conflict_do_nothing()
        )
        await self._session.execute(
            select(EventInterestRevision.revision)
            .where(
                EventInterestRevision.user_id == user_id,
                EventInterestRevision.event_id == event_id,
            )
            .with_for_update()
        )

    async def authorize_writes(self) -> None:
        """Marker of the write barrier, for this transaction. Never for the ``POST``."""
        await self._session.execute(text(AUTHORIZE_WRITES_SQL))

    async def write(self, *, user_id: uuid.UUID, event_id: uuid.UUID, interested: bool) -> None:
        """Set the interest and advance the revision, even if the interest already matches:
        otherwise a delayed opposite command would still be current."""
        if interested:
            await self._session.execute(
                insert(EventInterest)
                .values(id=uuid.uuid4(), user_id=user_id, event_id=event_id)
                .on_conflict_do_nothing(constraint="uq_event_interests_user_event")
            )
        else:
            await self._session.execute(
                delete(EventInterest).where(
                    EventInterest.user_id == user_id, EventInterest.event_id == event_id
                )
            )
        await self._session.execute(
            update(EventInterestRevision)
            .where(
                EventInterestRevision.user_id == user_id,
                EventInterestRevision.event_id == event_id,
            )
            .values(revision=EventInterestRevision.revision + 1)
        )

    async def read_generation(self) -> uuid.UUID | None:
        generation: uuid.UUID | None = await self._session.scalar(
            select(EventInterestProtocol.generation).where(EventInterestProtocol.id == 1)
        )
        return generation

    async def renew_generation(self, *, expected: uuid.UUID) -> uuid.UUID | None:
        """Refuse every command issued so far. ``None`` if ``expected`` is not current.

        Only with the commands closed: a command already past its check would still commit.
        """
        renewed: uuid.UUID | None = await self._session.scalar(
            update(EventInterestProtocol)
            .where(EventInterestProtocol.id == 1, EventInterestProtocol.generation == expected)
            .values(generation=uuid.uuid4())
            .returning(EventInterestProtocol.generation)
        )
        return renewed
