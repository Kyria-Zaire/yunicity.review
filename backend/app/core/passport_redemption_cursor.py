"""Pagination cursor of the citizen's used Passport offers (PASSPORT-HISTORY-REDEMPTIONS-01).

Order: ``redeemed_at DESC NULLS LAST, id DESC`` — a total order, so a page boundary is
always unambiguous. The cursor carries the last row's sort key only: it never names a
Passport or a user, and the query always re-applies the active Passport of the session.

Format (url-safe base64, no padding): ``"{redeemed_at ISO 8601}|{id}"``, or ``"|{id}"``
when the last row has no ``redeemed_at``.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from app.core.errors import AppError
from app.core.feed_cursor import _decode_segment, _encode_segment

RedemptionCursorKey = tuple[datetime | None, uuid.UUID]


def _invalid_cursor() -> AppError:
    return AppError(
        status_code=400,
        code="INVALID_CURSOR",
        detail="Curseur de pagination invalide.",
    )


def encode_passport_redemption_cursor(
    redeemed_at: datetime | None, redemption_id: uuid.UUID
) -> str:
    date_part = redeemed_at.isoformat() if redeemed_at is not None else ""
    return _encode_segment(f"{date_part}|{redemption_id}")


def decode_passport_redemption_cursor(cursor: str) -> RedemptionCursorKey:
    parts = _decode_segment(cursor).split("|")
    if len(parts) != 2:
        raise _invalid_cursor()
    date_raw, id_raw = parts
    try:
        redemption_id = uuid.UUID(id_raw)
        redeemed_at = datetime.fromisoformat(date_raw) if date_raw else None
    except (ValueError, TypeError) as exc:
        raise _invalid_cursor() from exc
    # A naive datetime cannot be compared with the timezone-aware column.
    if redeemed_at is not None and redeemed_at.tzinfo is None:
        raise _invalid_cursor()
    return redeemed_at, redemption_id
