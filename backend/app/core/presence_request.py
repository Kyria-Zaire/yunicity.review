"""Local safe parser of agent request bodies (PASSPORT-PRESENCE-01C, CTO rule C5).

FastAPI 0.136.1 copies the rejected input into its automatic ``422`` responses, which
would echo a QR token or a manual code back. The agent routes therefore declare no
Pydantic body: the route reads the raw bytes under a size bound and this module decodes
and validates them.

Every failure collapses into ``None``; the caller answers ``422
PRESENCE_CREDENTIAL_INVALID`` with a fixed message. Nothing derived from the body (no
fragment, no type name, no position) ever leaves this module, and no exception carrying
the body is raised.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from typing import Literal

from app.core.presence_constants import (
    PRESENCE_AGENT_BODY_MAX_BYTES,
    PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH,
)

CredentialType = Literal["qr", "manual"]

_CREDENTIAL_KEYS = frozenset({"type", "value"})
_RESOLVE_KEYS = frozenset({"credential"})
_CONFIRM_KEYS = frozenset({"client_operation_id", "credential"})
_UUID_V4_TEXT_LENGTH = 36


@dataclass(frozen=True, slots=True)
class AgentCredential:
    """A credential as typed or scanned by the agent; the clear value is never shown."""

    type: CredentialType
    value: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class ConfirmationBody:
    client_operation_id: uuid.UUID
    credential: AgentCredential


def _reject_constant(_name: str) -> None:
    """``NaN`` and ``Infinity`` are not JSON: refuse them instead of decoding them."""
    raise ValueError


def _unique_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Refuse duplicate keys: two parsers could otherwise disagree on the credential."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _decode_object(raw: bytes) -> dict[str, object] | None:
    if len(raw) > PRESENCE_AGENT_BODY_MAX_BYTES:
        return None
    try:
        text = raw.decode("utf-8")
        decoded: object = json.loads(
            text, parse_constant=_reject_constant, object_pairs_hook=_unique_keys
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        # ``json.JSONDecodeError`` is a ``ValueError``. The exception is dropped here on
        # purpose: its message and attributes hold a fragment of the body.
        return None
    if not isinstance(decoded, dict):
        return None
    return decoded


def _credential(value: object) -> AgentCredential | None:
    if not isinstance(value, dict) or set(value) != _CREDENTIAL_KEYS:
        return None
    credential_type = value["type"]
    credential_value = value["value"]
    if credential_type not in ("qr", "manual"):
        return None
    if not isinstance(credential_value, str) or not credential_value:
        return None
    if len(credential_value) > PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH:
        return None
    return AgentCredential(
        type="qr" if credential_type == "qr" else "manual", value=credential_value
    )


def _uuid_v4(value: object) -> uuid.UUID | None:
    if not isinstance(value, str) or len(value) != _UUID_V4_TEXT_LENGTH:
        return None
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        return None
    if parsed.version != 4 or str(parsed) != value.lower():
        return None
    return parsed


def parse_resolve_body(raw: bytes) -> AgentCredential | None:
    """``{"credential": {"type": "qr" | "manual", "value": str}}`` and nothing else."""
    body = _decode_object(raw)
    if body is None or set(body) != _RESOLVE_KEYS:
        return None
    return _credential(body["credential"])


def parse_confirmation_body(raw: bytes) -> ConfirmationBody | None:
    """``{"client_operation_id": <uuid v4>, "credential": {...}}`` and nothing else."""
    body = _decode_object(raw)
    if body is None or set(body) != _CONFIRM_KEYS:
        return None
    operation_id = _uuid_v4(body["client_operation_id"])
    credential = _credential(body["credential"])
    if operation_id is None or credential is None:
        return None
    return ConfirmationBody(client_operation_id=operation_id, credential=credential)
