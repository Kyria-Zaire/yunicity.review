"""PASSPORT-PRESENCE-01 (01C) — agent validation, flag ON.

Covers ADR § 5, § 7 and § 8 and PRD § 6 with the CTO decisions E1-E12 and rule C5 of
01C: assignment before any lookup (no oracle), single lock order with the Passport
locked before any session, session states re-evaluated on ``clock_timestamp()``,
persisted and non-persisted refusals, idempotent replay, the local safe parser (no
echo), the minimised preview, rate limits, and no clear credential or reward effect.
"""

from __future__ import annotations

import ast
import asyncio
import hashlib
import json
import logging
import uuid
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from app.api.v1 import presence_agent
from app.core import rate_limit
from app.core.config import get_settings
from app.core.presence_constants import PRESENCE_AGENT_BODY_MAX_BYTES
from app.core.presence_credentials import (
    manual_code_hmac,
    normalize_manual_code,
    parse_qr_payload,
    qr_token_hmac,
)
from app.db.session import get_session_factory
from app.integrations.redis import get_redis_client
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
from app.repositories.presence_validation_repository import (
    PresenceValidationRepository,
    consume_session_statement,
)
from app.services.presence_validation_service import PresenceValidationService
from fastapi import Request
from httpx import AsyncClient, Response
from sqlalchemy import delete, func, select, text, update

from tests.conftest_passport import activate_passport, create_verified_org_with_offer
from tests.conftest_rbac import AuthenticatedUser, RbacUserFactory, auth_header

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]

SESSION_URL = "/api/v1/passport/me/presence-session"
BASE = "/api/v1/presence/campaigns"
#: Test-only value, not a secret.
_TEST_PEPPER = "test-only-presence-pepper-not-a-secret-0001"
#: Test-only value, not a secret (>= 32 characters, distinct from the others).
_TEST_RATE_LIMIT_PEPPER = "test-only-rate-limit-pepper-not-a-secret-01"
_MARKER = "SECRET-MARKER-01C-9e4b"
BACKEND_ROOT = Path(__file__).resolve().parents[1]
_EFFECT_TABLES = (
    "yuni_transactions",
    "passport_stamps",
    "citizen_local_stamps",
    "passport_offer_redemptions",
    "reputation_events",
    "user_passport_challenges",
    "passport_challenge_progress_events",
)
_INVALID_BODY = {
    "detail": "Identifiant de présence invalide.",
    "code": "PRESENCE_CREDENTIAL_INVALID",
    "errors": [],
}


