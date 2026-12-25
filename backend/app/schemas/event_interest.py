"""Event interest API contract (PRD-EVENT-INTEREST-01)."""

from __future__ import annotations

import uuid

from pydantic import BaseModel, ConfigDict


class EventInterestStateResponse(BaseModel):
    """``generation`` is opaque: clients compare it for equality only, and compare
    revisions only within the same generation."""

    model_config = ConfigDict(extra="forbid")

    event_id: uuid.UUID
    interested: bool
    interest_count: int
    revision: int
    generation: uuid.UUID
