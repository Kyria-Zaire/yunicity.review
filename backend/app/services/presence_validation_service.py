"""Agent presence validation (PASSPORT-PRESENCE-01C, ADR § 5, § 7 and § 8, PRD § 6).

Confirmation, in ONE transaction (CTO decisions E1 and E2 of 01C, lock order amended
after the reviews of e824f6bb, ab596b53, 19b7f6c7 and c886f870). Principle (the "lock
plan"), on EVERY path, early refusals and replays included: every ``users`` row
referenced by a row the confirmation locks is locked BEFORE that row, and each locked
row is checked against the plan as soon as its lock is granted, before the next lock is
awaited; a decision taken on an unlocked read is taken again under the locks.

1. agent account (``FOR SHARE``), availability re-checked -> refused like the
   authentication, no row (decision A1, option C);
2. discovery WITHOUT lock: assignment (inactive -> its editor, then the assignment,
   locked: ``403`` before any credential lookup, no row); existing operation (replay
   under the same two locks, or ``409 IDEMPOTENCY_KEY_REUSED``); campaign status and
   window (refusal decided under the assignment and campaign locks, their editor and
   creators locked first, still before any lookup); session looked up by digest
   (unknown -> ``INVALID`` under the same locks); accounts referenced by the rows to
   lock (campaign creator, creator of the campaign's event, an indirect reference,
   assignment and registration editors);
3. every lock, accounts first: participant user, referenced users (``FOR SHARE``) ->
   assignment (``FOR SHARE``, ``403`` if revoked) -> campaign (``FOR SHARE``) ->
   Passport (``FOR UPDATE``) -> session re-read (``FOR UPDATE``) -> registration
   (``FOR SHARE``); a row referencing an account outside the plan restarts the attempt
   at once, at most twice, then ``503 PRESENCE_CONFIRMATION_BUSY`` (nothing written). A
   revoked assignment answers ``403`` first: that refusal writes nothing and awaits no
   further lock;
4. T1, one ``clock_timestamp()`` read behind every lock wait, then on that clock:
   campaign status and window -> session gone, purged by 01B (``INVALID``) ->
   self-validation -> expired (``EXPIRED``) -> Passport and account active ->
   registration ``confirmed``;
5. presence already recorded -> ``already_processed``, the session is NOT consumed;
6. session already consumed -> ``USED``;
7. T2: atomic consumption guarded by expiry AND window on one clock value (which
   becomes ``validated_at``), presence and ``posted`` operation, commit.

Business refusals are stored as ``rejected`` operations and committed before the error
is raised (E3). A unique violation is never followed by a second write: the key race is
replayed in a new transaction, a presence race is retried once and becomes
``already_processed``.
"""

from __future__ import annotations

import hmac
import logging
import uuid
from datetime import datetime

from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.errors import AppError
from app.core.passport_constants import PassportStatus
from app.core.presence_constants import (
    PRESENCE_CONFIRM_ACTION,
    PRESENCE_ERROR_RESPONSES,
    PRESENCE_PERSISTED_REJECTIONS,
    PresenceCampaignStatus,
    PresenceErrorCode,
    PresenceOperationResult,
    PresenceRegistrationStatus,
)
from app.core.presence_credentials import (
    CredentialDigest,
    credential_digest,
    operation_fingerprint,
)
from app.core.presence_request import AgentCredential, ConfirmationBody
from app.core.presence_rules import (
    is_expired,
    is_within_window,
    mask_passport_number,
    participant_display_name,
    participant_initial,
)
from app.models.presence import PresenceOperation
from app.repositories.presence_validation_repository import (
    OPERATION_KEY_CONSTRAINT,
    PRESENCE_UNIQUE_CONSTRAINT,
    AgentAccount,
    AssignmentState,
    CampaignWindow,
    PresenceValidationRepository,
    violated_constraint,
)
from app.schemas.presence_agent import (
    AssignedCampaignResponse,
    ConfirmationResponse,
    OperationStatusResponse,
    ParticipantPreview,
    ResolveResponse,
)

