"""Criteria of event discovery (EV-01): cleaned once, then filtered AND announced.

``applied`` is built from the same object as the SQL filters, so that an answer cannot
announce a filter that was not executed.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import date

from app.core.errors import AppError
from app.core.event_discovery_constants import (
    EVENT_DISCOVERY_LAST_DATE,
    EVENT_DISCOVERY_QUERY_MAX,
    EVENT_DISCOVERY_QUERY_MIN,
)

#: ``\s`` without the control characters that Python counts as spaces.
_SPACES = re.compile(r"(?:[^\S\x1c-\x1f\x85]|\ufeff)+")
#: ``date.fromisoformat`` alone also accepts ``20270105``.
_ISO_DAY = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")

FINGERPRINT_BYTES = 12


@dataclass(frozen=True)
class EventCriteria:
    """``None`` means that nothing is filtered, never that a filter was ignored."""

    city: str | None = None
    q: str | None = None
    date_from: date | None = None
    date_to: date | None = None
    organization_slug: str | None = None

    def fingerprint(self) -> bytes:
        """Same fingerprint, same list. The case of the city does not change the list."""
        parts = [
            None if self.city is None else self.city.lower(),
            self.q,
            None if self.date_from is None else self.date_from.isoformat(),
            None if self.date_to is None else self.date_to.isoformat(),
            self.organization_slug,
        ]
        return hashlib.sha256(json.dumps(parts).encode()).digest()[:FINGERPRINT_BYTES]


def is_blank(text: str | None) -> bool:
    return text is None or not _SPACES.sub("", text)


def clean_search(raw: str | None) -> str | None:
    if raw is None or is_blank(raw):
        return None
    if any(unicodedata.category(c) == "Cc" and not _SPACES.fullmatch(c) for c in raw):
        raise _invalid_search("La recherche contient un caractère non autorisé.")
    text = _SPACES.sub(" ", unicodedata.normalize("NFC", raw)).strip(" ")
    if not EVENT_DISCOVERY_QUERY_MIN <= len(text) <= EVENT_DISCOVERY_QUERY_MAX:
        raise _invalid_search(
            f"La recherche doit contenir de {EVENT_DISCOVERY_QUERY_MIN} à "
            f"{EVENT_DISCOVERY_QUERY_MAX} caractères."
        )
    if not any(c.isalnum() for c in text):
        raise _invalid_search("La recherche doit contenir une lettre ou un chiffre.")
    return text


def parse_period(date_from: str | None, date_to: str | None) -> tuple[date | None, date | None]:
    first, last = _parse_day(date_from), _parse_day(date_to)
    if first is not None and last is not None and last < first:
        raise _invalid_period("La date de fin précède la date de début.")
    return first, last


def clean_city(requested: str | None, account: str | None) -> str | None:
    """The requested city, otherwise the one of the account. Spaces alone remain a filter,
    which finds nothing."""
    city = requested or account
    return city.strip() if city else None


def clean_organization_slug(raw: str | None) -> str | None:
    return None if raw is None else raw.strip().lower()


def _parse_day(raw: str | None) -> date | None:
    if raw is None:
        return None
    invalid = _invalid_period("Date invalide. Format attendu : AAAA-MM-JJ.")
    if not _ISO_DAY.fullmatch(raw):
        raise invalid
    try:
        day = date.fromisoformat(raw)
    except ValueError:
        raise invalid from None
    if day > EVENT_DISCOVERY_LAST_DATE:
        raise invalid
    return day


def _invalid_search(detail: str) -> AppError:
    return AppError(status_code=400, code="INVALID_SEARCH", detail=detail)


def _invalid_period(detail: str) -> AppError:
    return AppError(status_code=400, code="INVALID_PERIOD", detail=detail)