@pytest.fixture
def auth_env(auth_env: None, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Flag on before the application is built (routes are mounted at startup)."""
    monkeypatch.setenv("PRESENCE_VALIDATION_ENABLED", "true")
    monkeypatch.setenv("PRESENCE_TOKEN_PEPPER", _TEST_PEPPER)
    monkeypatch.setenv("RATE_LIMIT_KEY_PEPPER", _TEST_RATE_LIMIT_PEPPER)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
async def _clear_redis_rate_limits(auth_client: AsyncClient) -> AsyncIterator[None]:
    _ = auth_client
    redis = get_redis_client()
    assert redis is not None, "presence requires Redis (D2 of 01B)"
    await redis.flushdb()
    yield
    await redis.flushdb()


# ------------------------------------------------------------------- helpers


def _factory() -> Any:
    factory = get_session_factory()
    assert factory is not None
    return factory


async def _db_clock() -> datetime:
    async with _factory()() as session:
        value: datetime = (await session.execute(text("SELECT clock_timestamp()"))).scalar_one()
        return value


async def _campaign(
    *, status: str = "open", opens_in: timedelta | None = None, lasts: timedelta | None = None
) -> uuid.UUID:
    now = await _db_clock()
    opens = now + (opens_in if opens_in is not None else timedelta(hours=-1))
    closes = opens + (lasts if lasts is not None else timedelta(hours=2))
    async with _factory()() as session:
        org, _offer = await create_verified_org_with_offer(
            session, slug_suffix=uuid.uuid4().hex[:8]
        )
        campaign = PresenceCampaign(
            organization_id=org.id,
            city="Reims",
            title="Atelier pilote",
            status=status,
            presence_opens_at=opens,
            presence_closes_at=closes,
        )
        session.add(campaign)
        await session.commit()
        return campaign.id


async def _register(campaign_id: uuid.UUID, user_id: uuid.UUID, status: str = "confirmed") -> None:
    async with _factory()() as session:
        session.add(PresenceRegistration(campaign_id=campaign_id, user_id=user_id, status=status))
        await session.commit()


async def _assign(campaign_id: uuid.UUID, agent_id: uuid.UUID, status: str = "active") -> None:
    async with _factory()() as session:
        session.add(
            PresenceAgentAssignment(campaign_id=campaign_id, agent_user_id=agent_id, status=status)
        )
        await session.commit()


async def _participant(
    client: AsyncClient, factory: RbacUserFactory, *, full_name: str = "Dominique Martin"
) -> tuple[AuthenticatedUser, uuid.UUID]:
    user = await factory()
    passport = await activate_passport(client, user.access_token)
    async with _factory()() as session:
        await session.execute(
            update(User).where(User.id == user.user_id).values(full_name=full_name)
        )
        await session.commit()
    return user, uuid.UUID(str(passport["id"]))


async def _issue(client: AsyncClient, user: AuthenticatedUser) -> dict[str, Any]:
    response = await client.post(SESSION_URL, headers=auth_header(user.access_token))
    assert response.status_code == 201, response.text
    body: dict[str, Any] = response.json()
    return body


def _qr(issued: dict[str, Any]) -> dict[str, str]:
    return {"type": "qr", "value": issued["qr_payload"]}


def _manual(issued: dict[str, Any]) -> dict[str, str]:
    return {"type": "manual", "value": issued["manual_code"]}


async def _confirm(
    client: AsyncClient,
    agent: AuthenticatedUser,
    campaign_id: uuid.UUID,
    credential: dict[str, str],
    key: uuid.UUID | None = None,
) -> Response:
    return await client.post(
        f"{BASE}/{campaign_id}/confirmations",
        json={"client_operation_id": str(key or uuid.uuid4()), "credential": credential},
        headers=auth_header(agent.access_token),
    )


async def _resolve(
    client: AsyncClient,
    agent: AuthenticatedUser,
    campaign_id: uuid.UUID,
    credential: dict[str, str],
) -> Response:
    return await client.post(
        f"{BASE}/{campaign_id}/resolve",
        json={"credential": credential},
        headers=auth_header(agent.access_token),
    )


async def _operations(campaign_id: uuid.UUID) -> list[PresenceOperation]:
    async with _factory()() as session:
        result = await session.execute(
            select(PresenceOperation)
            .where(PresenceOperation.campaign_id == campaign_id)
            .order_by(PresenceOperation.created_at)
        )
        return list(result.scalars().all())


async def _presences(campaign_id: uuid.UUID) -> list[PresenceRecord]:
    async with _factory()() as session:
        result = await session.execute(
            select(PresenceRecord).where(PresenceRecord.campaign_id == campaign_id)
        )
        return list(result.scalars().all())


async def _session_rows(passport_id: uuid.UUID) -> list[PresenceSession]:
    async with _factory()() as session:
        result = await session.execute(
            select(PresenceSession)
            .where(PresenceSession.passport_id == passport_id)
            .order_by(PresenceSession.created_at)
        )
        return list(result.scalars().all())


async def _all_operation_count() -> int:
    async with _factory()() as session:
        return int(
            (
                await session.execute(select(func.count()).select_from(PresenceOperation))
            ).scalar_one()
        )


async def _effect_counts() -> dict[str, int]:
    async with _factory()() as session:
        return {
            table: int((await session.execute(text(f"SELECT count(*) FROM {table}"))).scalar_one())
            for table in _EFFECT_TABLES
        }


async def _shift_expiry(passport_id: uuid.UUID, seconds: float) -> None:
    async with _factory()() as session:
        await session.execute(
            text(
                "UPDATE presence_sessions SET expires_at = clock_timestamp() "
                "+ make_interval(secs => :s) WHERE passport_id = :id"
            ),
            {"s": seconds, "id": passport_id},
        )
        await session.commit()


async def _wait_for_lock_waiters(expected: int, timeout: float = 15.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        async with _factory()() as session:
            waiting = (
                await session.execute(
                    text(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                    )
                )
            ).scalar_one()
        if int(waiting) >= expected:
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"expected {expected} lock waiter(s)")


def _secrets_of(issued: dict[str, Any]) -> list[str]:
    token = parse_qr_payload(issued["qr_payload"])
    code = normalize_manual_code(issued["manual_code"])
    assert token is not None and code is not None
    return [
        issued["qr_payload"],
        token,
        issued["manual_code"],
        code,
        qr_token_hmac(token, _TEST_PEPPER),
        manual_code_hmac(code, _TEST_PEPPER),
    ]


@dataclass
class Scenario:
    campaign_id: uuid.UUID
    agent: AuthenticatedUser
    participant: AuthenticatedUser
    passport_id: uuid.UUID
    issued: dict[str, Any]


async def _scenario(
    client: AsyncClient, factory: RbacUserFactory, *, registered: bool = True
) -> Scenario:
    campaign_id = await _campaign()
    agent = await factory()
    await _assign(campaign_id, agent.user_id)
    participant, passport_id = await _participant(client, factory)
    if registered:
        await _register(campaign_id, participant.user_id)
    issued = await _issue(client, participant)
    return Scenario(campaign_id, agent, participant, passport_id, issued)


def _assert_rejected(response: Response, code: str, status: int) -> dict[str, Any]:
    assert response.status_code == status, response.text
    body: dict[str, Any] = response.json()
    assert body["code"] == code
    assert set(body) == {"detail", "code", "errors", "operation_id", "replayed"}
    assert body["replayed"] is False
    return body


# --------------------------------------------------------------- authorization


async def test_anonymous_is_refused_on_every_agent_route_without_write(
    auth_client: AsyncClient,
) -> None:
    campaign_id = uuid.uuid4()
    calls = [
        ("GET", f"{BASE}/assigned", None),
        ("POST", f"{BASE}/{campaign_id}/resolve", {"credential": {"type": "qr", "value": "x"}}),
        (
            "POST",
            f"{BASE}/{campaign_id}/confirmations",
            {"client_operation_id": str(uuid.uuid4()), "credential": {"type": "qr", "value": "x"}},
        ),
        ("GET", f"{BASE}/{campaign_id}/operations/{uuid.uuid4()}", None),
    ]
    for method, url, body in calls:
        response = await auth_client.request(method, url, json=body)
        assert response.status_code == 401, (url, response.text)
    assert await _all_operation_count() == 0


@pytest.mark.parametrize("case", ["unassigned", "revoked", "unknown_campaign"])
async def test_unassigned_agent_gets_the_same_403_without_any_lookup(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    scenario = await _scenario(auth_client, rbac_user_factory)
    outsider = await rbac_user_factory()
    campaign_id = scenario.campaign_id
    if case == "revoked":
        await _assign(campaign_id, outsider.user_id, status="revoked")
    elif case == "unknown_campaign":
        campaign_id = uuid.uuid4()

    async def _no_lookup(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("credential looked up before the assignment check")

    monkeypatch.setattr(PresenceValidationRepository, "find_session", _no_lookup)
    bodies: set[str] = set()
    for credential in (_qr(scenario.issued), {"type": "qr", "value": "garbage"}):
        for response in (
            await _resolve(auth_client, outsider, campaign_id, credential),
            await _confirm(auth_client, outsider, campaign_id, credential),
        ):
            assert response.status_code == 403
            assert response.json()["code"] == "PRESENCE_AGENT_NOT_ASSIGNED"
            bodies.add(response.text)
    malformed = await auth_client.post(
        f"{BASE}/{campaign_id}/confirmations",
        content=b"{not json",
        headers={**auth_header(outsider.access_token), "content-type": "application/json"},
    )
    assert malformed.status_code == 403
    bodies.add(malformed.text)
    operations = await auth_client.get(
        f"{BASE}/{campaign_id}/operations/{uuid.uuid4()}",
        headers=auth_header(outsider.access_token),
    )
    assert operations.status_code == 403
    bodies.add(operations.text)
    assert len(bodies) == 1  # identical answer whatever the credential or the campaign
    assert await _all_operation_count() == 0
    assert (await _session_rows(scenario.passport_id))[0].consumed_at is None


async def test_assigned_lists_active_assignments_without_archived_campaigns(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    agent = await rbac_user_factory()
    other = await rbac_user_factory()
    ids = {status: await _campaign(status=status) for status in ("draft", "open", "closed")}
    archived = await _campaign(status="archived")
    revoked = await _campaign()
    for campaign_id in (*ids.values(), archived):
        await _assign(campaign_id, agent.user_id)
    await _assign(revoked, agent.user_id, status="revoked")
    await _assign(await _campaign(), other.user_id)

    response = await auth_client.get(f"{BASE}/assigned", headers=auth_header(agent.access_token))

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert {item["id"] for item in body} == {str(i) for i in ids.values()}
    assert all(
        set(item)
        == {"id", "title", "city", "status", "presence_opens_at", "presence_closes_at", "is_test"}
        for item in body
    )


# ----------------------------------------------------------------- confirmation


async def test_first_confirmation_posts_once_and_consumes_the_session(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    effects = await _effect_counts()
    key = uuid.uuid4()

    response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)

    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    body = response.json()
    assert set(body) == {"operation_id", "result", "presence_id", "validated_at", "replayed"}
    assert body["result"] == "posted" and body["replayed"] is False
    (presence,) = await _presences(s.campaign_id)
    assert str(presence.id) == body["presence_id"]
    assert presence.participant_user_id == s.participant.user_id
    assert presence.agent_user_id == s.agent.user_id
    assert presence.source == "scan"
    (operation,) = await _operations(s.campaign_id)
    assert str(operation.id) == body["operation_id"]
    assert (operation.result, operation.reason_code) == ("posted", None)
    assert operation.client_operation_id == key
    assert operation.presence_id == presence.id
    assert operation.participant_user_id == s.participant.user_id
    (row,) = await _session_rows(s.passport_id)
    assert row.consumed_at is not None
    # E5: the stored fingerprint is a peppered HMAC, not a digest linkable to the session.
    token = parse_qr_payload(s.issued["qr_payload"])
    assert token is not None
    session_digest = qr_token_hmac(token, _TEST_PEPPER)
    canonical = json.dumps(
        {
            "action": "confirm",
            "campaign_id": str(s.campaign_id),
            "credential_hmac": session_digest,
            "source": "scan",
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    assert operation.request_fingerprint != hashlib.sha256(canonical.encode()).hexdigest()
    assert operation.request_fingerprint != row.qr_token_hmac
    assert await _effect_counts() == effects


async def test_manual_code_confirms_with_the_manual_source(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    typed = s.issued["manual_code"].lower().replace("-", " ")
    response = await _confirm(
        auth_client, s.agent, s.campaign_id, {"type": "manual", "value": typed}
    )
    assert response.status_code == 201, response.text
    (presence,) = await _presences(s.campaign_id)
    assert presence.source == "manual"
    (operation,) = await _operations(s.campaign_id)
    assert operation.source == "manual"


async def test_second_valid_confirmation_is_already_processed_without_consuming(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    second_agent = await rbac_user_factory()
    await _assign(s.campaign_id, second_agent.user_id)
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert first.status_code == 201
    other_session = await _issue(auth_client, s.participant)

    second = await _confirm(auth_client, second_agent, s.campaign_id, _qr(other_session))

    assert second.status_code == 200, second.text
    body = second.json()
    assert body["result"] == "already_processed" and body["replayed"] is False
    assert body["presence_id"] == first.json()["presence_id"]
    assert len(await _presences(s.campaign_id)) == 1
    rows = await _session_rows(s.passport_id)
    assert [r.consumed_at is not None for r in rows] == [True, False]
    results = [(o.result, o.agent_user_id) for o in await _operations(s.campaign_id)]
    assert results == [("posted", s.agent.user_id), ("already_processed", second_agent.user_id)]


async def test_consumed_session_is_already_processed_here_and_used_elsewhere(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    assert (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 201
    again = await _confirm(auth_client, s.agent, s.campaign_id, _manual(s.issued))
    assert again.status_code == 200 and again.json()["result"] == "already_processed"

    other_campaign = await _campaign()
    await _assign(other_campaign, s.agent.user_id)
    await _register(other_campaign, s.participant.user_id)
    used = await _confirm(auth_client, s.agent, other_campaign, _qr(s.issued))
    _assert_rejected(used, "PRESENCE_CREDENTIAL_USED", 409)
    assert await _presences(other_campaign) == []
    (operation,) = await _operations(other_campaign)
    assert (operation.result, operation.reason_code) == ("rejected", "PRESENCE_CREDENTIAL_USED")
    assert operation.participant_user_id == s.participant.user_id


# ------------------------------------------------------------------ refusals


@pytest.mark.parametrize(
    ("status", "opens_in", "lasts", "code"),
    [
        ("draft", None, None, "PRESENCE_CAMPAIGN_NOT_OPEN"),
        ("closed", None, None, "PRESENCE_CAMPAIGN_NOT_OPEN"),
        ("archived", None, None, "PRESENCE_CAMPAIGN_NOT_OPEN"),
        ("open", timedelta(hours=1), None, "PRESENCE_OUTSIDE_WINDOW"),
        ("open", timedelta(hours=-2), timedelta(hours=1), "PRESENCE_OUTSIDE_WINDOW"),
    ],
)
async def test_campaign_state_and_window_refusals_are_stored_without_lookup(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    status: str,
    opens_in: timedelta | None,
    lasts: timedelta | None,
    code: str,
) -> None:
    campaign_id = await _campaign(status=status, opens_in=opens_in, lasts=lasts)
    agent = await rbac_user_factory()
    await _assign(campaign_id, agent.user_id)
    participant, passport_id = await _participant(auth_client, rbac_user_factory)
    await _register(campaign_id, participant.user_id)
    issued = await _issue(auth_client, participant)

    response = await _confirm(auth_client, agent, campaign_id, _qr(issued))

    body = _assert_rejected(response, code, 409)
    (operation,) = await _operations(campaign_id)
    assert str(operation.id) == body["operation_id"]
    assert (operation.result, operation.reason_code) == ("rejected", code)
    assert operation.participant_user_id is None  # credential never looked up
    assert await _presences(campaign_id) == []
    assert (await _session_rows(passport_id))[0].consumed_at is None
    resolved = await _resolve(auth_client, agent, campaign_id, _qr(issued))
    assert (resolved.status_code, resolved.json()["code"]) == (409, code)


async def test_unknown_credential_is_stored_as_invalid(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    unknown = {"type": "manual", "value": "ZZZZ-ZZZZ"}
    body = _assert_rejected(
        await _confirm(auth_client, s.agent, s.campaign_id, unknown),
        "PRESENCE_CREDENTIAL_INVALID",
        422,
    )
    (operation,) = await _operations(s.campaign_id)
    assert str(operation.id) == body["operation_id"]
    assert operation.participant_user_id is None
    resolved = await _resolve(auth_client, s.agent, s.campaign_id, unknown)
    assert resolved.status_code == 422


async def test_expired_session_is_expired_and_purged_one_is_invalid(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    await _shift_expiry(s.passport_id, -1)
    assert (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 410
    _assert_rejected(
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)),
        "PRESENCE_CREDENTIAL_EXPIRED",
        410,
    )
    # The next issuance purges the expired session (01B): the old QR is now unknown.
    await _issue(auth_client, s.participant)
    _assert_rejected(
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)),
        "PRESENCE_CREDENTIAL_INVALID",
        422,
    )
    reasons = [o.reason_code for o in await _operations(s.campaign_id)]
    assert reasons == ["PRESENCE_CREDENTIAL_EXPIRED", "PRESENCE_CREDENTIAL_INVALID"]
    assert await _presences(s.campaign_id) == []


@pytest.mark.parametrize("kind", ["qr", "manual"])
async def test_self_validation_is_refused_for_scan_and_code(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, kind: str
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    await _assign(s.campaign_id, s.participant.user_id)
    credential = _qr(s.issued) if kind == "qr" else _manual(s.issued)
    _assert_rejected(
        await _confirm(auth_client, s.participant, s.campaign_id, credential),
        "PRESENCE_SELF_VALIDATION_FORBIDDEN",
        403,
    )
    resolved = await _resolve(auth_client, s.participant, s.campaign_id, credential)
    assert resolved.status_code == 403
    (operation,) = await _operations(s.campaign_id)
    assert operation.participant_user_id == s.participant.user_id
    assert await _presences(s.campaign_id) == []


@pytest.mark.parametrize("case", ["passport_suspended", "account_inactive", "deletion_requested"])
async def test_unavailable_participant_is_passport_not_active(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, case: str
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as session:
        if case == "passport_suspended":
            await session.execute(
                update(Passport).where(Passport.id == s.passport_id).values(status="suspended")
            )
        elif case == "account_inactive":
            await session.execute(
                update(User).where(User.id == s.participant.user_id).values(is_active=False)
            )
        else:
            await session.execute(
                update(User)
                .where(User.id == s.participant.user_id)
                .values(deletion_requested_at=func.now())
            )
        await session.commit()

    assert (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 403
    _assert_rejected(
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)),
        "PASSPORT_NOT_ACTIVE",
        403,
    )
    assert await _presences(s.campaign_id) == []


@pytest.mark.parametrize("registration", [None, "cancelled"])
async def test_missing_or_cancelled_registration_is_refused(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, registration: str | None
) -> None:
    s = await _scenario(auth_client, rbac_user_factory, registered=False)
    if registration is not None:
        await _register(s.campaign_id, s.participant.user_id, status=registration)
    code = "PRESENCE_NOT_REGISTERED" if registration is None else "PRESENCE_REGISTRATION_CANCELLED"
    _assert_rejected(await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)), code, 409)
    (operation,) = await _operations(s.campaign_id)
    assert (operation.reason_code, operation.participant_user_id) == (code, s.participant.user_id)
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


# ----------------------------------------------------------------- idempotency


async def test_same_key_and_payload_replays_the_same_answer(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    key = uuid.uuid4()
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    replay = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    assert (first.status_code, replay.status_code) == (201, 201)
    assert replay.json() == {**first.json(), "replayed": True}
    assert len(await _operations(s.campaign_id)) == 1


async def test_same_key_with_another_payload_is_refused_without_a_row(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    key = uuid.uuid4()
    assert (
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    ).status_code == 201
    reused = await _confirm(auth_client, s.agent, s.campaign_id, _manual(s.issued), key)
    assert reused.status_code == 409
    assert reused.json()["code"] == "IDEMPOTENCY_KEY_REUSED"
    assert "operation_id" not in reused.json()
    assert len(await _operations(s.campaign_id)) == 1


async def test_a_rejection_is_replayed_and_a_new_scan_needs_a_new_key(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory, registered=False)
    key = uuid.uuid4()
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    first_body = _assert_rejected(first, "PRESENCE_NOT_REGISTERED", 409)
    await _register(s.campaign_id, s.participant.user_id)

    replay = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    assert replay.status_code == 409
    assert replay.json() == {**first_body, "replayed": True}
    fresh = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert fresh.status_code == 201
    assert [o.result for o in await _operations(s.campaign_id)] == ["rejected", "posted"]


async def test_keys_are_scoped_per_agent(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    second_agent = await rbac_user_factory()
    await _assign(s.campaign_id, second_agent.user_id)
    key = uuid.uuid4()
    assert (
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    ).status_code == 201
    other = await _confirm(auth_client, second_agent, s.campaign_id, _manual(s.issued), key)
    assert other.status_code == 200 and other.json()["replayed"] is False
    assert len(await _operations(s.campaign_id)) == 2


async def test_concurrent_requests_with_one_key_write_one_operation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    key = uuid.uuid4()
    responses = await asyncio.gather(
        *(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key) for _ in range(4))
    )
    assert {r.status_code for r in responses} == {201}
    assert sorted(r.json()["replayed"] for r in responses) == [False, True, True, True]
    assert len({r.json()["operation_id"] for r in responses}) == 1
    assert len(await _operations(s.campaign_id)) == 1
    assert len(await _presences(s.campaign_id)) == 1


# ----------------------------------------------------------- operation status


async def test_operation_status_is_restricted_to_its_active_author(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    second_agent = await rbac_user_factory()
    await _assign(s.campaign_id, second_agent.user_id)
    key = uuid.uuid4()
    posted = (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)).json()
    url = f"{BASE}/{s.campaign_id}/operations/{key}"

    mine = await auth_client.get(url, headers=auth_header(s.agent.access_token))
    assert mine.status_code == 200
    assert mine.json() == {
        "operation_id": posted["operation_id"],
        "result": "posted",
        "reason_code": None,
        "presence_id": posted["presence_id"],
        "recorded_at": mine.json()["recorded_at"],
    }
    unknown = await auth_client.get(
        f"{BASE}/{s.campaign_id}/operations/{uuid.uuid4()}",
        headers=auth_header(s.agent.access_token),
    )
    assert (unknown.status_code, unknown.json()["code"]) == (404, "PRESENCE_OPERATION_NOT_FOUND")
    other = await auth_client.get(url, headers=auth_header(second_agent.access_token))
    assert other.status_code == 404
    elsewhere = await _campaign()
    await _assign(elsewhere, s.agent.user_id)
    wrong_campaign = await auth_client.get(
        f"{BASE}/{elsewhere}/operations/{key}", headers=auth_header(s.agent.access_token)
    )
    assert wrong_campaign.status_code == 404

    async with _factory()() as session:
        await session.execute(
            update(PresenceAgentAssignment)
            .where(PresenceAgentAssignment.agent_user_id == s.agent.user_id)
            .values(status="revoked")
        )
        await session.commit()
    revoked = await auth_client.get(url, headers=auth_header(s.agent.access_token))
    assert (revoked.status_code, revoked.json()["code"]) == (403, "PRESENCE_AGENT_NOT_ASSIGNED")


# ---------------------------------------------------------------------- resolve


async def test_resolve_returns_a_minimised_preview_and_writes_nothing(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as session:
        number = (
            await session.execute(
                select(Passport.passport_number).where(Passport.id == s.passport_id)
            )
        ).scalar_one()
        # As registration leaves it (profile_repository: display_name = full_name), with
        # case and whitespace variations: the profile name is ignored (E6 final ruling).
        await session.execute(
            update(UserProfile)
            .where(UserProfile.user_id == s.participant.user_id)
            .values(display_name="  dominique   MARTIN ")
        )
        await session.commit()

    response = await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "participant": {
            "display_name": "Dominique",
            "initial": "M",
            "passport_masked": f"•••• {number[-4:]}",
        },
        "registration_status": "confirmed",
        "presence_status": "none",
        "eligible": True,
        "reason_code": None,
    }
    assert "Martin" not in response.text and number not in response.text
    assert await _all_operation_count() == 0
    assert (await _session_rows(s.passport_id))[0].consumed_at is None

    async with _factory()() as session:
        await session.execute(
            update(UserProfile)
            .where(UserProfile.user_id == s.participant.user_id)
            .values(display_name="  Dom  ")
        )
        await session.commit()
    profiled = await _resolve(auth_client, s.agent, s.campaign_id, _manual(s.issued))
    assert profiled.json()["participant"] == {
        "display_name": "Dom",
        "initial": "M",
        "passport_masked": f"•••• {number[-4:]}",
    }

    # Single-word full name, profile left equal to it: neither name nor initial.
    async with _factory()() as session:
        await session.execute(
            update(User).where(User.id == s.participant.user_id).values(full_name="Dominique")
        )
        await session.execute(
            update(UserProfile)
            .where(UserProfile.user_id == s.participant.user_id)
            .values(display_name="Dominique")
        )
        await session.commit()
    single = await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert single.status_code == 200, single.text
    assert single.json()["participant"] == {
        "display_name": None,
        "initial": None,
        "passport_masked": f"•••• {number[-4:]}",
    }
    assert "Dominique" not in single.text


async def test_resolve_reports_registration_and_presence_states(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory, registered=False)
    none = (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).json()
    assert (none["registration_status"], none["eligible"], none["reason_code"]) == (
        "none",
        False,
        "PRESENCE_NOT_REGISTERED",
    )
    await _register(s.campaign_id, s.participant.user_id, status="cancelled")
    cancelled = (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).json()
    assert (cancelled["registration_status"], cancelled["reason_code"]) == (
        "cancelled",
        "PRESENCE_REGISTRATION_CANCELLED",
    )
    async with _factory()() as session:
        await session.execute(
            update(PresenceRegistration)
            .where(PresenceRegistration.campaign_id == s.campaign_id)
            .values(status="confirmed")
        )
        await session.commit()
    assert (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 201
    present = (await _resolve(auth_client, s.agent, s.campaign_id, _manual(s.issued))).json()
    assert (present["presence_status"], present["eligible"], present["reason_code"]) == (
        "already_present",
        False,
        None,
    )


# ------------------------------------------------------ local safe parser (C5)


_MALFORMED_BODIES: list[bytes] = [
    json.dumps(
        {
            "client_operation_id": str(uuid.uuid4()),
            "credential": {"type": "qr", "value": _MARKER * 10},
        }
    ).encode(),
    json.dumps(
        {
            "client_operation_id": str(uuid.uuid4()),
            "credential": {"type": "qr", "value": {"x": _MARKER}},
        }
    ).encode(),
    json.dumps(
        {"client_operation_id": str(uuid.uuid4()), "credential": {"type": "qr", "value": [_MARKER]}}
    ).encode(),
    json.dumps(
        {"client_operation_id": str(uuid.uuid4()), "credential": {"type": "qr", "value": 4242}}
    ).encode(),
    json.dumps({"client_operation_id": str(uuid.uuid4()), "credential": _MARKER}).encode(),
    json.dumps({"credential": {"type": "qr", "value": _MARKER}, "extra": _MARKER}).encode(),
    json.dumps([_MARKER]).encode(),
    json.dumps(
        {"client_operation_id": _MARKER, "credential": {"type": "qr", "value": "a"}}
    ).encode(),
    f'{{"credential": {{"type": "qr", "value": "{_MARKER}"'.encode(),
    f"{{'credential': '{_MARKER}'}}".encode(),
    (_MARKER * 200).encode(),
]


@pytest.mark.parametrize("raw", _MALFORMED_BODIES)
@pytest.mark.parametrize("route", ["resolve", "confirmations"])
async def test_malformed_bodies_give_a_fixed_422_without_echo(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    raw: bytes,
    route: str,
) -> None:
    for name, candidate in list(logging.root.manager.loggerDict.items()):
        if (name == "app" or name.startswith("app.")) and isinstance(candidate, logging.Logger):
            monkeypatch.setattr(candidate, "disabled", False)
    caplog.set_level(logging.DEBUG)
    campaign_id = await _campaign()
    agent = await rbac_user_factory()
    await _assign(campaign_id, agent.user_id)

    response = await auth_client.post(
        f"{BASE}/{campaign_id}/{route}",
        content=raw,
        headers={**auth_header(agent.access_token), "content-type": "application/json"},
    )

    assert response.status_code == 422
    assert response.json() == _INVALID_BODY
    assert _MARKER not in response.text
    assert _MARKER not in caplog.text
    assert await _all_operation_count() == 0


async def test_oversized_body_is_refused_before_reading(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    campaign_id = await _campaign()
    agent = await rbac_user_factory()
    await _assign(campaign_id, agent.user_id)
    raw = b'{"credential": {"type": "qr", "value": "a"}}' + b" " * PRESENCE_AGENT_BODY_MAX_BYTES
    response = await auth_client.post(
        f"{BASE}/{campaign_id}/resolve",
        content=raw,
        headers={**auth_header(agent.access_token), "content-type": "application/json"},
    )
    assert (response.status_code, response.json()) == (422, _INVALID_BODY)


def _raw_request(body: bytes, content_length: bytes | None) -> Request:
    headers = [(b"content-type", b"application/json")]
    if content_length is not None:
        headers.append((b"content-length", content_length))
    chunks = [body[i : i + 100] for i in range(0, len(body), 100)] or [b""]

    async def receive() -> dict[str, Any]:
        if not chunks:
            return {"type": "http.disconnect"}
        chunk = chunks.pop(0)
        return {"type": "http.request", "body": chunk, "more_body": bool(chunks)}

    scope = {"type": "http", "method": "POST", "path": "/", "headers": headers}
    return Request(scope, receive)


@pytest.mark.parametrize(
    "content_length",
    [b"\xb2", b"\xb9\xb2", b"-1", b"+10", b"1e3", b" 10", b"", b"1025"],
)
async def test_malformed_or_oversized_content_length_is_refused_without_error(
    content_length: bytes,
) -> None:
    body = b'{"credential": {"type": "qr", "value": "a"}}'
    assert await presence_agent._read_bounded_body(_raw_request(body, content_length)) is None


async def test_bounded_read_accepts_a_small_body_and_cuts_an_undeclared_large_one() -> None:
    body = b'{"credential": {"type": "qr", "value": "a"}}'
    declared = str(len(body)).encode()
    assert await presence_agent._read_bounded_body(_raw_request(body, declared)) == body
    assert await presence_agent._read_bounded_body(_raw_request(body, None)) == body
    large = b" " * (PRESENCE_AGENT_BODY_MAX_BYTES + 1)
    assert await presence_agent._read_bounded_body(_raw_request(large, None)) is None


async def test_openapi_documents_bodies_without_automatic_validation(
    auth_client: AsyncClient,
) -> None:
    paths = (await auth_client.get("/openapi.json")).json()["paths"]
    for suffix in ("resolve", "confirmations"):
        operation = paths[f"{BASE}/{{campaign_id}}/{suffix}"]["post"]
        schema = operation["requestBody"]["content"]["application/json"]["schema"]
        assert schema["additionalProperties"] is False
        assert "credential" in schema["properties"]
    for route in presence_agent.router.routes:
        # No Pydantic body: FastAPI never validates (nor echoes) an agent request body.
        assert getattr(route, "body_field", None) is None, getattr(route, "path", route)


# ------------------------------------------------------------ rate limiting (E11)


async def test_agent_limit_is_shared_by_resolve_confirm_and_operation_reads(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PRESENCE_AGENT_LIMIT_PER_HOUR", "2")
    get_settings.cache_clear()
    s = await _scenario(auth_client, rbac_user_factory)
    assert (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 200
    key = uuid.uuid4()
    assert (
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    ).status_code == 201
    limited = await auth_client.get(
        f"{BASE}/{s.campaign_id}/operations/{key}", headers=auth_header(s.agent.access_token)
    )
    assert (limited.status_code, limited.json()["code"]) == (429, "RATE_LIMITED")
    again = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert again.status_code == 429
    assert len(await _operations(s.campaign_id)) == 1


async def test_manual_credentials_have_their_own_limit(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PRESENCE_MANUAL_CREDENTIAL_LIMIT_PER_10_MIN", "1")
    get_settings.cache_clear()
    s = await _scenario(auth_client, rbac_user_factory)
    assert (
        await _resolve(auth_client, s.agent, s.campaign_id, _manual(s.issued))
    ).status_code == 200
    limited = await _confirm(auth_client, s.agent, s.campaign_id, _manual(s.issued))
    assert (limited.status_code, limited.json()["code"]) == (429, "RATE_LIMITED")
    assert await _all_operation_count() == 0
    assert (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))).status_code == 201


async def test_redis_failure_is_fail_closed_without_any_write(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)

    async def _broken(*_args: object, **_kwargs: object) -> int:
        raise ConnectionError("redis down")

    monkeypatch.setattr(rate_limit, "_incr_with_ttl", _broken)
    response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert (response.status_code, response.json()["code"]) == (
        503,
        "RATE_LIMIT_BACKEND_UNAVAILABLE",
    )
    assert await _all_operation_count() == 0
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


# ---------------------------------------------------------- atomicity and clock


async def test_failure_after_the_presence_insert_leaves_nothing(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)

    async def _failing(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("simulated database failure")

    monkeypatch.setattr(PresenceValidationRepository, "insert_operation", _failing)
    with pytest.raises(RuntimeError, match="simulated database failure"):
        await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert await _presences(s.campaign_id) == []
    assert await _all_operation_count() == 0
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


async def test_writes_use_the_wall_clock_after_lock_waits(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """With ``now()`` the rows would carry the transaction start, before the wait (D4).

    ``validated_at`` is the consumption instant (one clock value, checked against the
    window), so it equals ``consumed_at``.
    """
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as blocker:
        await blocker.execute(
            select(Passport.id).where(Passport.id == s.passport_id).with_for_update()
        )
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await asyncio.sleep(2)
        released_at: datetime = (
            await blocker.execute(text("SELECT clock_timestamp()"))
        ).scalar_one()
        await blocker.commit()
    response = await task
    assert response.status_code == 201, response.text
    (presence,) = await _presences(s.campaign_id)
    (operation,) = await _operations(s.campaign_id)
    (row,) = await _session_rows(s.passport_id)
    assert row.consumed_at is not None
    assert presence.validated_at == row.consumed_at
    for value in (presence.validated_at, operation.created_at):
        assert value >= released_at


async def test_session_expiring_during_the_passport_wait_is_expired(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """E2: states are re-evaluated on ``clock_timestamp()`` once the Passport is locked."""
    s = await _scenario(auth_client, rbac_user_factory)
    await _shift_expiry(s.passport_id, 1.5)
    async with _factory()() as blocker:
        await blocker.execute(
            select(Passport.id).where(Passport.id == s.passport_id).with_for_update()
        )
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await asyncio.sleep(2.5)
        await blocker.commit()
    _assert_rejected(await task, "PRESENCE_CREDENTIAL_EXPIRED", 410)
    assert await _presences(s.campaign_id) == []


async def test_window_closing_during_the_passport_wait_is_outside_the_window(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """The window is re-checked on the clock read after the last lock (E2, B8).

    With the transaction start (``now()``) the window would still look open and the
    presence would be posted after its closing time.
    """
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as session:
        await session.execute(
            text(
                "UPDATE presence_campaigns SET presence_closes_at = clock_timestamp() "
                "+ make_interval(secs => 1.5) WHERE id = :c"
            ),
            {"c": s.campaign_id},
        )
        await session.commit()
    async with _factory()() as blocker:
        await blocker.execute(
            select(Passport.id).where(Passport.id == s.passport_id).with_for_update()
        )
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await asyncio.sleep(2.5)
        await blocker.commit()
    _assert_rejected(await task, "PRESENCE_OUTSIDE_WINDOW", 409)
    assert await _presences(s.campaign_id) == []
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


# ------------------------------------------- clock after the LAST lock (review P1)


async def _close_window_in(campaign_id: uuid.UUID, seconds: float) -> None:
    async with _factory()() as session:
        await session.execute(
            text(
                "UPDATE presence_campaigns SET presence_closes_at = clock_timestamp() "
                "+ make_interval(secs => :s) WHERE id = :c"
            ),
            {"s": seconds, "c": campaign_id},
        )
        await session.commit()


async def _confirm_behind_a_registration_lock(
    client: AsyncClient,
    s: Scenario,
    issued: dict[str, Any],
    hold_seconds: float,
) -> Response:
    """Staff-like ``FOR UPDATE`` on the registration: the confirmation holds the user,
    Passport and session locks, then waits on the registration, its LAST lock."""
    async with _factory()() as staff:
        await staff.execute(
            select(PresenceRegistration.id)
            .where(
                PresenceRegistration.campaign_id == s.campaign_id,
                PresenceRegistration.user_id == s.participant.user_id,
            )
            .with_for_update()
        )
        task = asyncio.create_task(_confirm(client, s.agent, s.campaign_id, _qr(issued)))
        await _wait_for_lock_waiters(1)
        await asyncio.sleep(hold_seconds)
        await staff.commit()
    return await task


async def test_window_closing_during_the_registration_wait_is_outside_the_window(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    await _close_window_in(s.campaign_id, 1.5)
    response = await _confirm_behind_a_registration_lock(auth_client, s, s.issued, 2.5)
    _assert_rejected(response, "PRESENCE_OUTSIDE_WINDOW", 409)
    assert await _presences(s.campaign_id) == []
    assert (await _session_rows(s.passport_id))[0].consumed_at is None
    assert [o.reason_code for o in await _operations(s.campaign_id)] == ["PRESENCE_OUTSIDE_WINDOW"]


async def test_session_expiring_during_the_registration_wait_is_expired(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    await _shift_expiry(s.passport_id, 1.5)
    response = await _confirm_behind_a_registration_lock(auth_client, s, s.issued, 2.5)
    _assert_rejected(response, "PRESENCE_CREDENTIAL_EXPIRED", 410)
    assert await _presences(s.campaign_id) == []
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


async def test_window_closing_during_the_registration_wait_beats_already_processed(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """With a stale clock, an existing presence would answer ``already_processed``
    after the closing time instead of being judged outside the window."""
    s = await _scenario(auth_client, rbac_user_factory)
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert first.status_code == 201, first.text
    second_session = await _issue(auth_client, s.participant)
    await _close_window_in(s.campaign_id, 1.5)
    response = await _confirm_behind_a_registration_lock(auth_client, s, second_session, 2.5)
    _assert_rejected(response, "PRESENCE_OUTSIDE_WINDOW", 409)
    assert len(await _presences(s.campaign_id)) == 1
    assert sorted(o.result for o in await _operations(s.campaign_id)) == ["posted", "rejected"]


async def test_session_expiring_during_the_registration_wait_beats_already_processed(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert first.status_code == 201, first.text
    second_session = await _issue(auth_client, s.participant)
    async with _factory()() as session:
        await session.execute(
            text(
                "UPDATE presence_sessions SET expires_at = clock_timestamp() "
                "+ make_interval(secs => 1.5) WHERE passport_id = :p AND consumed_at IS NULL"
            ),
            {"p": s.passport_id},
        )
        await session.commit()
    response = await _confirm_behind_a_registration_lock(auth_client, s, second_session, 2.5)
    _assert_rejected(response, "PRESENCE_CREDENTIAL_EXPIRED", 410)
    assert sorted(o.result for o in await _operations(s.campaign_id)) == ["posted", "rejected"]


_CONSUME_GUARDS = {
    "window_closed": "UPDATE presence_campaigns SET presence_closes_at = clock_timestamp() "
    "- interval '1 second' WHERE id = :c",
    "window_not_open": "UPDATE presence_campaigns SET presence_opens_at = clock_timestamp() "
    "+ interval '1 hour', presence_closes_at = clock_timestamp() + interval '2 hours' "
    "WHERE id = :c",
    "campaign_closed": "UPDATE presence_campaigns SET status = 'closed' WHERE id = :c",
    "session_expired": "UPDATE presence_sessions SET expires_at = clock_timestamp() "
    "- interval '1 second' WHERE passport_id = :p",
}


@pytest.mark.parametrize("guard", sorted(_CONSUME_GUARDS))
async def test_consumption_itself_refuses_outside_the_window_or_after_expiry(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, guard: str
) -> None:
    """The atomic consumption is the last barrier, whatever the caller checked before."""
    s = await _scenario(auth_client, rbac_user_factory)
    (row,) = await _session_rows(s.passport_id)
    async with _factory()() as session:
        repo = PresenceValidationRepository(session)
        consumed_at = await repo.consume_session(row.id, s.campaign_id)
        assert consumed_at is not None  # control: open window, live session
        await session.rollback()
        statement = _CONSUME_GUARDS[guard]
        params = {"p": s.passport_id} if ":p" in statement else {"c": s.campaign_id}
        await session.execute(text(statement), params)
        await session.commit()
        assert await repo.consume_session(row.id, s.campaign_id) is None
        await session.rollback()
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


# ------------------------------------- account changes serialised (review P2)


_ACCOUNT_CHANGES = {
    "account_suspended": "UPDATE users SET is_active = false WHERE id = :u",
    "deletion_requested": "UPDATE users SET deletion_requested_at = clock_timestamp() "
    "WHERE id = :u",
}


@pytest.mark.parametrize("change", sorted(_ACCOUNT_CHANGES))
async def test_account_change_committed_first_is_seen_by_a_waiting_confirmation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Order 1: the change holds the ``users`` row; the confirmation waits, then sees it."""
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as admin:
        await admin.execute(text(_ACCOUNT_CHANGES[change]), {"u": s.participant.user_id})
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await admin.commit()
    _assert_rejected(await task, "PASSPORT_NOT_ACTIVE", 403)
    assert await _presences(s.campaign_id) == []
    assert (await _session_rows(s.passport_id))[0].consumed_at is None


@pytest.mark.parametrize("change", sorted(_ACCOUNT_CHANGES))
async def test_confirmation_holding_the_user_completes_before_an_account_change(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Order 2: the change waits for the confirmation's ``FOR SHARE`` on ``users``."""
    s = await _scenario(auth_client, rbac_user_factory)

    async def _change() -> None:
        async with _factory()() as admin:
            await admin.execute(text(_ACCOUNT_CHANGES[change]), {"u": s.participant.user_id})
            await admin.commit()

    async with _factory()() as blocker:
        # The confirmation holds its locks, then blocks on the presence insert.
        await blocker.execute(text("LOCK TABLE presence_records IN SHARE MODE"))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        account_change = asyncio.create_task(_change())
        await _wait_for_lock_waiters(2)
        assert not account_change.done()
        await blocker.commit()
    response = await confirmation
    await account_change
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1


async def test_hard_deletion_of_the_participant_is_serialised_without_deadlock(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """``DELETE FROM users`` cascades users -> passports -> sessions. The confirmation
    locks the user BEFORE the Passport, in the same order, so neither can deadlock."""
    s = await _scenario(auth_client, rbac_user_factory)

    async def _delete_participant() -> None:
        async with _factory()() as admin:
            await admin.execute(
                text("DELETE FROM users WHERE id = :u"), {"u": s.participant.user_id}
            )
            await admin.commit()

    async with _factory()() as blocker:
        await blocker.execute(
            select(Passport.id).where(Passport.id == s.passport_id).with_for_update()
        )
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        deletion = asyncio.create_task(_delete_participant())
        await _wait_for_lock_waiters(2)
        await blocker.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)
    await asyncio.wait_for(deletion, timeout=15)
    assert response.status_code == 201, response.text
    async with _factory()() as session:
        assert await session.get(User, s.participant.user_id) is None
    # The cascade removed the presence; the audit row stays, detached (SET NULL).
    assert await _presences(s.campaign_id) == []
    (operation,) = await _operations(s.campaign_id)
    assert (operation.result, operation.participant_user_id) == ("posted", None)


async def test_hard_deletion_committed_first_is_seen_by_a_waiting_confirmation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Order 1: the deletion holds ``users`` (and its cascade); the confirmation waits on
    the participant lock, then finds the Passport and session gone: ``INVALID``."""
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as admin:
        await admin.execute(text("DELETE FROM users WHERE id = :u"), {"u": s.participant.user_id})
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await admin.commit()
    response = await asyncio.wait_for(task, timeout=15)
    _assert_rejected(response, "PRESENCE_CREDENTIAL_INVALID", 422)
    assert await _presences(s.campaign_id) == []
    (operation,) = await _operations(s.campaign_id)
    assert (operation.reason_code, operation.participant_user_id) == (
        "PRESENCE_CREDENTIAL_INVALID",
        None,
    )


async def test_consumption_reads_the_clock_once() -> None:
    """Point 4 of the CTO review: ONE ``clock_timestamp()`` evaluation per consumption.

    The plan must hold a single ``clock_timestamp()`` call (the materialised CTE); expiry,
    window bounds and ``consumed_at`` all reference ``presence_consume_clock.at``.
    """
    statement = consume_session_statement(uuid.uuid4(), uuid.uuid4())
    async with _factory()() as session:
        sql = str(
            statement.compile(dialect=session.bind.dialect, compile_kwargs={"literal_binds": True})
        )
        assert sql.count("clock_timestamp()") == 1
        assert "SET consumed_at=presence_consume_clock.at" in sql
        plan = "\n".join(
            row[0]
            for row in (await session.execute(text("EXPLAIN (VERBOSE, COSTS OFF) " + sql))).all()
        )
        await session.rollback()
    # One evaluation: the CTE node is the only place the function appears.
    assert plan.count("clock_timestamp()") == 1, plan
    assert "CTE presence_consume_clock" in plan, plan
    assert "CTE Scan on presence_consume_clock" in plan, plan
    # Every comparison and the written value read that single value.
    for reference in (
        "(presence_sessions.expires_at > presence_consume_clock.at)",
        "(presence_campaigns.presence_opens_at <= presence_consume_clock.at)",
        "(presence_campaigns.presence_closes_at > presence_consume_clock.at)",
        "Output: presence_consume_clock.at, presence_sessions.ctid",
    ):
        assert reference in plan, (reference, plan)


# ----------------------------------- agent account locked first (A1, option C)


_AGENT_CHANGES = {
    "agent_suspended": (
        "UPDATE users SET is_active = false WHERE id = :u",
        403,
        "ACCOUNT_SUSPENDED",
    ),
    "agent_deletion_requested": (
        "UPDATE users SET deletion_requested_at = clock_timestamp() WHERE id = :u",
        403,
        "ACCOUNT_PENDING_DELETION",
    ),
}


async def _assert_nothing_written(s: Scenario) -> None:
    assert await _presences(s.campaign_id) == []
    assert await _all_operation_count() == 0
    assert all(row.consumed_at is None for row in await _session_rows(s.passport_id))


@pytest.mark.parametrize("change", sorted(_AGENT_CHANGES))
async def test_agent_change_committed_first_refuses_the_waiting_confirmation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Order 1: the change holds the agent ``users`` row; the confirmation, authenticated
    before it, waits on its first lock, then refuses like the authentication, writing
    nothing."""
    s = await _scenario(auth_client, rbac_user_factory)
    statement, status, code = _AGENT_CHANGES[change]
    async with _factory()() as admin:
        await admin.execute(text(statement), {"u": s.agent.user_id})
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await admin.commit()
    response = await task
    assert (response.status_code, response.json()["code"]) == (status, code)
    await _assert_nothing_written(s)
    # Exactly the answer of the authentication for the same account state.
    by_auth = await auth_client.get(f"{BASE}/assigned", headers=auth_header(s.agent.access_token))
    assert (by_auth.status_code, by_auth.json()) == (response.status_code, response.json())


@pytest.mark.parametrize("change", sorted(_AGENT_CHANGES))
async def test_confirmation_holding_the_agent_completes_before_an_agent_change(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Order 2: the change waits for the confirmation's ``FOR SHARE`` on the agent."""
    s = await _scenario(auth_client, rbac_user_factory)
    statement, _status, _code = _AGENT_CHANGES[change]

    async def _change() -> None:
        async with _factory()() as admin:
            await admin.execute(text(statement), {"u": s.agent.user_id})
            await admin.commit()

    async with _factory()() as blocker:
        # The confirmation holds every lock, then blocks on the presence insert.
        await blocker.execute(text("LOCK TABLE presence_records IN SHARE MODE"))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        agent_change = asyncio.create_task(_change())
        await _wait_for_lock_waiters(2)
        assert not agent_change.done()
        await blocker.commit()
    response = await confirmation
    await agent_change
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1


async def test_agent_hard_deletion_committed_first_refuses_without_any_write(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Order 1: ``DELETE FROM users`` of the agent (cascade to its assignments) holds the
    row; the confirmation waits on it, then finds no account: ``401``, nothing written."""
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as admin:
        await admin.execute(text("DELETE FROM users WHERE id = :u"), {"u": s.agent.user_id})
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await admin.commit()
    response = await asyncio.wait_for(task, timeout=15)
    assert (response.status_code, response.json()["code"]) == (401, "UNAUTHORIZED")
    await _assert_nothing_written(s)


async def test_agent_hard_deletion_waits_for_a_confirmation_holding_the_agent(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Order 2, the A1 deadlock: the confirmation holds the agent row and waits on its
    assignment; the deletion waits on the agent row. Agent locked first: no deadlock.

    With the agent locked after the assignment, the confirmation would hold the
    assignment that the deletion cascade needs, and wait for the agent row it holds.
    """
    s = await _scenario(auth_client, rbac_user_factory)

    async def _delete_agent() -> None:
        async with _factory()() as admin:
            await admin.execute(text("DELETE FROM users WHERE id = :u"), {"u": s.agent.user_id})
            await admin.commit()

    async with _factory()() as staff:
        await staff.execute(
            select(PresenceAgentAssignment.id)
            .where(
                PresenceAgentAssignment.campaign_id == s.campaign_id,
                PresenceAgentAssignment.agent_user_id == s.agent.user_id,
            )
            .with_for_update()
        )
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        deletion = asyncio.create_task(_delete_agent())
        await _wait_for_lock_waiters(2)
        assert not deletion.done()
        await staff.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)
    await asyncio.wait_for(deletion, timeout=15)
    assert response.status_code == 201, response.text
    async with _factory()() as session:
        assert await session.get(User, s.agent.user_id) is None
    # The presence stays, detached from the deleted agent (SET NULL).
    (presence,) = await _presences(s.campaign_id)
    assert presence.agent_user_id is None


async def test_agent_who_is_the_participant_gets_self_validation_without_waiting(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Agent = participant: both ``FOR SHARE`` target one ``users`` row in one
    transaction, which never waits on itself; the self-validation refusal applies."""
    campaign_id = await _campaign()
    participant, passport_id = await _participant(auth_client, rbac_user_factory)
    await _assign(campaign_id, participant.user_id)
    await _register(campaign_id, participant.user_id)
    issued = await _issue(auth_client, participant)
    response = await asyncio.wait_for(
        _confirm(auth_client, participant, campaign_id, _qr(issued)), timeout=10
    )
    _assert_rejected(response, "PRESENCE_SELF_VALIDATION_FORBIDDEN", 403)
    assert await _presences(campaign_id) == []
    assert all(row.consumed_at is None for row in await _session_rows(passport_id))


# ------------------- accounts referenced by locked rows (review of 19b7f6c7, P2 #1)


_PARTICIPANT_ROLES = {
    # presence_campaigns.created_by_user_id -> users, ON DELETE SET NULL (migration 0067).
    "campaign_creator": "UPDATE presence_campaigns SET created_by_user_id = :u WHERE id = :c",
    # presence_agent_assignments.changed_by_user_id -> users, ON DELETE SET NULL.
    "assignment_editor": (
        "UPDATE presence_agent_assignments SET changed_by_user_id = :u WHERE campaign_id = :c"
    ),
}


async def _give_role(statement: str, user_id: uuid.UUID, campaign_id: uuid.UUID) -> None:
    async with _factory()() as session:
        await session.execute(text(statement), {"u": user_id, "c": campaign_id})
        await session.commit()


async def _delete_user(user_id: uuid.UUID) -> None:
    async with _factory()() as admin:
        await admin.execute(text("DELETE FROM users WHERE id = :u"), {"u": user_id})
        await admin.commit()


def _hold_passport(passport_id: uuid.UUID) -> Any:
    return select(Passport.id).where(Passport.id == passport_id).with_for_update()


@pytest.mark.parametrize("role", sorted(_PARTICIPANT_ROLES))
async def test_deletion_in_progress_of_a_multi_role_participant_never_deadlocks(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, role: str
) -> None:
    """Order 1. ``DELETE FROM users`` of the participant holds its ``users`` row and is
    stopped on its Passport (cascade) before reaching the campaign or assignment row it
    must set to NULL. The confirmation must wait on that ``users`` row WITHOUT holding
    the campaign or the assignment; it then finds the session gone: ``INVALID``."""
    s = await _scenario(auth_client, rbac_user_factory)
    await _give_role(_PARTICIPANT_ROLES[role], s.participant.user_id, s.campaign_id)
    async with _factory()() as blocker:
        await blocker.execute(_hold_passport(s.passport_id))
        deletion = asyncio.create_task(_delete_user(s.participant.user_id))
        await _wait_for_lock_waiters(1)
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(2)
        await blocker.commit()
    await asyncio.wait_for(deletion, timeout=15)
    response = await asyncio.wait_for(confirmation, timeout=15)
    _assert_rejected(response, "PRESENCE_CREDENTIAL_INVALID", 422)
    assert await _presences(s.campaign_id) == []
    (operation,) = await _operations(s.campaign_id)
    assert (operation.result, operation.participant_user_id) == ("rejected", None)
    assert await _session_rows(s.passport_id) == []


@pytest.mark.parametrize("role", sorted(_PARTICIPANT_ROLES))
async def test_confirmation_holding_a_multi_role_participant_completes_before_its_deletion(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, role: str
) -> None:
    """Order 2. The confirmation holds every lock (stopped on the presence insert); the
    deletion waits on the participant ``users`` row, then cascades once it committed."""
    s = await _scenario(auth_client, rbac_user_factory)
    await _give_role(_PARTICIPANT_ROLES[role], s.participant.user_id, s.campaign_id)
    async with _factory()() as blocker:
        await blocker.execute(text("LOCK TABLE presence_records IN SHARE MODE"))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        deletion = asyncio.create_task(_delete_user(s.participant.user_id))
        await _wait_for_lock_waiters(2)
        assert not deletion.done()
        await blocker.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)
    await asyncio.wait_for(deletion, timeout=15)
    assert response.status_code == 201, response.text
    # Cascade: presence and sessions gone; the audit row stays, detached (SET NULL).
    assert await _presences(s.campaign_id) == []
    assert await _session_rows(s.passport_id) == []
    (operation,) = await _operations(s.campaign_id)
    assert (operation.result, operation.participant_user_id) == ("posted", None)


async def _third_party_editor(
    client: AsyncClient, factory: RbacUserFactory, s: Scenario
) -> tuple[AuthenticatedUser, uuid.UUID]:
    """A staff account that changed the registration AND the agent assignment (SET NULL
    references), with a Passport so that its deletion can be held on the cascade."""
    editor, editor_passport = await _participant(client, factory, full_name="Camille Staff")
    async with _factory()() as session:
        for statement in (
            "UPDATE presence_registrations SET changed_by_user_id = :u WHERE campaign_id = :c",
            "UPDATE presence_agent_assignments SET changed_by_user_id = :u WHERE campaign_id = :c",
        ):
            await session.execute(text(statement), {"u": editor.user_id, "c": s.campaign_id})
        await session.commit()
    return editor, editor_passport


async def test_deletion_in_progress_of_a_third_party_editor_never_deadlocks(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Order 1. The editor's deletion holds its ``users`` row (stopped on its Passport);
    the confirmation locks that account before the rows it edited, so it waits there."""
    s = await _scenario(auth_client, rbac_user_factory)
    editor, editor_passport = await _third_party_editor(auth_client, rbac_user_factory, s)
    async with _factory()() as blocker:
        await blocker.execute(_hold_passport(editor_passport))
        deletion = asyncio.create_task(_delete_user(editor.user_id))
        await _wait_for_lock_waiters(1)
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(2)
        await blocker.commit()
    await asyncio.wait_for(deletion, timeout=15)
    response = await asyncio.wait_for(confirmation, timeout=15)
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1
    (operation,) = await _operations(s.campaign_id)
    assert operation.result == "posted"


async def test_confirmation_holding_a_third_party_editor_completes_before_its_deletion(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Order 2, the deadlock without the editor lock: the confirmation holds the
    assignment and waits on the Passport; the deletion would set the registration
    editor to NULL, then wait on the assignment, while the confirmation would wait on
    that registration. Editor locked first: the deletion waits on it."""
    s = await _scenario(auth_client, rbac_user_factory)
    editor, _editor_passport = await _third_party_editor(auth_client, rbac_user_factory, s)
    async with _factory()() as blocker:
        await blocker.execute(_hold_passport(s.passport_id))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        deletion = asyncio.create_task(_delete_user(editor.user_id))
        await _wait_for_lock_waiters(2)
        assert not deletion.done()
        await blocker.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)
    await asyncio.wait_for(deletion, timeout=15)
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1
    async with _factory()() as session:
        assert await session.get(User, editor.user_id) is None


async def test_a_reference_changed_during_the_discovery_restarts_the_attempt(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The registration editor changes between the unlocked discovery and the locks:
    the new account was not locked first, so the attempt restarts and locks it.

    The restart is proven by the discovery reads themselves (one per attempt), not only
    by the log line: Alembic's ``fileConfig`` (migration tests) disables the loggers that
    already exist, so the log assertion needs them re-enabled, as the other log tests do.
    """
    for name, candidate in list(logging.root.manager.loggerDict.items()):
        if (name == "app" or name.startswith("app.")) and isinstance(candidate, logging.Logger):
            monkeypatch.setattr(candidate, "disabled", False)
    s = await _scenario(auth_client, rbac_user_factory)
    late_editor = await rbac_user_factory()
    original = PresenceValidationRepository.registration_state
    edits: list[int] = []
    discoveries: list[int] = []

    async def _registration_state_with_a_late_edit(
        self: PresenceValidationRepository,
        campaign_id: uuid.UUID,
        user_id: uuid.UUID,
        *,
        lock: bool,
    ) -> Any:
        result = await original(self, campaign_id, user_id, lock=lock)
        if not lock:
            discoveries.append(1)
        if not lock and not edits:
            edits.append(1)
            async with _factory()() as staff:
                await staff.execute(
                    text(
                        "UPDATE presence_registrations SET changed_by_user_id = :u "
                        "WHERE campaign_id = :c"
                    ),
                    {"u": late_editor.user_id, "c": s.campaign_id},
                )
                await staff.commit()
        return result

    monkeypatch.setattr(
        PresenceValidationRepository, "registration_state", _registration_state_with_a_late_edit
    )
    with caplog.at_level(logging.WARNING, logger="app.services.presence_validation_service"):
        response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
    assert response.status_code == 201, response.text
    assert len(discoveries) == 2  # exactly one restart: one discovery per attempt
    assert caplog.text.count("presence_confirmation_lock_plan_restart") == 1
    assert len(await _presences(s.campaign_id)) == 1
    assert len(await _operations(s.campaign_id)) == 1


# ---------- unstable lock plan and concurrent revocation (CTO decisions on 466f9360)


def _enable_app_loggers(monkeypatch: pytest.MonkeyPatch) -> None:
    """Alembic's ``fileConfig`` (migration tests) disables the loggers that exist."""
    for name, candidate in list(logging.root.manager.loggerDict.items()):
        if (name == "app" or name.startswith("app.")) and isinstance(candidate, logging.Logger):
            monkeypatch.setattr(candidate, "disabled", False)


def _edit_the_registration_after_each_discovery(
    monkeypatch: pytest.MonkeyPatch,
    campaign_id: uuid.UUID,
    editors: list[AuthenticatedUser],
) -> list[int]:
    """Commit a new registration editor right after each unlocked discovery read, one
    per attempt, so that each attempt finds a reference it did not lock first. Returns
    the discovery counter."""
    original = PresenceValidationRepository.registration_state
    discoveries: list[int] = []

    async def _registration_state_then_edit(
        self: PresenceValidationRepository,
        campaign_id_: uuid.UUID,
        user_id: uuid.UUID,
        *,
        lock: bool,
    ) -> Any:
        result = await original(self, campaign_id_, user_id, lock=lock)
        if not lock:
            editor = editors[len(discoveries)]
            discoveries.append(1)
            async with _factory()() as staff:
                await staff.execute(
                    text(
                        "UPDATE presence_registrations SET changed_by_user_id = :u "
                        "WHERE campaign_id = :c"
                    ),
                    {"u": editor.user_id, "c": campaign_id},
                )
                await staff.commit()
        return result

    monkeypatch.setattr(
        PresenceValidationRepository, "registration_state", _registration_state_then_edit
    )
    return discoveries


def _count_session_lookups(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    original = PresenceValidationRepository.find_session
    lookups: list[int] = []

    async def _counted(self: PresenceValidationRepository, credential: Any) -> Any:
        lookups.append(1)
        return await original(self, credential)

    monkeypatch.setattr(PresenceValidationRepository, "find_session", _counted)
    return lookups


async def _revoke(campaign_id: uuid.UUID, agent_user_id: uuid.UUID) -> None:
    async with _factory()() as staff:
        await staff.execute(
            text(
                "UPDATE presence_agent_assignments SET status = 'revoked' "
                "WHERE campaign_id = :c AND agent_user_id = :u"
            ),
            {"c": campaign_id, "u": agent_user_id},
        )
        await staff.commit()


async def test_a_lock_plan_still_changing_after_two_restarts_gives_a_retryable_503(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Every attempt verifies its lock plan. A reference that still changes after the
    second restart rolls the transaction back and gives ``503
    PRESENCE_CONFIRMATION_BUSY``: no operation, no presence, no consumption. The SAME
    ``client_operation_id`` then succeeds once the references are stable."""
    _enable_app_loggers(monkeypatch)
    s = await _scenario(auth_client, rbac_user_factory)
    editors = [await rbac_user_factory() for _ in range(3)]
    discoveries = _edit_the_registration_after_each_discovery(monkeypatch, s.campaign_id, editors)
    key = uuid.uuid4()
    effects = await _effect_counts()

    with caplog.at_level(logging.WARNING, logger="app.services.presence_validation_service"):
        response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)

    assert response.status_code == 503, response.text
    assert response.json() == {
        "detail": "Validation momentanément impossible. Réessayez dans un instant.",
        "code": "PRESENCE_CONFIRMATION_BUSY",
        "errors": [],
    }
    assert len(discoveries) == 3  # initial attempt + 2 restarts, each one verified
    assert caplog.text.count("presence_confirmation_lock_plan_restart") == 2
    assert caplog.text.count("presence_confirmation_lock_plan_unstable") == 1
    await _assert_nothing_written(s)
    assert await _effect_counts() == effects

    monkeypatch.undo()  # references stable again
    retried = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    assert retried.status_code == 201, retried.text
    assert retried.json()["replayed"] is False
    (operation,) = await _operations(s.campaign_id)
    assert (operation.client_operation_id, operation.result) == (key, "posted")
    assert len(await _presences(s.campaign_id)) == 1


async def test_assignment_revoked_after_the_session_lookup_gives_the_fixed_403(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """E7 nuance accepted by the CTO: a revocation racing the confirmation is only seen
    under the assignment lock, after the internal session lookup of the discovery. The
    answer is the fixed 403, byte-identical to an unassigned agent's: nothing of the
    session in it, and nothing written."""
    s = await _scenario(auth_client, rbac_user_factory)
    outsider = await rbac_user_factory()
    unassigned = await _confirm(auth_client, outsider, s.campaign_id, _qr(s.issued))
    assert unassigned.status_code == 403, unassigned.text
    original = PresenceValidationRepository.find_session
    lookups: list[int] = []

    async def _find_session_then_revoke(self: PresenceValidationRepository, credential: Any) -> Any:
        result = await original(self, credential)
        lookups.append(1)
        await _revoke(s.campaign_id, s.agent.user_id)
        return result

    monkeypatch.setattr(PresenceValidationRepository, "find_session", _find_session_then_revoke)
    response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))

    assert lookups == [1]  # the session WAS looked up before the revocation was seen
    assert response.status_code == 403
    assert response.text == unassigned.text
    await _assert_nothing_written(s)


@pytest.mark.parametrize("attempt", [1, 2, 3])
async def test_assignment_revoked_before_an_attempt_is_refused_before_any_lookup(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    attempt: int,
) -> None:
    """The assignment check precedes the session lookup in EVERY attempt: revoked after
    the route pre-check (attempt 1) or before a restart (attempts 2 and 3), the attempt
    gives the fixed 403 without looking the session up, and nothing is written. Attempt
    3 is the last one: it answers 403, not 503."""
    s = await _scenario(auth_client, rbac_user_factory)
    outsider = await rbac_user_factory()
    unassigned = await _confirm(auth_client, outsider, s.campaign_id, _qr(s.issued))
    editors = [await rbac_user_factory() for _ in range(attempt - 1)]
    discoveries = _edit_the_registration_after_each_discovery(monkeypatch, s.campaign_id, editors)
    lookups = _count_session_lookups(monkeypatch)
    original = PresenceValidationService._confirm_once
    attempts: list[int] = []

    async def _revoked_before_the_target_attempt(
        self: PresenceValidationService, *args: Any
    ) -> Any:
        attempts.append(1)
        if len(attempts) == attempt:
            await _revoke(s.campaign_id, s.agent.user_id)
        return await original(self, *args)

    monkeypatch.setattr(
        PresenceValidationService, "_confirm_once", _revoked_before_the_target_attempt
    )
    response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))

    assert len(attempts) == attempt
    assert len(discoveries) == attempt - 1
    assert len(lookups) == attempt - 1  # none in the attempt that saw the revocation
    assert response.status_code == 403
    assert response.text == unassigned.text
    await _assert_nothing_written(s)


# ------------- lock plan on every path, checked at each lock (review of c886f870)

_UNKNOWN_CREDENTIAL = {"type": "manual", "value": "ZZZZ-ZZZZ"}
_EARLY_PATHS = ("assignment_revoked", "campaign_closed", "replay", "unknown_credential")


def _revoke_before_the_first_attempt(
    monkeypatch: pytest.MonkeyPatch, campaign_id: uuid.UUID, agent_user_id: uuid.UUID
) -> None:
    """Revocation after the route pre-check, before the service's own discovery."""
    original = PresenceValidationService._confirm_once
    attempts: list[int] = []

    async def _revoked_first(self: PresenceValidationService, *args: Any) -> Any:
        attempts.append(1)
        if len(attempts) == 1:
            await _revoke(campaign_id, agent_user_id)
        return await original(self, *args)

    monkeypatch.setattr(PresenceValidationService, "_confirm_once", _revoked_first)


async def _close(campaign_id: uuid.UUID) -> None:
    async with _factory()() as staff:
        await staff.execute(
            text("UPDATE presence_campaigns SET status = 'closed' WHERE id = :c"),
            {"c": campaign_id},
        )
        await staff.commit()


@pytest.mark.parametrize("path", _EARLY_PATHS)
async def test_early_refusals_and_replays_lock_the_referenced_accounts_first(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    path: str,
) -> None:
    """The lock plan also applies to the paths that end before the session lookup or
    replay: the editor's deletion holds its ``users`` row (stopped on its Passport); the
    confirmation must wait on that account BEFORE locking the assignment it edited, then
    answer as usual once the deletion committed. Nothing consumed on a refusal."""
    s = await _scenario(auth_client, rbac_user_factory)
    key = uuid.uuid4()
    credential = _UNKNOWN_CREDENTIAL if path == "unknown_credential" else _qr(s.issued)
    first: Response | None = None
    if path == "replay":
        first = await _confirm(auth_client, s.agent, s.campaign_id, credential, key)
        assert first.status_code == 201, first.text
    editor, editor_passport = await _third_party_editor(auth_client, rbac_user_factory, s)
    if path == "campaign_closed":
        await _close(s.campaign_id)
    if path == "assignment_revoked":
        _revoke_before_the_first_attempt(monkeypatch, s.campaign_id, s.agent.user_id)

    async with _factory()() as blocker:
        await blocker.execute(_hold_passport(editor_passport))
        deletion = asyncio.create_task(_delete_user(editor.user_id))
        await _wait_for_lock_waiters(1)
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, credential, key)
        )
        await _wait_for_lock_waiters(2)  # the confirmation waits on the editor account
        assert not confirmation.done()
        await blocker.commit()
    await asyncio.wait_for(deletion, timeout=15)
    response = await asyncio.wait_for(confirmation, timeout=15)

    async with _factory()() as session:
        assert await session.get(User, editor.user_id) is None
    if path == "assignment_revoked":
        assert (response.status_code, response.json()["code"]) == (
            403,
            "PRESENCE_AGENT_NOT_ASSIGNED",
        )
        await _assert_nothing_written(s)
        return
    if path == "replay":
        assert first is not None
        assert response.status_code == 201, response.text
        assert response.json() == {**first.json(), "replayed": True}
        assert len(await _operations(s.campaign_id)) == 1
        assert len(await _presences(s.campaign_id)) == 1
        return
    code, status = (
        ("PRESENCE_CAMPAIGN_NOT_OPEN", 409)
        if path == "campaign_closed"
        else ("PRESENCE_CREDENTIAL_INVALID", 422)
    )
    body = _assert_rejected(response, code, status)
    (operation,) = await _operations(s.campaign_id)
    assert (str(operation.id), operation.result) == (body["operation_id"], "rejected")
    assert operation.participant_user_id is None
    assert await _presences(s.campaign_id) == []
    assert all(row.consumed_at is None for row in await _session_rows(s.passport_id))


_ROW_CHECKS = {
    # case: (row whose reference changes, statement, row held by the blocker, path)
    "assignment_then_campaign": (
        "UPDATE presence_agent_assignments SET changed_by_user_id = :u WHERE campaign_id = :c",
        "SELECT id FROM presence_campaigns WHERE id = :c FOR NO KEY UPDATE",
        "full",
    ),
    "campaign_then_passport": (
        "UPDATE presence_campaigns SET created_by_user_id = :u WHERE id = :c",
        "SELECT id FROM passports WHERE id = :p FOR UPDATE",
        "full",
    ),
    "early_refusal_assignment_then_campaign": (
        "UPDATE presence_agent_assignments SET changed_by_user_id = :u WHERE campaign_id = :c",
        "SELECT id FROM presence_campaigns WHERE id = :c FOR NO KEY UPDATE",
        "campaign_closed",
    ),
    "unknown_credential_assignment_then_campaign": (
        "UPDATE presence_agent_assignments SET changed_by_user_id = :u WHERE campaign_id = :c",
        "SELECT id FROM presence_campaigns WHERE id = :c FOR NO KEY UPDATE",
        "unknown_credential",
    ),
}


@pytest.mark.parametrize("case", sorted(_ROW_CHECKS))
async def test_a_reference_changed_under_a_row_lock_restarts_before_the_next_lock_wait(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    """A staff edit commits a new account reference on a row between the discovery and
    that row's lock. The attempt must notice it as soon as the row is locked and restart
    BEFORE waiting for the next lock (held here by a blocker): when the confirmation
    waits, it is already in its second attempt, with the new account locked first."""
    statement, hold, path = _ROW_CHECKS[case]
    s = await _scenario(auth_client, rbac_user_factory)
    late_editor = await rbac_user_factory()
    if path == "campaign_closed":
        await _close(s.campaign_id)
    credential = _UNKNOWN_CREDENTIAL if path == "unknown_credential" else _qr(s.issued)

    # The edit is committed right after the last discovery read of the first attempt
    # that precedes the locks: the session lookup, or the campaign read when the
    # refusal comes before any lookup.
    discoveries: list[int] = []
    if path == "campaign_closed":
        original_window = PresenceValidationRepository.campaign_window

        async def _window_then_edit(
            self: PresenceValidationRepository, campaign_id: uuid.UUID, *, lock: bool
        ) -> Any:
            result = await original_window(self, campaign_id, lock=lock)
            if not lock:
                discoveries.append(1)
                if len(discoveries) == 1:
                    await _give_role(statement, late_editor.user_id, s.campaign_id)
            return result

        monkeypatch.setattr(PresenceValidationRepository, "campaign_window", _window_then_edit)
    else:
        original_find = PresenceValidationRepository.find_session

        async def _find_then_edit(self: PresenceValidationRepository, digest: Any) -> Any:
            result = await original_find(self, digest)
            discoveries.append(1)
            if len(discoveries) == 1:
                await _give_role(statement, late_editor.user_id, s.campaign_id)
            return result

        monkeypatch.setattr(PresenceValidationRepository, "find_session", _find_then_edit)

    async with _factory()() as blocker:
        await blocker.execute(text(hold), {"c": s.campaign_id, "p": s.passport_id})
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, credential)
        )
        await _wait_for_lock_waiters(1)
        # Restarted at the row lock, not after the wait: second attempt already.
        assert len(discoveries) == 2
        assert not confirmation.done()
        await blocker.commit()
    response = await asyncio.wait_for(confirmation, timeout=15)

    assert len(discoveries) == 2
    if path == "full":
        assert response.status_code == 201, response.text
        assert len(await _presences(s.campaign_id)) == 1
        (operation,) = await _operations(s.campaign_id)
        assert operation.result == "posted"
        return
    code, status = (
        ("PRESENCE_CAMPAIGN_NOT_OPEN", 409)
        if path == "campaign_closed"
        else ("PRESENCE_CREDENTIAL_INVALID", 422)
    )
    body = _assert_rejected(response, code, status)
    (operation,) = await _operations(s.campaign_id)
    assert (str(operation.id), operation.result) == (body["operation_id"], "rejected")
    assert await _presences(s.campaign_id) == []
    assert all(row.consumed_at is None for row in await _session_rows(s.passport_id))


@pytest.mark.parametrize("attempt", [1, 3])
async def test_a_revoked_assignment_answers_403_before_its_new_editor_is_checked(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    attempt: int,
) -> None:
    """A revocation by a new staff account, committed after the session lookup of the
    target attempt: under its lock the assignment is revoked AND references an account
    outside the plan. The fixed 403 wins at once (it writes nothing and awaits no
    further lock): no restart, so the last attempt (3) answers 403, never 503."""
    s = await _scenario(auth_client, rbac_user_factory)
    outsider = await rbac_user_factory()
    unassigned = await _confirm(auth_client, outsider, s.campaign_id, _qr(s.issued))
    revoker = await rbac_user_factory()
    # Attempts before the target one restart on a registration editor change.
    editors = [await rbac_user_factory() for _ in range(attempt)]
    _edit_the_registration_after_each_discovery(monkeypatch, s.campaign_id, editors)
    lookups: list[int] = []
    original_find = PresenceValidationRepository.find_session

    async def _find_then_revoke(self: PresenceValidationRepository, digest: Any) -> Any:
        result = await original_find(self, digest)
        lookups.append(1)
        if len(lookups) == attempt:
            await _give_role(
                "UPDATE presence_agent_assignments SET status = 'revoked', "
                "changed_by_user_id = :u WHERE campaign_id = :c",
                revoker.user_id,
                s.campaign_id,
            )
        return result

    original_attempt = PresenceValidationService._confirm_once
    attempts: list[int] = []

    async def _counted_attempt(self: PresenceValidationService, *args: Any) -> Any:
        attempts.append(1)
        return await original_attempt(self, *args)

    monkeypatch.setattr(PresenceValidationRepository, "find_session", _find_then_revoke)
    monkeypatch.setattr(PresenceValidationService, "_confirm_once", _counted_attempt)
    response = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))

    assert len(attempts) == attempt  # the 403 did not wait for a restart
    assert len(lookups) == attempt
    assert response.status_code == 403
    assert response.text == unassigned.text
    await _assert_nothing_written(s)


async def test_every_users_reference_of_a_locked_table_is_in_the_lock_plan() -> None:
    """Guard: the lock plan covers each foreign key to ``users`` of the tables a
    confirmation locks. A new reference must be added to the plan (and to this list)."""
    async with _factory()() as session:
        rows = (
            await session.execute(
                text(
                    "SELECT cl.relname, a.attname, c.confdeltype::text "
                    "FROM pg_constraint c "
                    "JOIN pg_class cl ON cl.oid = c.conrelid "
                    "JOIN pg_attribute a ON a.attrelid = c.conrelid "
                    "AND a.attnum = ANY (c.conkey) "
                    "WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass "
                    "AND cl.relname = ANY (:tables)"
                ),
                {
                    "tables": [
                        "users",
                        "presence_agent_assignments",
                        "presence_campaigns",
                        "passports",
                        "presence_sessions",
                        "presence_registrations",
                    ]
                },
            )
        ).all()
    assert sorted((r[0], r[1], r[2]) for r in rows) == [
        ("passports", "user_id", "c"),  # participant account, locked first
        ("presence_agent_assignments", "agent_user_id", "c"),  # agent account, locked first
        ("presence_agent_assignments", "changed_by_user_id", "n"),  # referenced, locked first
        ("presence_campaigns", "created_by_user_id", "n"),  # referenced, locked first
        ("presence_registrations", "changed_by_user_id", "n"),  # referenced, locked first
        ("presence_registrations", "user_id", "c"),  # participant account
        ("presence_sessions", "user_id", "c"),  # participant account
    ]


# ------------------------ replay after the key violation (review of 19b7f6c7, P2 #2)


_REPLAY_CHANGES = {
    "authorized": None,
    "assignment_revoked": (
        "UPDATE presence_agent_assignments SET status = 'revoked' WHERE agent_user_id = :u"
    ),
    "agent_deleted": "DELETE FROM users WHERE id = :u",
}


@pytest.mark.parametrize("change", sorted(_REPLAY_CHANGES))
async def test_replay_after_a_key_violation_is_authorised_again(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    monkeypatch: pytest.MonkeyPatch,
    change: str,
) -> None:
    """The losing request of a same-key race replays in a NEW transaction: the agent
    account and the assignment are checked again before the operation is read back.

    The race is made deterministic: the first lookup of the operation is hidden (as if
    the winner had not committed yet), so the loser's insert hits the key; the change is
    committed between its rollback and the replay."""
    s = await _scenario(auth_client, rbac_user_factory)
    key = uuid.uuid4()
    first = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)
    assert first.status_code == 201, first.text

    original_get = PresenceValidationRepository.get_operation
    hidden: list[int] = []

    async def _get_operation_hidden_once(
        self: PresenceValidationRepository,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        *,
        campaign_id: uuid.UUID | None = None,
    ) -> Any:
        if not hidden:
            hidden.append(1)
            return None
        return await original_get(self, agent_user_id, client_operation_id, campaign_id=campaign_id)

    original_replay = PresenceValidationService._replay_committed
    replays: list[int] = []

    async def _replay_after_a_change(
        self: PresenceValidationService,
        campaign_id: uuid.UUID,
        agent_user_id: uuid.UUID,
        client_operation_id: uuid.UUID,
        fingerprint: str,
    ) -> Any:
        replays.append(1)
        statement = _REPLAY_CHANGES[change]
        if statement is not None:
            async with _factory()() as admin:
                await admin.execute(text(statement), {"u": agent_user_id})
                await admin.commit()
        return await original_replay(
            self, campaign_id, agent_user_id, client_operation_id, fingerprint
        )

    monkeypatch.setattr(PresenceValidationRepository, "get_operation", _get_operation_hidden_once)
    monkeypatch.setattr(PresenceValidationService, "_replay_committed", _replay_after_a_change)
    second = await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)

    assert replays == [1]  # the key-violation path was taken
    if change == "authorized":
        assert second.status_code == 201, second.text
        assert second.json() == {**first.json(), "replayed": True}
    elif change == "assignment_revoked":
        assert (second.status_code, second.json()["code"]) == (403, "PRESENCE_AGENT_NOT_ASSIGNED")
    else:
        assert (second.status_code, second.json()["code"]) == (401, "UNAUTHORIZED")
    # No additional write: still the first operation and its presence only.
    (operation,) = await _operations(s.campaign_id)
    assert str(operation.id) == first.json()["operation_id"]
    assert len(await _presences(s.campaign_id)) == 1


