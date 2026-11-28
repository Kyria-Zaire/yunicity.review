"""Pure decision rules of agent validation (PASSPORT-PRESENCE-01C, ADR § 4 and § 7).

Time-based rules take the PostgreSQL wall clock (``clock_timestamp()``) read in the same
statement as the row they judge: the caller never uses the application clock (D4 of
01B, pre-validated for 01C).
"""

from __future__ import annotations

import unicodedata
from datetime import datetime

from app.core.presence_constants import (
    PRESENCE_PASSPORT_MASK_PREFIX,
    PRESENCE_PASSPORT_MASK_VISIBLE_CHARS,
)


def is_within_window(opens_at: datetime, closes_at: datetime, now: datetime) -> bool:
    """``presence_opens_at <= now < presence_closes_at``: no implicit tolerance (B8)."""
    return opens_at <= now < closes_at


def is_expired(expires_at: datetime, now: datetime) -> bool:
    """Complement of the live predicate of 01B (``expires_at > clock_timestamp()``)."""
    return expires_at <= now


def _words(value: str) -> list[str]:
    """NFC words; ``str.split()`` also splits on Unicode spaces (no-break space…)."""
    return unicodedata.normalize("NFC", value).split()


def _comparable(value: str) -> str:
    """NFC, whitespace collapsed and stripped, case-insensitive (E6 final ruling)."""
    return unicodedata.normalize("NFC", " ".join(_words(value)).casefold())


def participant_display_name(profile_display_name: str | None, full_name: str) -> str | None:
    """Name shown to the agent (E6, final CTO ruling of 2026-11-28).

    1. The public display name, normalised, if it is not blank and differs from the
       normalised ``full_name`` (registration initialises it with the full name).
    2. Otherwise the first word of ``full_name`` when it has at least two words.
    3. Otherwise ``None``: ``full_name`` is never returned as such.
    """
    if profile_display_name is not None:
        public = " ".join(_words(profile_display_name))
        if public and _comparable(public) != _comparable(full_name):
            return public
    words = _words(full_name)
    return words[0] if len(words) >= 2 else None


def participant_initial(full_name: str) -> str | None:
    """Initial of the last word, only when ``full_name`` has at least two words (E6).

    Depends on ``full_name`` only: also returned alongside a public display name.
    """
    words = _words(full_name)
    if len(words) < 2:
        return None
    return words[-1][0].upper()


def mask_passport_number(passport_number: str) -> str | None:
    """``"•••• " + last four characters``; ``None`` below four characters (E6)."""
    number = passport_number.strip()
    if len(number) < PRESENCE_PASSPORT_MASK_VISIBLE_CHARS:
        return None
    return f"{PRESENCE_PASSPORT_MASK_PREFIX}{number[-PRESENCE_PASSPORT_MASK_VISIBLE_CHARS:]}"