logger = logging.getLogger(__name__)

#: A presence race (two sessions of one participant) can only happen if the Passport
#: lock were bypassed; one retry turns it into ``already_processed``.
_MAX_PRESENCE_RACE_RETRIES = 1
#: Restarts when an account reference of a locked row changed since the discovery (a
#: staff edit racing the confirmation). Every attempt is verified; when the plan still
#: changes after this many restarts, the transaction is rolled back and the request is
#: refused with a retryable ``503`` (CTO decision on 466f9360): no operation, no
#: consumption, so the client retries with the same ``client_operation_id``.
_MAX_LOCK_PLAN_RESTARTS = 2


def presence_error(
    code: PresenceErrorCode | str, *, metadata: dict[str, object] | None = None
) -> AppError:
    status_code, detail = PRESENCE_ERROR_RESPONSES[code]
    return AppError(status_code=status_code, code=str(code), detail=detail, metadata=metadata)


def credential_invalid() -> AppError:
    """Fixed ``422`` for any malformed body or credential: nothing of the input echoed."""
    return presence_error(PresenceErrorCode.CREDENTIAL_INVALID)


def agent_account_refusal(account: AgentAccount | None) -> AppError | None:
    """Refusal of an agent account found unavailable under its lock (A1, option C).

    Same codes, messages and precedence as ``app.core.dependencies.get_current_user``:
    the authentication is re-evaluated, not extended. A test compares both answers.
    """
    # TODO(debt): share these refusals with get_current_user instead of mirroring them;
    # changing that dependency is outside PASSPORT-PRESENCE-01.
    if account is None:
        return AppError(status_code=401, code="UNAUTHORIZED", detail="Utilisateur introuvable.")
    if account.deletion_requested:
        return AppError(
            status_code=403,
            code="ACCOUNT_PENDING_DELETION",
            detail=(
                "La suppression de ce compte a été demandée. "
                "Utilisez le lien d'annulation reçu par e-mail pour le réactiver."
            ),
        )
    if not account.is_active:
        return AppError(status_code=403, code="ACCOUNT_SUSPENDED", detail="Ce compte est suspendu.")
    return None


class _LockPlanChanged(Exception):
    """Internal signal: an account reference of a locked row was not locked first."""


def _campaign_refusal(window: CampaignWindow, now: datetime) -> PresenceErrorCode | None:
    if window.status != PresenceCampaignStatus.OPEN:
        return PresenceErrorCode.CAMPAIGN_NOT_OPEN
    if not is_within_window(window.presence_opens_at, window.presence_closes_at, now):
        return PresenceErrorCode.OUTSIDE_WINDOW
    return None


def _referenced_accounts(*user_ids: uuid.UUID | None) -> frozenset[uuid.UUID]:
    return frozenset(user_id for user_id in user_ids if user_id is not None)


def _check_lock_plan(plan: frozenset[uuid.UUID], *user_ids: uuid.UUID | None) -> None:
    """Called as soon as a row is locked, before the next lock is awaited: a reference
    to an account outside the plan (changed since the discovery) restarts the attempt,
    so no row is ever held during a lock wait with an unlocked account behind it."""
    if not _referenced_accounts(*user_ids) <= plan:
        raise _LockPlanChanged


class _Rejection(Exception):
    """Internal signal: a business refusal to store as a ``rejected`` operation."""

    def __init__(self, code: PresenceErrorCode, participant_user_id: uuid.UUID | None) -> None:
        super().__init__(code.value)
        self.code = code
        self.participant_user_id = participant_user_id