# ------------------------------------------------------------ lock order (E1)


async def test_purge_during_the_passport_wait_gives_invalid_without_deadlock(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """The 01B purge (Passport lock, then DELETE of sessions) never waits for 01C."""
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as issuer:
        await issuer.execute(
            select(Passport.id).where(Passport.id == s.passport_id).with_for_update()
        )
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        # Would block on the confirmation if it had locked the session first (deadlock).
        await asyncio.wait_for(
            issuer.execute(
                delete(PresenceSession).where(PresenceSession.passport_id == s.passport_id)
            ),
            timeout=5,
        )
        await issuer.commit()
    _assert_rejected(await task, "PRESENCE_CREDENTIAL_INVALID", 422)


async def test_two_agents_and_two_sessions_give_exactly_one_presence(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    s = await _scenario(auth_client, rbac_user_factory)
    second_agent = await rbac_user_factory()
    await _assign(s.campaign_id, second_agent.user_id)
    other_session = await _issue(auth_client, s.participant)
    responses = await asyncio.gather(
        _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)),
        _confirm(auth_client, second_agent, s.campaign_id, _qr(other_session)),
    )
    assert sorted(r.status_code for r in responses) == [200, 201]
    assert len(await _presences(s.campaign_id)) == 1
    assert sorted(o.result for o in await _operations(s.campaign_id)) == [
        "already_processed",
        "posted",
    ]
    assert sum(r.consumed_at is not None for r in await _session_rows(s.passport_id)) == 1


