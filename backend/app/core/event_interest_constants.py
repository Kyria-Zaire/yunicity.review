"""Event interest commands (PRD-EVENT-INTEREST-01).

Limits validated by Kyria on 2026-12-23 as hypotheses (D9): no usage data yet. ``PUT``
and ``DELETE`` share the write counter. No per-IP limit in this lot.
"""

from __future__ import annotations

EVENT_INTEREST_WRITE_LIMIT = 30
EVENT_INTEREST_WRITE_WINDOW_SECONDS = 600

EVENT_INTEREST_READ_LIMIT = 120
EVENT_INTEREST_READ_WINDOW_SECONDS = 60

#: Largest value of the ``bigint`` column: beyond it, a command is malformed (422).
EVENT_INTEREST_REVISION_MAX = 2**63 - 1

EVENT_INTEREST_NO_STORE = {"Cache-Control": "private, no-store"}
