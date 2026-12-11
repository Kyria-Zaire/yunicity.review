"""Response schemas of the agent presence routes (PASSPORT-PRESENCE-01C, PRD § 6).

Request bodies are NOT Pydantic models: they are read by ``app.core.presence_request``
(rule C5). ``RESOLVE_REQUEST_SCHEMA`` and ``CONFIRMATION_REQUEST_SCHEMA`` only document
the expected bodies in OpenAPI and are never used for validation.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

from app.core.presence_constants import (
    PRESENCE_AGENT_BODY_MAX_BYTES,
    PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH,
)

_CREDENTIAL_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["type", "value"],
    "properties": {
        "type": {"type": "string", "enum": ["qr", "manual"]},
        "value": {
            "type": "string",
            "minLength": 1,
            "maxLength": PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH,
            "description": "QR payload ``YNCP2:…`` or manual code ``XXXX-XXXX``.",
        },
    },
}


def _request_body(schema: dict[str, Any]) -> dict[str, Any]:
    return {
        "requestBody": {
            "required": True,
            "description": (
                f"Read by a local parser (at most {PRESENCE_AGENT_BODY_MAX_BYTES} bytes). "
                "Any malformed body gives 422 PRESENCE_CREDENTIAL_INVALID without echo."
            ),
            "content": {"application/json": {"schema": schema}},
        }
    }


RESOLVE_REQUEST_SCHEMA = _request_body(
    {
        "type": "object",
        "additionalProperties": False,
        "required": ["credential"],
        "properties": {"credential": _CREDENTIAL_SCHEMA},
    }
)

CONFIRMATION_REQUEST_SCHEMA = _request_body(
    {
        "type": "object",
        "additionalProperties": False,
        "required": ["client_operation_id", "credential"],
        "properties": {
            "client_operation_id": {"type": "string", "format": "uuid"},
            "credential": _CREDENTIAL_SCHEMA,
        },
    }
)


class AssignedCampaignResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID
    title: str
    city: str
    status: Literal["draft", "open", "closed"]
    presence_opens_at: datetime
    presence_closes_at: datetime
    is_test: bool


class ParticipantPreview(BaseModel):
    """Minimised preview (B6, E6): no e-mail, phone, birth date, full name or photo."""

    model_config = ConfigDict(extra="forbid")

    display_name: str | None
    initial: str | None
    passport_masked: str | None


class ResolveResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    participant: ParticipantPreview
    registration_status: Literal["confirmed", "cancelled", "none"]
    presence_status: Literal["none", "already_present"]
    eligible: bool
    reason_code: str | None


class ConfirmationResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation_id: uuid.UUID
    result: Literal["posted", "already_processed"]
    #: ``None`` only when replaying an operation whose presence was since deleted with
    #: the participant's account (``ON DELETE SET NULL`` keeps the audit row).
    presence_id: uuid.UUID | None
    validated_at: datetime
    replayed: bool


class OperationStatusResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation_id: uuid.UUID
    result: Literal["posted", "already_processed", "rejected"]
    reason_code: str | None
    presence_id: uuid.UUID | None
    recorded_at: datetime