async def test_suspension_committed_first_is_seen_by_a_waiting_confirmation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Lock order 1: the suspension holds the Passport; the confirmation waits, then sees it."""
    s = await _scenario(auth_client, rbac_user_factory)
    async with _factory()() as suspender:
        await suspender.execute(
            update(Passport).where(Passport.id == s.passport_id).values(status="suspended")
        )
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await suspender.commit()
    _assert_rejected(await task, "PASSPORT_NOT_ACTIVE", 403)
    assert await _presences(s.campaign_id) == []


async def test_confirmation_holding_the_passport_completes_before_a_suspension(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory
) -> None:
    """Lock order 2: the confirmation holds the Passport; the suspension waits for it."""
    s = await _scenario(auth_client, rbac_user_factory)

    async def _suspend() -> None:
        async with _factory()() as suspender:
            await suspender.execute(
                update(Passport).where(Passport.id == s.passport_id).values(status="suspended")
            )
            await suspender.commit()

    async with _factory()() as blocker:
        # The confirmation takes the Passport lock, then blocks on the presence insert.
        await blocker.execute(text("LOCK TABLE presence_records IN SHARE MODE"))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        suspension = asyncio.create_task(_suspend())
        await _wait_for_lock_waiters(2)
        assert not suspension.done()
        await blocker.commit()
    response = await confirmation
    await suspension
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1


_STAFF_CHANGES = {
    "assignment_revoked": (
        "UPDATE presence_agent_assignments SET status = 'revoked' WHERE campaign_id = :c",
        403,
        "PRESENCE_AGENT_NOT_ASSIGNED",
    ),
    "campaign_closed": (
        "UPDATE presence_campaigns SET status = 'closed' WHERE id = :c",
        409,
        "PRESENCE_CAMPAIGN_NOT_OPEN",
    ),
    "registration_cancelled": (
        "UPDATE presence_registrations SET status = 'cancelled' WHERE campaign_id = :c",
        409,
        "PRESENCE_REGISTRATION_CANCELLED",
    ),
}


@pytest.mark.parametrize("change", sorted(_STAFF_CHANGES))
async def test_staff_change_committed_first_is_seen_by_a_waiting_confirmation(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Lock order 1 for assignment, campaign and registration (FOR SHARE re-evaluation)."""
    s = await _scenario(auth_client, rbac_user_factory)
    statement, status, code = _STAFF_CHANGES[change]
    async with _factory()() as staff:
        await staff.execute(text(statement), {"c": s.campaign_id})
        task = asyncio.create_task(_confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued)))
        await _wait_for_lock_waiters(1)
        await staff.commit()
    response = await task
    assert (response.status_code, response.json()["code"]) == (status, code)
    assert await _presences(s.campaign_id) == []
    stored = [o.reason_code for o in await _operations(s.campaign_id)]
    # The assignment refusal happens before authorization succeeds: never stored (E3).
    assert stored == ([] if change == "assignment_revoked" else [code])


