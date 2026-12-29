"""local_events.discovery_vector (EV-01)

Revision ID: 20261229_0072
Revises: 20261223_0071

Additive: one column computed by PostgreSQL and its GIN index. No extension, no trigger;
``search_vector`` and ``/search`` are untouched.

REWRITES THE TABLE under an ACCESS EXCLUSIVE lock, held until the index is built: reads of
events wait. Gives up after ``LOCK_TIMEOUT`` if another transaction holds the table,
without leaving anything behind.

The previous code ignores the column. But an image WITHOUT this file cannot run ``alembic
upgrade head`` any more: a fallback image must contain it.
"""

from collections.abc import Sequence

from alembic import op

revision: str = "20261229_0072"
down_revision: str | None = "20261223_0071"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

LOCK_TIMEOUT = "5s"

#: Frozen copy of ``app.db.event_discovery_fts.DISCOVERY_VECTOR_SQL``.
_VECTOR = (
    r"to_tsvector('french'::regconfig, regexp_replace(regexp_replace(normalize("
    r"replace(replace(title || ' ' || coalesce(description, '') || ' ' || location_name, "
    r"'œ', 'oe'), 'Œ', 'OE'), NFD), "
    r"'[\u0300-\u036f]', '', 'g'), '[!-/:-@[-`{-~]+', ' ', 'g'))"
)


def upgrade() -> None:
    op.execute(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'")
    op.execute(
        "ALTER TABLE local_events ADD COLUMN discovery_vector tsvector "
        f"GENERATED ALWAYS AS ({_VECTOR}) STORED NOT NULL"
    )
    op.execute(
        "CREATE INDEX ix_local_events_discovery_vector "
        "ON local_events USING gin (discovery_vector)"
    )


def downgrade() -> None:
    op.execute(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'")
    op.execute("DROP INDEX ix_local_events_discovery_vector")
    op.execute("ALTER TABLE local_events DROP COLUMN discovery_vector")
