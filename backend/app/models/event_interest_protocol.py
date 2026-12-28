"""Event interest protocol state (PRD-EVENT-INTEREST-01).

``event_interests`` stays the only source for who is interested. These two tables only
decide whether a command is still current.
"""

from __future__ import annotations

import uuid

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, SmallInteger, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class EventInterestRevision(Base):
    """Number of commands applied to one account/event pair; no row means 0.

    Personal data, kept after a withdrawal (D5): deleting the row would restart at 0 and
    make old commands valid again. Deliberately undated.
    """

    __tablename__ = "event_interest_revisions"
    __table_args__ = (
        CheckConstraint("revision >= 0", name="ck_event_interest_revisions_positive"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    event_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("local_events.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False)


class EventInterestProtocol(Base):
    """Single row: the generation every revision belongs to.

    Restored with the database like any other row: it only protects against commands
    issued before a restore if the operator renews it afterwards.
    """

    __tablename__ = "event_interest_protocol"
    __table_args__ = (CheckConstraint("id = 1", name="ck_event_interest_protocol_single_row"),)

    id: Mapped[int] = mapped_column(SmallInteger, primary_key=True, autoincrement=False)
    generation: Mapped[uuid.UUID] = mapped_column(Uuid, nullable=False)
