"""Cursor of event discovery (EV-01): where the reading stopped, and since when it lasts.

Opaque but not signed: it gives access to nothing, the visibility filters apply to every
page. A forged but coherent value names another place of the same public list.
"""

from __future__ import annotations

import base64
import binascii
import struct
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.core.errors import AppError
from app.core.event_discovery_constants import (
    EVENT_DISCOVERY_CURSOR_CLOCK_SKEW,
    EVENT_DISCOVERY_CURSOR_MAX_AGE,
)
from app.core.event_discovery_criteria import FINGERPRINT_BYTES, EventCriteria

_VERSION = 1
#: Version, ``as_of`` and ``starts_at`` in microseconds, id, fingerprint of the criteria.
_LAYOUT = struct.Struct(f">Bqq16s{FINGERPRINT_BYTES}s")
_LENGTH = -(-_LAYOUT.size * 4 // 3)
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


@dataclass(frozen=True)
class EventCursor:
    """``as_of`` is the time of the first page: it freezes who is still listed."""

    as_of: datetime
    starts_at: datetime
    event_id: uuid.UUID


def to_microseconds(at: datetime) -> int:
    """Exact, unlike ``timestamp()``: two starts may differ by one microsecond."""
    return (at - _EPOCH) // timedelta(microseconds=1)


def encode_cursor(cursor: EventCursor, criteria: EventCriteria) -> str:
    packed = _LAYOUT.pack(
        _VERSION,
        to_microseconds(cursor.as_of),
        to_microseconds(cursor.starts_at),
        cursor.event_id.bytes,
        criteria.fingerprint(),
    )
    return _to_text(packed)


def decode_cursor(value: str, criteria: EventCriteria, now: datetime) -> EventCursor:
    cursor, fingerprint = _read(value)
    if fingerprint != criteria.fingerprint():
        raise invalid_cursor("Les critères ont changé. Actualisez la liste.")
    age = now - cursor.as_of
    if age < -EVENT_DISCOVERY_CURSOR_CLOCK_SKEW:
        raise invalid_cursor()
    if age > EVENT_DISCOVERY_CURSOR_MAX_AGE:
        raise AppError(
            status_code=400,
            code="CURSOR_EXPIRED",
            detail="La liste a expiré. Actualisez-la.",
        )
    return cursor


def invalid_cursor(detail: str = "Position de lecture invalide. Actualisez la liste.") -> AppError:
    return AppError(status_code=400, code="INVALID_CURSOR", detail=detail)


def _read(value: str) -> tuple[EventCursor, bytes]:
    if len(value) != _LENGTH:
        raise invalid_cursor()
    try:
        packed = base64.b64decode(value + "=" * (-_LENGTH % 4), altchars=b"-_", validate=True)
        version, as_of, starts_at, event_id, fingerprint = _LAYOUT.unpack(packed)
        cursor = EventCursor(
            as_of=_EPOCH + timedelta(microseconds=as_of),
            starts_at=_EPOCH + timedelta(microseconds=starts_at),
            event_id=uuid.UUID(bytes=event_id),
        )
    except (binascii.Error, ValueError, struct.error, OverflowError):
        raise invalid_cursor() from None
    # The last character carries unused bits: only one spelling is accepted.
    if version != _VERSION or _to_text(packed) != value:
        raise invalid_cursor()
    return cursor, fingerprint


def _to_text(packed: bytes) -> str:
    return base64.urlsafe_b64encode(packed).rstrip(b"=").decode("ascii")
