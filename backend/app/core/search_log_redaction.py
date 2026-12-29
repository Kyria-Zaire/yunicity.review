"""Searched text of event discovery kept out of the logs (EV-01).

The access log of uvicorn writes the whole address, and Sentry receives the query string.
``cursor`` is masked too: its fingerprint would let one guess a short text.

Out of reach: the logs of the hosting provider. Out of this lot: ``/search``.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING
from urllib.parse import unquote_plus, urlsplit

if TYPE_CHECKING:
    from sentry_sdk.types import Event, Hint

_PATHS = frozenset({"/api/v1/events", "/api/v1/events/days"})
_PRIVATE = frozenset({"q", "cursor"})
_MASK = "***"


def _is_discovery(path: str) -> bool:
    return path.rstrip("/") in _PATHS


def mask_event_search(target: str) -> str:
    """``target`` as received, still encoded: a ``&`` always separates two parameters."""
    path, separator, query = target.partition("?")
    if not separator or not _is_discovery(path):
        return target
    parts = []
    for part in query.split("&"):
        name, equals, _ = part.partition("=")
        parts.append(f"{name}={_MASK}" if equals and unquote_plus(name) in _PRIVATE else part)
    return f"{path}?{'&'.join(parts)}"


class _AccessLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(
                mask_event_search(arg) if isinstance(arg, str) else arg for arg in record.args
            )
        return True


def install_access_log_redaction() -> None:
    """Idempotent. On the logger, so that every handler receives the masked address."""
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(known, _AccessLogFilter) for known in access.filters):
        access.addFilter(_AccessLogFilter())


def scrub_sentry_request(event: Event) -> Event:
    """Everything after ``?`` goes: Sentry decodes it first, so a ``&`` typed in a search
    can no longer be told from a separator."""
    request = event.get("request")
    if request and request.get("query_string") and _is_discovery(
        urlsplit(str(request.get("url", ""))).path
    ):
        request["query_string"] = _MASK
    return event


def scrub_sentry_transaction(event: Event, hint: Hint) -> Event:
    """``before_send_transaction``: ``before_send`` does not see transactions."""
    del hint
    return scrub_sentry_request(event)
