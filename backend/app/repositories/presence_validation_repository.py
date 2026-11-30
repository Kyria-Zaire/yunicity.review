"""Data access for agent presence validation (PASSPORT-PRESENCE-01C, ADR § 7).

Lock order of a confirmation (CTO decision E1 of 01C, amended after the reviews of
e824f6bb, ab596b53, 19b7f6c7 and c886f870). Principle: EVERY ``users`` row referenced by
a row the confirmation locks is locked before that row, on every path (early refusals
and replays included), and each locked row is checked as soon as its lock is granted.

    agent user (FOR SHARE) -> [unlocked discovery: assignment, operation, campaign and
    its event's creator, session lookup, referenced accounts] -> participant user (FOR
    SHARE) -> referenced users (FOR SHARE: campaign creator, event creator, assignment
    editor, registration editor) -> assignment (FOR SHARE) -> campaign (FOR SHARE)
    -> Passport (FOR UPDATE) -> session re-read by id (FOR UPDATE) -> registration
    (FOR SHARE)

A hard deletion locks its ``users`` row first, then the rows that reference it: CASCADE
(passports, sessions, registrations, assignments of the agent) or SET NULL
(``presence_campaigns.created_by_user_id``, ``presence_agent_assignments.
changed_by_user_id``, ``presence_registrations.changed_by_user_id``, migration 0067).
One dependency is indirect: deleting an event's creator deletes the event (CASCADE on
``local_events.created_by_user_id``), which sets ``presence_campaigns.local_event_id``
to NULL. The event's creator is therefore locked like a direct reference of the
campaign (review of 48aa1a27).
Locking every referenced account first follows that parent -> child order, so no
deletion can deadlock with a confirmation; a suspension or a deletion request (``UPDATE
users``) is serialised with it. The references are re-read under each lock: one that
changed meanwhile restarts the attempt at once, before the next lock is awaited
(``lock plan``), at most twice before a retryable ``503`` with nothing written. No
session row is ever locked before its Passport, as in the 01B issuance (Passport, then
sessions).

Time: every decision uses the PostgreSQL wall clock ``clock_timestamp()``. The clock is
read by a separate statement *after the last lock* is granted (``clock_now``): an
expression in the select list of a locking query may be evaluated before the lock wait.
The consumption re-checks expiry and the campaign window atomically on ONE clock value,
which also becomes ``consumed_at`` and the presence ``validated_at``; ``created_at`` is
set from the same clock explicitly. The ``now()`` server defaults are never relied upon.

Only peppered digests are read or written; this module never sees a clear credential.
"""

from __future__ import annotations

import uuid
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.dml import ReturningUpdate

from app.core.presence_constants import (
    PresenceAssignmentStatus,
    PresenceCampaignStatus,
    PresenceSource,
)
from app.core.presence_credentials import CredentialDigest
from app.core.sql_error_redaction import iter_linked
from app.models.local_event import LocalEvent
from app.models.passport import Passport
from app.models.presence import (
    PresenceAgentAssignment,
    PresenceCampaign,
    PresenceOperation,
    PresenceRecord,
    PresenceRegistration,
    PresenceSession,
)
from app.models.user import User
from app.models.user_profile import UserProfile
from app.repositories.presence_session_repository import db_clock

OPERATION_KEY_CONSTRAINT = "uq_presence_operations_agent_client_operation"
PRESENCE_UNIQUE_CONSTRAINT = "uq_presence_records_campaign_participant"


def violated_constraint(exc: IntegrityError) -> str | None:
    """Name of the violated constraint, read from the driver error chain.

    Never formats the exception: its parameters contain digests.
    """
    for link in iter_linked(exc):
        name = getattr(link, "constraint_name", None)
        if isinstance(name, str) and name:
            return name
    return None


def consume_session_statement(
    session_id: uuid.UUID, campaign_id: uuid.UUID
) -> ReturningUpdate[tuple[datetime]]:
    """The atomic consumption, on ONE clock value.

    ``clock_timestamp()`` is volatile, so PostgreSQL materialises the CTE and evaluates it
    once per statement; every reference (expiry, window bounds, ``consumed_at``) reads that
    single value. A test checks the plan holds exactly one ``clock_timestamp()`` call.
    """
    clock = select(db_clock().label("at")).cte("presence_consume_clock")
    return (
        update(PresenceSession)
        .where(
            PresenceSession.id == session_id,
            PresenceSession.consumed_at.is_(None),
            PresenceSession.expires_at > clock.c.at,
            PresenceCampaign.id == campaign_id,
            PresenceCampaign.status == PresenceCampaignStatus.OPEN.value,
            PresenceCampaign.presence_opens_at <= clock.c.at,
            PresenceCampaign.presence_closes_at > clock.c.at,
        )
        .values(consumed_at=clock.c.at)
        .returning(PresenceSession.consumed_at)
    )