class PresenceValidationService:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self._repo = PresenceValidationRepository(session)

    # ------------------------------------------------------------ authorization

    async def ensure_assigned(self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID) -> None:
        """``403`` before the body is even parsed; same answer for an unknown campaign."""
        try:
            assigned = await self._repo.has_active_assignment(
                campaign_id, agent_user_id, lock=False
            )
        finally:
            await self._session.rollback()
        if not assigned:
            logger.info(
                "presence_agent_not_assigned agent_id=%s campaign_id=%s",
                agent_user_id,
                campaign_id,
            )
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)

    # ----------------------------------------------------------------- listing

    async def assigned_campaigns(self, agent_user_id: uuid.UUID) -> list[AssignedCampaignResponse]:
        try:
            campaigns = await self._repo.assigned_campaigns(agent_user_id)
            return [
                AssignedCampaignResponse.model_validate(
                    {
                        "id": campaign.id,
                        "title": campaign.title,
                        "city": campaign.city,
                        "status": campaign.status,
                        "presence_opens_at": campaign.presence_opens_at,
                        "presence_closes_at": campaign.presence_closes_at,
                        "is_test": campaign.is_test,
                    }
                )
                for campaign in campaigns
            ]
        finally:
            await self._session.rollback()

    # ----------------------------------------------------------------- resolve

    async def resolve(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, credential: AgentCredential
    ) -> ResolveResponse:
        """Read only, no lock and no audit row; same checks and order as a confirmation."""
        digest = self._digest(credential)
        try:
            response = await self._resolve(campaign_id, agent_user_id, digest)
        except AppError as exc:
            logger.info(
                "presence_resolve agent_id=%s campaign_id=%s outcome=%s",
                agent_user_id,
                campaign_id,
                exc.code,
            )
            raise
        finally:
            await self._session.rollback()
        logger.info(
            "presence_resolve agent_id=%s campaign_id=%s outcome=%s",
            agent_user_id,
            campaign_id,
            response.reason_code or ("eligible" if response.eligible else response.presence_status),
        )
        return response

    async def _resolve(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, digest: CredentialDigest
    ) -> ResolveResponse:
        if not await self._repo.has_active_assignment(campaign_id, agent_user_id, lock=False):
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        await self._check_campaign(campaign_id, lock=False)

        ref = await self._repo.find_session(digest)
        if ref is None:
            raise presence_error(PresenceErrorCode.CREDENTIAL_INVALID)
        passport = await self._repo.passport_state(ref.passport_id, lock=False)
        state = await self._repo.session_state(ref.id, lock=False)
        now = await self._repo.clock_now()
        if passport is None or state is None:
            raise presence_error(PresenceErrorCode.CREDENTIAL_INVALID)
        if state.user_id == agent_user_id:
            raise presence_error(PresenceErrorCode.SELF_VALIDATION_FORBIDDEN)
        if is_expired(state.expires_at, now):
            raise presence_error(PresenceErrorCode.CREDENTIAL_EXPIRED)
        account = await self._repo.participant_account(state.user_id, lock=False)
        if account is None or not account.is_available or passport.status != PassportStatus.ACTIVE:
            raise presence_error(PresenceErrorCode.PASSPORT_NOT_ACTIVE)

        preview = ParticipantPreview(
            display_name=participant_display_name(account.profile_display_name, account.full_name),
            initial=participant_initial(account.full_name),
            passport_masked=mask_passport_number(passport.passport_number),
        )
        registration = await self._repo.registration_state(campaign_id, state.user_id, lock=False)
        if registration is None:
            return ResolveResponse(
                participant=preview,
                registration_status="none",
                presence_status="none",
                eligible=False,
                reason_code=PresenceErrorCode.NOT_REGISTERED.value,
            )
        if registration.status != PresenceRegistrationStatus.CONFIRMED:
            return ResolveResponse(
                participant=preview,
                registration_status="cancelled",
                presence_status="none",
                eligible=False,
                reason_code=PresenceErrorCode.REGISTRATION_CANCELLED.value,
            )
        if await self._repo.recorded_presence(campaign_id, state.user_id) is not None:
            return ResolveResponse(
                participant=preview,
                registration_status="confirmed",
                presence_status="already_present",
                eligible=False,
                reason_code=None,
            )
        if state.consumed:
            raise presence_error(PresenceErrorCode.CREDENTIAL_USED)
        return ResolveResponse(
            participant=preview,
            registration_status="confirmed",
            presence_status="none",
            eligible=True,
            reason_code=None,
        )

    # ---------------------------------------------------------------- confirm

    async def confirm(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, body: ConfirmationBody
    ) -> tuple[int, ConfirmationResponse]:
        """Return ``(status_code, response)``; business refusals raise ``AppError``."""
        digest = self._digest(body.credential)
        fingerprint = operation_fingerprint(
            action=PRESENCE_CONFIRM_ACTION,
            campaign_id=campaign_id,
            credential=digest,
            pepper=get_settings().presence_token_pepper,
        )
        presence_race_retries = 0
        lock_plan_restarts = 0
        replay_committed = False
        while True:
            try:
                if replay_committed:
                    # Same-key race lost: replay in a NEW transaction, under the lock
                    # plan and its restart bound, like any attempt.
                    return await self._replay_committed(
                        campaign_id, agent_user_id, body.client_operation_id, fingerprint
                    )
                return await self._confirm_once(
                    campaign_id,
                    agent_user_id,
                    body.client_operation_id,
                    digest,
                    fingerprint,
                )
            except _LockPlanChanged:
                # Raised before any write: the rollback only releases the locks.
                await self._session.rollback()
                if lock_plan_restarts >= _MAX_LOCK_PLAN_RESTARTS:
                    logger.warning(
                        "presence_confirmation_lock_plan_unstable agent_id=%s campaign_id=%s",
                        agent_user_id,
                        campaign_id,
                    )
                    raise presence_error(PresenceErrorCode.CONFIRMATION_BUSY) from None
                lock_plan_restarts += 1
                logger.warning(
                    "presence_confirmation_lock_plan_restart agent_id=%s campaign_id=%s restart=%s",
                    agent_user_id,
                    campaign_id,
                    lock_plan_restarts,
                )
            except IntegrityError as exc:
                await self._session.rollback()
                constraint = violated_constraint(exc)
                if constraint == OPERATION_KEY_CONSTRAINT and not replay_committed:
                    # A concurrent request with the same key committed first.
                    replay_committed = True
                    continue
                if (
                    constraint == PRESENCE_UNIQUE_CONSTRAINT
                    and presence_race_retries < _MAX_PRESENCE_RACE_RETRIES
                ):
                    presence_race_retries += 1
                    logger.warning(
                        "presence_confirmation_presence_race agent_id=%s campaign_id=%s",
                        agent_user_id,
                        campaign_id,
                    )
                    continue
                raise
            except BaseException:
                # Re-raised unchanged: nothing partial survives an error. After a commit
                # (stored rejection) the rollback is a no-op.
                await self._session.rollback()
                raise

    async def _confirm_once(
        self,
        campaign_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        digest: CredentialDigest,
        fingerprint: str,
    ) -> tuple[int, ConfirmationResponse]:
        repo = self._repo
        # 1. The agent account FIRST (A1, option C): its authentication may be stale now.
        await self._lock_agent_account(campaign_id, agent_user_id)

        # 2. Discovery without lock. A positive answer only decides which rows to lock;
        # every decision below is taken again under the locks.
        seen_assignment = await repo.assignment_state(campaign_id, agent_user_id, lock=False)
        agent_plan = frozenset({agent_user_id})
        if seen_assignment is None or not seen_assignment.active:
            # 403 before any credential lookup (E7), confirmed under the lock plan; this
            # is the first check of EVERY attempt, restarts included. If it is active by
            # now, its lock is held before the participant's: restart.
            plan = await self._lock_accounts_first(
                agent_plan,
                seen_assignment.changed_by_user_id if seen_assignment is not None else None,
            )
            await self._lock_assignment(campaign_id, agent_user_id, plan)
            raise _LockPlanChanged

        existing = await repo.get_operation(agent_user_id, client_operation_id)
        if existing is not None:
            plan = await self._lock_accounts_first(agent_plan, seen_assignment.changed_by_user_id)
            await self._lock_assignment(campaign_id, agent_user_id, plan)
            return await self._replay(existing, fingerprint)

        async def reject(code: PresenceErrorCode, participant: uuid.UUID | None) -> AppError:
            return await self._store_rejection(
                campaign_id=campaign_id,
                agent_user_id=agent_user_id,
                client_operation_id=client_operation_id,
                fingerprint=fingerprint,
                digest=digest,
                rejection=_Rejection(code, participant),
            )

        seen_window = await repo.campaign_window(campaign_id, lock=False)
        if seen_window is None:  # pragma: no cover - the assignment FK keeps the campaign
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        seen_campaign_accounts = await self._campaign_accounts(seen_window)
        if _campaign_refusal(seen_window, await repo.clock_now()) is not None:
            # Refusal before any lookup (E2), decided under the assignment and campaign
            # locks, after the accounts they reference (lock plan).
            plan = await self._lock_accounts_first(
                agent_plan, seen_assignment.changed_by_user_id, *seen_campaign_accounts
            )
            code = await self._campaign_refusal_under_lock(campaign_id, agent_user_id, plan)
            if code is not None:
                raise await reject(code, None)
            raise _LockPlanChanged  # reopened meanwhile: restart with the full plan

        ref = await repo.find_session(digest)
        if ref is None:
            plan = await self._lock_accounts_first(
                agent_plan, seen_assignment.changed_by_user_id, *seen_campaign_accounts
            )
            code = await self._campaign_refusal_under_lock(campaign_id, agent_user_id, plan)
            raise await reject(code or PresenceErrorCode.CREDENTIAL_INVALID, None)

        seen_registration = await repo.registration_state(campaign_id, ref.user_id, lock=False)

        # 3. Every lock, accounts first (parent -> child, as a users deletion cascade).
        # Each row is checked against the plan as soon as it is locked. The assignment
        # is re-checked under its lock: one revoked since the discovery gives the same
        # fixed 403, nothing written and nothing of the session in it (E7 nuance,
        # accepted by the CTO for a concurrent revocation).
        account = await repo.participant_account(ref.user_id, lock=True)
        plan = await self._lock_accounts_first(
            frozenset({agent_user_id, ref.user_id}),
            *seen_campaign_accounts,
            seen_assignment.changed_by_user_id,
            seen_registration.changed_by_user_id if seen_registration is not None else None,
        )
        await self._lock_assignment(campaign_id, agent_user_id, plan)
        window = await repo.campaign_window(campaign_id, lock=True)
        if window is None:  # pragma: no cover - the assignment FK keeps the campaign
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        _check_lock_plan(plan, *await self._campaign_accounts(window))
        passport = await repo.passport_state(ref.passport_id, lock=True)
        if passport is not None:
            _check_lock_plan(plan, passport.user_id)
        state = await repo.session_state(ref.id, lock=True)
        if state is not None:
            _check_lock_plan(plan, state.user_id)
        registration = await repo.registration_state(campaign_id, ref.user_id, lock=True)
        if registration is not None:
            _check_lock_plan(plan, registration.changed_by_user_id)
        # 4. T1, read after the LAST lock: any wait above is behind this instant (P1).
        now = await repo.clock_now()

        code = _campaign_refusal(window, now)
        if code is not None:
            # Closed or out of window while this request waited for a lock.
            raise await reject(code, state.user_id if state is not None else None)
        if passport is None or state is None:
            # Purged by an issuance (01B) while this request waited for the Passport.
            raise await reject(PresenceErrorCode.CREDENTIAL_INVALID, None)
        participant = state.user_id
        if participant == agent_user_id:
            raise await reject(PresenceErrorCode.SELF_VALIDATION_FORBIDDEN, participant)
        if is_expired(state.expires_at, now):
            raise await reject(PresenceErrorCode.CREDENTIAL_EXPIRED, participant)
        if account is None or not account.is_available or passport.status != PassportStatus.ACTIVE:
            raise await reject(PresenceErrorCode.PASSPORT_NOT_ACTIVE, participant)

        if registration is None:
            raise await reject(PresenceErrorCode.NOT_REGISTERED, participant)
        if registration.status != PresenceRegistrationStatus.CONFIRMED:
            raise await reject(PresenceErrorCode.REGISTRATION_CANCELLED, participant)

        recorded = await repo.recorded_presence(campaign_id, participant)
        if recorded is not None:
            operation = await repo.insert_operation(
                campaign_id=campaign_id,
                agent_user_id=agent_user_id,
                client_operation_id=client_operation_id,
                request_fingerprint=fingerprint,
                participant_user_id=participant,
                presence_id=recorded.id,
                source=digest.source,
                result=PresenceOperationResult.ALREADY_PROCESSED.value,
                reason_code=None,
            )
            await self._session.commit()
            self._log_confirmation(operation.id, agent_user_id, campaign_id, "already_processed")
            return 200, ConfirmationResponse(
                operation_id=operation.id,
                result="already_processed",
                presence_id=recorded.id,
                validated_at=recorded.validated_at,
                replayed=False,
            )
        if state.consumed:
            raise await reject(PresenceErrorCode.CREDENTIAL_USED, participant)

        consumed_at = await repo.consume_session(state.id, campaign_id)
        if consumed_at is None:
            # Window closed or session expired between the clock read and this atomic
            # statement (the session row is locked: nothing else can stop it).
            late = await repo.clock_now()
            if not is_within_window(window.presence_opens_at, window.presence_closes_at, late):
                raise await reject(PresenceErrorCode.OUTSIDE_WINDOW, participant)
            raise await reject(PresenceErrorCode.CREDENTIAL_EXPIRED, participant)
        presence = await repo.insert_presence(
            campaign_id=campaign_id,
            participant_user_id=participant,
            registration_id=registration.id,
            agent_user_id=agent_user_id,
            source=digest.source,
            validated_at=consumed_at,
        )
        operation = await repo.insert_operation(
            campaign_id=campaign_id,
            agent_user_id=agent_user_id,
            client_operation_id=client_operation_id,
            request_fingerprint=fingerprint,
            participant_user_id=participant,
            presence_id=presence.id,
            source=digest.source,
            result=PresenceOperationResult.POSTED.value,
            reason_code=None,
        )
        await self._session.commit()
        self._log_confirmation(operation.id, agent_user_id, campaign_id, "posted")
        return 201, ConfirmationResponse(
            operation_id=operation.id,
            result="posted",
            presence_id=presence.id,
            validated_at=presence.validated_at,
            replayed=False,
        )

    async def _store_rejection(
        self,
        *,
        campaign_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        fingerprint: str,
        digest: CredentialDigest,
        rejection: _Rejection,
    ) -> AppError:
        """Persist a business refusal (E3), commit, and return the error to raise."""
        if rejection.code not in PRESENCE_PERSISTED_REJECTIONS:  # pragma: no cover
            raise RuntimeError("only business refusals are stored")
        operation = await self._repo.insert_operation(
            campaign_id=campaign_id,
            agent_user_id=agent_user_id,
            client_operation_id=client_operation_id,
            request_fingerprint=fingerprint,
            participant_user_id=rejection.participant_user_id,
            presence_id=None,
            source=digest.source,
            result=PresenceOperationResult.REJECTED.value,
            reason_code=rejection.code.value,
        )
        await self._session.commit()
        self._log_confirmation(
            operation.id, agent_user_id, campaign_id, "rejected", reason=rejection.code.value
        )
        return presence_error(
            rejection.code, metadata={"operation_id": str(operation.id), "replayed": False}
        )

    async def _replay(
        self, operation: PresenceOperation, fingerprint: str
    ) -> tuple[int, ConfirmationResponse]:
        """Same key: same answer if the same request, ``409`` otherwise. Never writes."""
        # Read everything first: the rollback expires the ORM object, and an async lazy
        # load of an expired attribute would fail.
        operation_id = operation.id
        agent_user_id = operation.agent_user_id
        campaign_id = operation.campaign_id
        stored_fingerprint = operation.request_fingerprint
        result = operation.result
        reason_code = operation.reason_code
        presence_id = operation.presence_id
        recorded_at = operation.created_at

        if not hmac.compare_digest(stored_fingerprint, fingerprint):
            await self._session.rollback()
            logger.info(
                "presence_idempotency_key_reused agent_id=%s campaign_id=%s",
                agent_user_id,
                campaign_id,
            )
            raise presence_error(PresenceErrorCode.IDEMPOTENCY_KEY_REUSED)

        presence = await self._repo.presence_by_id(presence_id) if presence_id is not None else None
        await self._session.rollback()
        self._log_confirmation(
            operation_id,
            agent_user_id,
            campaign_id,
            result,
            reason=reason_code,
            replayed=True,
        )
        if result == PresenceOperationResult.REJECTED:
            raise presence_error(
                reason_code or PresenceErrorCode.CREDENTIAL_INVALID,
                metadata={"operation_id": str(operation_id), "replayed": True},
            )
        return (201 if result == PresenceOperationResult.POSTED else 200), ConfirmationResponse(
            operation_id=operation_id,
            result="posted" if result == PresenceOperationResult.POSTED else "already_processed",
            presence_id=presence.id if presence is not None else None,
            validated_at=presence.validated_at if presence is not None else recorded_at,
            replayed=True,
        )

    async def _replay_committed(
        self,
        campaign_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        fingerprint: str,
    ) -> tuple[int, ConfirmationResponse]:
        """Replay after a key violation, in a NEW transaction: the previous one released
        its locks, so the agent account and the assignment are checked again first, under
        the lock plan. Called by the ``confirm`` loop, which rolls back on any error and
        restarts on a changed plan."""
        await self._lock_agent_account(campaign_id, agent_user_id)
        seen = await self._repo.assignment_state(campaign_id, agent_user_id, lock=False)
        plan = await self._lock_accounts_first(
            frozenset({agent_user_id}), seen.changed_by_user_id if seen is not None else None
        )
        await self._lock_assignment(campaign_id, agent_user_id, plan)
        operation = await self._repo.get_operation(agent_user_id, client_operation_id)
        if operation is None:  # pragma: no cover - the violation proves it exists
            raise RuntimeError("presence operation vanished after a key violation")
        return await self._replay(operation, fingerprint)

    # ------------------------------------------------------- locked decisions

    async def _lock_agent_account(self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID) -> None:
        """First lock of a confirmation (A1, option C): refused like the authentication."""
        refusal = agent_account_refusal(await self._repo.lock_agent_account(agent_user_id))
        if refusal is not None:
            logger.info(
                "presence_confirmation_agent_unavailable agent_id=%s campaign_id=%s code=%s",
                agent_user_id,
                campaign_id,
                refusal.code,
            )
            raise refusal

    async def _lock_accounts_first(
        self, locked: frozenset[uuid.UUID], *references: uuid.UUID | None
    ) -> frozenset[uuid.UUID]:
        """Lock (``FOR SHARE``) the accounts referenced by the rows about to be locked,
        before those rows; returns the lock plan: every account this attempt holds."""
        referenced = _referenced_accounts(*references) - locked
        await self._repo.lock_accounts(referenced)
        return locked | referenced

    async def _lock_assignment(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, plan: frozenset[uuid.UUID]
    ) -> AssignmentState:
        """Assignment ``FOR SHARE``; revoked or missing -> ``403``, nothing written.

        The ``403`` comes before the plan check: it writes nothing and awaits no further
        lock, and a revoked assignment keeps its priority even on the last attempt (CTO
        decision on 466f9360). Otherwise its editor must be in the plan."""
        assignment = await self._repo.assignment_state(campaign_id, agent_user_id, lock=True)
        if assignment is None or not assignment.active:
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        _check_lock_plan(plan, assignment.changed_by_user_id)
        return assignment

    async def _campaign_refusal_under_lock(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, plan: frozenset[uuid.UUID]
    ) -> PresenceErrorCode | None:
        """Campaign refusal re-decided under the assignment and campaign locks, each one
        checked against the lock plan as soon as it is granted."""
        await self._lock_assignment(campaign_id, agent_user_id, plan)
        window = await self._repo.campaign_window(campaign_id, lock=True)
        if window is None:  # pragma: no cover - the assignment FK keeps the campaign
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        _check_lock_plan(plan, *await self._campaign_accounts(window))
        return _campaign_refusal(window, await self._repo.clock_now())

    async def _campaign_accounts(
        self, window: CampaignWindow
    ) -> tuple[uuid.UUID | None, uuid.UUID | None]:
        """Accounts whose hard deletion reaches the campaign row: its creator (SET NULL)
        and, indirectly, its event's creator (CASCADE on the event, then SET NULL on
        ``local_event_id``; review of 48aa1a27). Both are locked before the campaign."""
        return window.created_by_user_id, await self._repo.event_creator(window.local_event_id)

    # ---------------------------------------------------------- operation read

    async def operation_status(
        self, campaign_id: uuid.UUID, agent_user_id: uuid.UUID, client_operation_id: uuid.UUID
    ) -> OperationStatusResponse:
        """Only the author, with an active assignment (E12); another agent's key -> 404."""
        try:
            if not await self._repo.has_active_assignment(campaign_id, agent_user_id, lock=False):
                raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
            operation = await self._repo.get_operation(
                agent_user_id, client_operation_id, campaign_id=campaign_id
            )
            if operation is None:
                raise presence_error(PresenceErrorCode.OPERATION_NOT_FOUND)
            return OperationStatusResponse.model_validate(
                {
                    "operation_id": operation.id,
                    "result": operation.result,
                    "reason_code": operation.reason_code,
                    "presence_id": operation.presence_id,
                    "recorded_at": operation.created_at,
                }
            )
        finally:
            await self._session.rollback()

    # ------------------------------------------------------------------ helpers

    async def _check_campaign(self, campaign_id: uuid.UUID, *, lock: bool) -> None:
        window = await self._repo.campaign_window(campaign_id, lock=lock)
        now = await self._repo.clock_now()
        if window is None:  # pragma: no cover - the assignment FK keeps the campaign
            raise presence_error(PresenceErrorCode.AGENT_NOT_ASSIGNED)
        if window.status != PresenceCampaignStatus.OPEN:
            raise presence_error(PresenceErrorCode.CAMPAIGN_NOT_OPEN)
        if not is_within_window(window.presence_opens_at, window.presence_closes_at, now):
            raise presence_error(PresenceErrorCode.OUTSIDE_WINDOW)

    @staticmethod
    def _digest(credential: AgentCredential) -> CredentialDigest:
        """Malformed credential -> fixed ``422``, no operation (E3); clear value dropped."""
        digest = credential_digest(
            credential.type, credential.value, get_settings().presence_token_pepper
        )
        if digest is None:
            raise credential_invalid()
        return digest

    @staticmethod
    def _log_confirmation(
        operation_id: uuid.UUID,
        agent_user_id: uuid.UUID | None,
        campaign_id: uuid.UUID,
        result: str,
        *,
        reason: str | None = None,
        replayed: bool = False,
    ) -> None:
        logger.info(
            "presence_confirmation operation_id=%s agent_id=%s campaign_id=%s result=%s "
            "reason=%s replayed=%s",
            operation_id,
            agent_user_id,
            campaign_id,
            result,
            reason,
            replayed,
        )
