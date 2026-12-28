"""event_interest_revisions + event_interest_protocol (PRD-EVENT-INTEREST-01)

Revision ID: 20261223_0070
Revises: 20261205_0069

Additive migration: two new tables, no existing table altered, no interest rewritten.

- ``event_interest_revisions``: no backfill, a pair without a row is at revision 0.
- ``event_interest_protocol``: one row, a random generation drawn here. Replaying the
  migration draws another one, as it must: the revisions restart at 0.

The write barrier (P3) is NOT here: ``alembic upgrade head`` runs before the new code
starts, so it would refuse the ``POST`` of the version still being served. See
``alembic/held/``.

Downgrade drops both tables. Old commands could then become valid again if the lot came
back WITHOUT this migration being replayed; once clients use the commands, going back to
the previous code must keep the tables (PRD §10.3).
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "20261223_0070"
down_revision: str | None = "20261205_0069"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "event_interest_revisions",
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("event_id", sa.Uuid(), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.CheckConstraint("revision >= 0", name="ck_event_interest_revisions_positive"),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["event_id"], ["local_events.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("user_id", "event_id"),
    )
    op.create_index(
        "ix_event_interest_revisions_event_id", "event_interest_revisions", ["event_id"]
    )
    protocol = op.create_table(
        "event_interest_protocol",
        sa.Column("id", sa.SmallInteger(), autoincrement=False, nullable=False),
        sa.Column("generation", sa.Uuid(), nullable=False),
        sa.CheckConstraint("id = 1", name="ck_event_interest_protocol_single_row"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.bulk_insert(protocol, [{"id": 1, "generation": uuid.uuid4()}])


def downgrade() -> None:
    op.drop_table("event_interest_protocol")
    op.drop_table("event_interest_revisions")