@dataclass(frozen=True, slots=True)
class CampaignWindow:
    status: str
    presence_opens_at: datetime
    presence_closes_at: datetime
    created_by_user_id: uuid.UUID | None
    local_event_id: uuid.UUID | None


@dataclass(frozen=True, slots=True)
class SessionRef:
    id: uuid.UUID
    passport_id: uuid.UUID
    user_id: uuid.UUID


@dataclass(frozen=True, slots=True)
class SessionState:
    id: uuid.UUID
    user_id: uuid.UUID
    expires_at: datetime
    consumed: bool


@dataclass(frozen=True, slots=True)
class PassportState:
    status: str
    passport_number: str
    user_id: uuid.UUID


@dataclass(frozen=True, slots=True)
class ParticipantAccount:
    is_available: bool
    full_name: str
    profile_display_name: str | None


@dataclass(frozen=True, slots=True)
class AgentAccount:
    is_active: bool
    deletion_requested: bool


@dataclass(frozen=True, slots=True)
class RegistrationState:
    id: uuid.UUID
    status: str
    changed_by_user_id: uuid.UUID | None


@dataclass(frozen=True, slots=True)
class AssignmentState:
    active: bool
    changed_by_user_id: uuid.UUID | None


@dataclass(frozen=True, slots=True)
class RecordedPresence:
    id: uuid.UUID
    validated_at: datetime


@dataclass(frozen=True, slots=True)
class InsertedOperation:
    id: uuid.UUID
    created_at: datetime


class PresenceValidationRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def clock_now(self) -> datetime:
        value: datetime = (await self._session.execute(select(db_clock()))).scalar_one()
        return value

    # ------------------------------------------------------------ authorization

    async def lock_agent_account(self, agent_user_id: uuid.UUID) -> AgentAccount | None:
        """``FOR SHARE`` of the agent ``users`` row: the FIRST lock of a confirmation.

        Decision A1, option C: a suspension, a deletion request or a hard deletion of the
        agent can neither commit during the confirmation nor deadlock with it; the caller
        re-checks the availability read here, under the lock.
        """
        row = (
            await self._session.execute(
                select(User.is_active, User.deletion_requested_at)
                .where(User.id == agent_user_id)
                .with_for_update(read=True)
            )
        ).one_or_none()
        if row is None:
            return None
        return AgentAccount(
            is_active=bool(row.is_active),
            deletion_requested=row.deletion_requested_at is not None,
        )

    async def assignment_state(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, *, lock: bool
    ) -> AssignmentState | None:
        """The agent's assignment to this campaign, with the account that last changed it."""
        stmt = select(
            PresenceAgentAssignment.status, PresenceAgentAssignment.changed_by_user_id
        ).where(
            PresenceAgentAssignment.campaign_id == campaign_id,
            PresenceAgentAssignment.agent_user_id == agent_user_id,
        )
        if lock:
            stmt = stmt.with_for_update(read=True)
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return AssignmentState(
            active=row.status == PresenceAssignmentStatus.ACTIVE.value,
            changed_by_user_id=row.changed_by_user_id,
        )

    async def lock_accounts(self, user_ids: Collection[uuid.UUID]) -> None:
        """``FOR SHARE`` of further ``users`` rows, before the rows that reference them.

        A missing row (account deleted meanwhile) locks nothing: the references to it
        are ``NULL`` once its deletion has committed.
        """
        if not user_ids:
            return
        await self._session.execute(
            select(User.id)
            .where(User.id.in_(sorted(user_ids)))
            .order_by(User.id)
            .with_for_update(read=True)
        )

    async def has_active_assignment(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, *, lock: bool
    ) -> bool:
        """Active assignment of this agent to this campaign.

        An unknown campaign and a missing or revoked assignment are the same answer (E7):
        the campaign row is not read here.
        """
        stmt = select(PresenceAgentAssignment.id).where(
            PresenceAgentAssignment.campaign_id == campaign_id,
            PresenceAgentAssignment.agent_user_id == agent_user_id,
            PresenceAgentAssignment.status == PresenceAssignmentStatus.ACTIVE.value,
        )
        if lock:
            stmt = stmt.with_for_update(read=True)
        return (await self._session.execute(stmt)).scalar_one_or_none() is not None

    async def assigned_campaigns(self, agent_user_id: uuid.UUID) -> list[PresenceCampaign]:
        """Campaigns of the agent's active assignments, archived ones excluded (E9)."""
        result = await self._session.execute(
            select(PresenceCampaign)
            .join(
                PresenceAgentAssignment,
                PresenceAgentAssignment.campaign_id == PresenceCampaign.id,
            )
            .where(
                PresenceAgentAssignment.agent_user_id == agent_user_id,
                PresenceAgentAssignment.status == PresenceAssignmentStatus.ACTIVE.value,
                PresenceCampaign.status != PresenceCampaignStatus.ARCHIVED.value,
            )
            .order_by(PresenceCampaign.presence_opens_at, PresenceCampaign.id)
        )
        return list(result.scalars().all())

    # --------------------------------------------------------------- operations

    async def get_operation(
        self,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        *,
        campaign_id: uuid.UUID | None = None,
    ) -> PresenceOperation | None:
        stmt = select(PresenceOperation).where(
            PresenceOperation.agent_user_id == agent_user_id,
            PresenceOperation.client_operation_id == client_operation_id,
        )
        if campaign_id is not None:
            stmt = stmt.where(PresenceOperation.campaign_id == campaign_id)
        return (await self._session.execute(stmt)).scalar_one_or_none()

    async def insert_operation(
        self,
        *,
        campaign_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        request_fingerprint: str,
        participant_user_id: uuid.UUID | None,
        presence_id: uuid.UUID | None,
        source: PresenceSource,
        result: str,
        reason_code: str | None,
    ) -> InsertedOperation:
        row = (
            await self._session.execute(
                insert(PresenceOperation)
                .values(
                    id=uuid.uuid4(),
                    campaign_id=campaign_id,
                    agent_user_id=agent_user_id,
                    client_operation_id=client_operation_id,
                    request_fingerprint=request_fingerprint,
                    participant_user_id=participant_user_id,
                    presence_id=presence_id,
                    source=source.value,
                    result=result,
                    reason_code=reason_code,
                    created_at=db_clock(),
                )
                .returning(PresenceOperation.id, PresenceOperation.created_at)
            )
        ).one()
        return InsertedOperation(id=row.id, created_at=row.created_at)

    # ----------------------------------------------------------------- campaign

    async def campaign_window(self, campaign_id: uuid.UUID, *, lock: bool) -> CampaignWindow | None:
        stmt = select(
            PresenceCampaign.status,
            PresenceCampaign.presence_opens_at,
            PresenceCampaign.presence_closes_at,
            PresenceCampaign.created_by_user_id,
            PresenceCampaign.local_event_id,
        ).where(PresenceCampaign.id == campaign_id)
        if lock:
            stmt = stmt.with_for_update(read=True)
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return CampaignWindow(
            status=row.status,
            presence_opens_at=row.presence_opens_at,
            presence_closes_at=row.presence_closes_at,
            created_by_user_id=row.created_by_user_id,
            local_event_id=row.local_event_id,
        )

    async def event_creator(self, local_event_id: uuid.UUID | None) -> uuid.UUID | None:
        """Creator of the campaign's event, read WITHOUT lock, in its own statement.

        Indirect reference of the campaign (CASCADE on the event, then SET NULL on
        ``local_event_id``). The creator is only written when the event is created; the
        event row is not locked. Read after the campaign lock, ``local_event_id`` is the
        locked one; a join in the locking query is avoided on purpose (a re-check after a
        lock wait could drop the row if the event link changed).
        """
        if local_event_id is None:
            return None
        creator: uuid.UUID | None = (
            await self._session.execute(
                select(LocalEvent.created_by_user_id).where(LocalEvent.id == local_event_id)
            )
        ).scalar_one_or_none()
        return creator

    # ------------------------------------------------------- session and Passport

    async def find_session(self, credential: CredentialDigest) -> SessionRef | None:
        """Unlocked lookup by digest, only to learn which Passport to lock first (E1)."""
        column = (
            PresenceSession.qr_token_hmac
            if credential.source is PresenceSource.SCAN
            else PresenceSession.manual_code_hmac
        )
        row = (
            await self._session.execute(
                select(
                    PresenceSession.id, PresenceSession.passport_id, PresenceSession.user_id
                ).where(column == credential.digest)
            )
        ).one_or_none()
        if row is None:
            return None
        return SessionRef(id=row.id, passport_id=row.passport_id, user_id=row.user_id)

    async def passport_state(self, passport_id: uuid.UUID, *, lock: bool) -> PassportState | None:
        stmt = select(Passport.status, Passport.passport_number, Passport.user_id).where(
            Passport.id == passport_id
        )
        if lock:
            stmt = stmt.with_for_update()
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return PassportState(
            status=str(row.status), passport_number=row.passport_number, user_id=row.user_id
        )

    async def session_state(self, session_id: uuid.UUID, *, lock: bool) -> SessionState | None:
        """Re-read by id; with ``lock``, only once the Passport is locked (E1, E2)."""
        stmt = select(
            PresenceSession.id,
            PresenceSession.user_id,
            PresenceSession.expires_at,
            PresenceSession.consumed_at,
        ).where(PresenceSession.id == session_id)
        if lock:
            stmt = stmt.with_for_update()
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return SessionState(
            id=row.id,
            user_id=row.user_id,
            expires_at=row.expires_at,
            consumed=row.consumed_at is not None,
        )

    async def consume_session(
        self, session_id: uuid.UUID, campaign_id: uuid.UUID
    ) -> datetime | None:
        """Atomic single use, in the transaction that inserts the presence (ADR § 6).

        One ``clock_timestamp()`` value (a CTE, evaluated once) is compared with the
        session expiry AND the campaign window, and becomes ``consumed_at``: a session
        is never consumed outside ``opens_at <= t < closes_at`` nor at or after
        ``expires_at``, however long the caller waited before this statement. Returns
        that instant, or ``None`` if nothing was consumed.
        """
        result = await self._session.execute(consume_session_statement(session_id, campaign_id))
        consumed_at: datetime | None = result.scalar_one_or_none()
        return consumed_at

    # -------------------------------------------------------------- participant

    async def participant_account(
        self, user_id: uuid.UUID, *, lock: bool
    ) -> ParticipantAccount | None:
        """Account state; with ``lock``, ``FOR SHARE`` of the ``users`` row only.

        The lock serialises the check with a suspension or a deletion request (both
        ``UPDATE users``): neither can commit between this read and the presence.
        """
        stmt = (
            select(
                User.is_active,
                User.deletion_requested_at,
                User.full_name,
                UserProfile.display_name,
            )
            .outerjoin(UserProfile, UserProfile.user_id == User.id)
            .where(User.id == user_id)
        )
        if lock:
            stmt = stmt.with_for_update(read=True, of=User)
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return ParticipantAccount(
            is_available=bool(row.is_active) and row.deletion_requested_at is None,
            full_name=row.full_name,
            profile_display_name=row.display_name,
        )

    async def registration_state(
        self, campaign_id: uuid.UUID, user_id: uuid.UUID, *, lock: bool
    ) -> RegistrationState | None:
        stmt = select(
            PresenceRegistration.id,
            PresenceRegistration.status,
            PresenceRegistration.changed_by_user_id,
        ).where(
            PresenceRegistration.campaign_id == campaign_id,
            PresenceRegistration.user_id == user_id,
        )
        if lock:
            stmt = stmt.with_for_update(read=True)
        row = (await self._session.execute(stmt)).one_or_none()
        if row is None:
            return None
        return RegistrationState(
            id=row.id, status=row.status, changed_by_user_id=row.changed_by_user_id
        )

    # ----------------------------------------------------------------- presence

    async def recorded_presence(
        self, campaign_id: uuid.UUID, participant_user_id: uuid.UUID
    ) -> RecordedPresence | None:
        row = (
            await self._session.execute(
                select(PresenceRecord.id, PresenceRecord.validated_at).where(
                    PresenceRecord.campaign_id == campaign_id,
                    PresenceRecord.participant_user_id == participant_user_id,
                )
            )
        ).one_or_none()
        if row is None:
            return None
        return RecordedPresence(id=row.id, validated_at=row.validated_at)

    async def presence_by_id(self, presence_id: uuid.UUID) -> RecordedPresence | None:
        row = (
            await self._session.execute(
                select(PresenceRecord.id, PresenceRecord.validated_at).where(
                    PresenceRecord.id == presence_id
                )
            )
        ).one_or_none()
        if row is None:
            return None
        return RecordedPresence(id=row.id, validated_at=row.validated_at)

    async def insert_presence(
        self,
        *,
        campaign_id: uuid.UUID,
        participant_user_id: uuid.UUID,
        registration_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        source: PresenceSource,
        validated_at: datetime,
    ) -> RecordedPresence:
        """``validated_at`` is the consumption instant, inside the campaign window."""
        row = (
            await self._session.execute(
                insert(PresenceRecord)
                .values(
                    id=uuid.uuid4(),
                    campaign_id=campaign_id,
                    participant_user_id=participant_user_id,
                    registration_id=registration_id,
                    agent_user_id=agent_user_id,
                    source=source.value,
                    validated_at=validated_at,
                )
                .returning(PresenceRecord.id, PresenceRecord.validated_at)
            )
        ).one()
        return RecordedPresence(id=row.id, validated_at=row.validated_at)
