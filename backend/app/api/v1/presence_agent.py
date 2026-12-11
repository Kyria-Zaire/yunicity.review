"""Agent presence routes (PASSPORT-PRESENCE-01C, PRD § 6, ADR § 5 and § 7).

Only mounted when ``PRESENCE_VALIDATION_ENABLED`` is true at startup; the router-level
flag dependency is a second, runtime barrier evaluated before authentication.

Order: flag -> authentication -> per-agent limit -> bounded body read -> assignment
(``403`` before the credential is parsed or looked up) -> local parser -> manual-code
limit -> service. Limits are fail-closed: Redis unavailable -> ``503`` before any
database write (D2 of 01B).

Rule C5: no route declares a Pydantic body. FastAPI would otherwise answer a malformed
body with a ``422`` that copies the rejected input (QR token, manual code). Bodies are
read under a size bound and decoded by ``app.core.presence_request``; any failure gives
the fixed ``422 PRESENCE_CREDENTIAL_INVALID``. OpenAPI documents the expected bodies
through ``openapi_extra`` only.
"""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.dependencies import require_authenticated_user
from app.core.presence_constants import (
    PRESENCE_AGENT_BODY_MAX_BYTES,
    PRESENCE_AGENT_LIMIT_WINDOW_SECONDS,
    PRESENCE_MANUAL_CREDENTIAL_LIMIT_WINDOW_SECONDS,
)
from app.core.presence_feature import require_presence_validation_enabled
from app.core.presence_request import (
    AgentCredential,
    parse_confirmation_body,
    parse_resolve_body,
)
from app.core.rate_limit import enforce_rate_limit
from app.db.session import get_db
from app.models.user import User
from app.schemas.presence_agent import (
    CONFIRMATION_REQUEST_SCHEMA,
    RESOLVE_REQUEST_SCHEMA,
    AssignedCampaignResponse,
    ConfirmationResponse,
    OperationStatusResponse,
    ResolveResponse,
)
from app.services.presence_validation_service import (
    PresenceValidationService,
    credential_invalid,
)

router = APIRouter(
    prefix="/presence",
    tags=["presence"],
    dependencies=[Depends(require_presence_validation_enabled)],
)

#: Responses carry participant data or operation results: no intermediary may keep them.
_NO_STORE_HEADERS = {"Cache-Control": "no-store", "Pragma": "no-cache"}


async def _read_bounded_body(request: Request) -> bytes | None:
    """Raw body, or ``None`` beyond ``PRESENCE_AGENT_BODY_MAX_BYTES`` (rule C5).

    A declared length above the bound is refused without reading; a streamed body is
    abandoned as soon as it crosses the bound.
    """
    declared = request.headers.get("content-length")
    if declared is not None:
        # ``isascii``: ``"²".isdigit()`` is true but ``int("²")`` raises (headers are
        # latin-1). A malformed length is refused like an oversized one.
        if not (declared.isascii() and declared.isdigit()):
            return None
        if int(declared) > PRESENCE_AGENT_BODY_MAX_BYTES:
            return None
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > PRESENCE_AGENT_BODY_MAX_BYTES:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


async def _enforce_agent_limit(agent_user_id: uuid.UUID) -> None:
    await enforce_rate_limit(
        f"presence:agent:{agent_user_id}",
        limit=get_settings().presence_agent_limit_per_hour,
        window_seconds=PRESENCE_AGENT_LIMIT_WINDOW_SECONDS,
    )


async def _enforce_manual_limit(agent_user_id: uuid.UUID, credential: AgentCredential) -> None:
    if credential.type != "manual":
        return
    await enforce_rate_limit(
        f"presence:agent-manual:{agent_user_id}",
        limit=get_settings().presence_manual_credential_limit_per_10_min,
        window_seconds=PRESENCE_MANUAL_CREDENTIAL_LIMIT_WINDOW_SECONDS,
    )


@router.get("/campaigns/assigned", response_model=list[AssignedCampaignResponse])
async def list_assigned_campaigns(
    response: Response,
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> list[AssignedCampaignResponse]:
    agent_user_id = current_user.id
    response.headers.update(_NO_STORE_HEADERS)
    return await PresenceValidationService(session).assigned_campaigns(agent_user_id)


@router.post(
    "/campaigns/{campaign_id}/resolve",
    response_model=ResolveResponse,
    openapi_extra=RESOLVE_REQUEST_SCHEMA,
)
async def resolve_credential(
    campaign_id: uuid.UUID,
    request: Request,
    response: Response,
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> ResolveResponse:
    agent_user_id = current_user.id
    service = PresenceValidationService(session)
    await _enforce_agent_limit(agent_user_id)
    raw = await _read_bounded_body(request)
    await service.ensure_assigned(campaign_id, agent_user_id)
    credential = parse_resolve_body(raw) if raw is not None else None
    if credential is None:
        raise credential_invalid()
    await _enforce_manual_limit(agent_user_id, credential)
    response.headers.update(_NO_STORE_HEADERS)
    return await service.resolve(campaign_id, agent_user_id, credential)


@router.post(
    "/campaigns/{campaign_id}/confirmations",
    response_model=ConfirmationResponse,
    status_code=201,
    openapi_extra=CONFIRMATION_REQUEST_SCHEMA,
)
async def confirm_presence(
    campaign_id: uuid.UUID,
    request: Request,
    response: Response,
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> ConfirmationResponse:
    agent_user_id = current_user.id
    service = PresenceValidationService(session)
    await _enforce_agent_limit(agent_user_id)
    raw = await _read_bounded_body(request)
    await service.ensure_assigned(campaign_id, agent_user_id)
    body = parse_confirmation_body(raw) if raw is not None else None
    if body is None:
        raise credential_invalid()
    await _enforce_manual_limit(agent_user_id, body.credential)
    response.headers.update(_NO_STORE_HEADERS)
    status_code, result = await service.confirm(campaign_id, agent_user_id, body)
    response.status_code = status_code
    return result


@router.get(
    "/campaigns/{campaign_id}/operations/{client_operation_id}",
    response_model=OperationStatusResponse,
)
async def read_operation(
    campaign_id: uuid.UUID,
    client_operation_id: uuid.UUID,
    response: Response,
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> OperationStatusResponse:
    agent_user_id = current_user.id
    await _enforce_agent_limit(agent_user_id)
    response.headers.update(_NO_STORE_HEADERS)
    return await PresenceValidationService(session).operation_status(
        campaign_id, agent_user_id, client_operation_id
    )
