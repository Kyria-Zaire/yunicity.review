"""Citizen follow (CITIZEN-FOLLOW-01) — limits decided with Kyria on 2026-12-05.

Reads and writes are counted separately. Per-IP limits are twice the per-user ones,
as everywhere else (room for a few people behind one NAT). Fail-closed by default
(``core/rate_limit.py``): no limiter, no action.
"""

from __future__ import annotations

FOLLOW_WRITE_USER_LIMIT = 30
FOLLOW_WRITE_IP_LIMIT = 60
FOLLOW_WRITE_WINDOW_SECONDS = 600

FOLLOW_READ_USER_LIMIT = 120
FOLLOW_READ_IP_LIMIT = 240
FOLLOW_READ_WINDOW_SECONDS = 60