@pytest.mark.parametrize("change", sorted(_STAFF_CHANGES))
async def test_confirmation_holding_its_locks_completes_before_a_staff_change(
    auth_client: AsyncClient, rbac_user_factory: RbacUserFactory, change: str
) -> None:
    """Lock order 2: the staff change waits for the confirmation's FOR SHARE locks."""
    s = await _scenario(auth_client, rbac_user_factory)
    statement, _status, _code = _STAFF_CHANGES[change]

    async def _change() -> None:
        async with _factory()() as staff:
            await staff.execute(text(statement), {"c": s.campaign_id})
            await staff.commit()

    async with _factory()() as blocker:
        await blocker.execute(text("LOCK TABLE presence_records IN SHARE MODE"))
        confirmation = asyncio.create_task(
            _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued))
        )
        await _wait_for_lock_waiters(1)
        staff_change = asyncio.create_task(_change())
        await _wait_for_lock_waiters(2)
        assert not staff_change.done()
        await blocker.commit()
    response = await confirmation
    await staff_change
    assert response.status_code == 201, response.text
    assert len(await _presences(s.campaign_id)) == 1


# --------------------------------------------------------------------- secrets


async def test_no_credential_digest_or_fingerprint_in_logs_responses_or_rows(
    auth_client: AsyncClient,
    rbac_user_factory: RbacUserFactory,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name, candidate in list(logging.root.manager.loggerDict.items()):
        if (name == "app" or name.startswith("app.")) and isinstance(candidate, logging.Logger):
            monkeypatch.setattr(candidate, "disabled", False)
    caplog.set_level(logging.DEBUG)
    s = await _scenario(auth_client, rbac_user_factory, registered=False)
    key = uuid.uuid4()
    texts = [
        (await _resolve(auth_client, s.agent, s.campaign_id, _qr(s.issued))).text,
        (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)).text,
        (await _confirm(auth_client, s.agent, s.campaign_id, _qr(s.issued), key)).text,
        (await _confirm(auth_client, s.agent, s.campaign_id, _manual(s.issued), key)).text,
    ]
    await _register(s.campaign_id, s.participant.user_id)
    texts.append((await _confirm(auth_client, s.agent, s.campaign_id, _manual(s.issued))).text)
    texts.append(
        (
            await auth_client.get(
                f"{BASE}/{s.campaign_id}/operations/{key}",
                headers=auth_header(s.agent.access_token),
            )
        ).text
    )

    operations = await _operations(s.campaign_id)
    assert [o.result for o in operations] == ["rejected", "posted"]
    fingerprints = [o.request_fingerprint for o in operations]
    stored = " ".join(str(v) for o in operations for v in o.__dict__.values())
    assert "presence_confirmation" in caplog.text and "presence_resolve" in caplog.text
    for secret in _secrets_of(s.issued) + fingerprints:
        assert secret not in caplog.text
        for body in texts:
            assert secret not in body
    for secret in _secrets_of(s.issued):
        assert secret not in stored


# --------------------------------------------------------------------- isolation


async def test_lot_modules_import_no_reward_domain() -> None:
    """Static check: the 01C modules cannot trigger Yunimoney, stamps, rewards, etc."""
    forbidden = ("yuni", "reward", "reputation", "challenge", "stamp", "redemption", "scan")
    modules = (
        "app/core/presence_request.py",
        "app/core/presence_rules.py",
        "app/repositories/presence_validation_repository.py",
        "app/services/presence_validation_service.py",
        "app/schemas/presence_agent.py",
        "app/api/v1/presence_agent.py",
    )
    for relative in modules:
        tree = ast.parse((BACKEND_ROOT / relative).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            names: list[str] = []
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                names = [node.module, *(f"{node.module}.{a.name}" for a in node.names)]
            for name in names:
                assert not any(word in name.lower() for word in forbidden), (relative, name)
