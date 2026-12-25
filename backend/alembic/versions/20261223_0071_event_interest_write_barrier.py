"""event_interests write barrier (PRD-EVENT-INTEREST-01, P3 option A)

Revision ID: 20261223_0071
Revises: 20261223_0070

A DELIVERY OF ITS OWN: deployments run ``alembic upgrade head``, so delivering this file
installs the barrier. Before that:

1. the historical ``POST`` is closed and served as such;
2. the rights of the real database account have been read;
3. explicit GO.

From then on an image without this file cannot start: the fallback image must contain it.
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
