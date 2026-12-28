"""Used Passport offers of the authenticated citizen (PASSPORT-HISTORY-REDEMPTIONS-01).

The item is limited to four fields on purpose. The redemption ``metadata`` (partner
account, client IP), the Passport and offer identifiers, the status (always
``completed``) and the redemption channel are never exposed.
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict

PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_DEFAULT = 10
PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_MAX = 50
#: Generous bound for an opaque cursor (~110 characters in practice).
PASSPORT_REDEMPTION_HISTORY_CURSOR_MAX_LENGTH = 256


class PassportRedemptionHistoryItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: UUID
    #: ``None`` when the row carries no date: no substitute date is invented.
    redeemed_at: datetime | None
    #: Current title of the offer (no snapshot is stored at redemption time).
    offer_title: str
    #: Current name of the partner organization.
    partner_name: str


class PassportRedemptionHistoryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[PassportRedemptionHistoryItem]
    #: ``None`` on the last page. No total is returned.
    next_cursor: str | None
