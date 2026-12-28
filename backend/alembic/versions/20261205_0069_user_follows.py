"""user_follows: citizen follow relation (CITIZEN-FOLLOW-01)

Revision ID: 20261205_0069
Revises: 20261126_0068

Additive migration: one new table, no existing table altered, no data moved.

- ``uq_user_follows_pair`` makes a relation unique and lets ``INSERT … ON CONFLICT
  DO NOTHING`` absorb concurrent or repeated follows; its leading column also serves
  lookups by follower.
- ``ck_user_follows_not_self`` forbids following oneself even if the service check
  were bypassed.
- Both foreign keys ``ON DELETE CASCADE``: relations disappear with a purged account.
  Nothing is purged during the deletion grace period (AUTH-02A).

Downgrade drops the table (and with it every relation): acceptable only before any
real data exists — after a production rollout it would be a destructive downgrade
requiring a backup and a validated window.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261205_0069"
down_revision: str | None = "20261126_0068"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "user_follows",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("follower_id", sa.Uuid(), nullable=False),
        sa.Column("followed_id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint("follower_id <> followed_id", name="ck_user_follows_not_self"),
        sa.ForeignKeyConstraint(["follower_id"], ["users.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["followed_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("follower_id", "followed_id", name="uq_user_follows_pair"),
    )
    op.create_index("ix_user_follows_followed_id", "user_follows", ["followed_id"])


def downgrade() -> None:
    # Dropping the table drops its index and constraints.
    op.drop_table("user_follows")
