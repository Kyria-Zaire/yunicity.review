"""HELD — event_interests write barrier (PRD-EVENT-INTEREST-01, P3 option A)

Revision ID: 20261223_0071
Revises: 20261223_0070

NOT DEPLOYED. This directory is outside ``version_locations``: ``alembic upgrade head``
does not see this file, and only the tests load it. P3 is a candidate, not a decision.

Before moving it to ``alembic/versions/``, as a delivery of its own:

1. the historical ``POST`` is closed and served as such;
2. the rights of the real database account have been read (unknown to this day);
3. direct writers are adapted: ``app/db/seeds/qa_fixtures.py`` and
   ``tests/test_admin_local_events_api.py``;
4. explicit GO.

Fails after ``INSTALL_LOCK_TIMEOUT_MS`` without leaving anything behind.
"""

from collections.abc import Sequence

from alembic import op
from app.db import event_interest_barrier

revision: str = "20261223_0071"
down_revision: str | None = "20261223_0070"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    event_interest_barrier.install_barrier(op.get_bind())


def downgrade() -> None:
    event_interest_barrier.uninstall_barrier(op.get_bind())
