"""Citizen follow API contract (CITIZEN-FOLLOW-01)."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict


class FollowStateResponse(BaseModel):
    """State of the relation for the signed-in citizen only — never a count or a list."""

    model_config = ConfigDict(extra="forbid")

    following: bool
