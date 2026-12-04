"""Read-only access to the used offers of one Passport (PASSPORT-HISTORY-REDEMPTIONS-01).

Every query is scoped by ``passport_id`` — supplied by the service from the active Passport
of the authenticated user, never by the client — and by ``status = completed``. This
module never writes.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.passport_constants import OfferRedemptionStatus
from app.core.passport_redemption_cursor import RedemptionCursorKey
from app.models.organization import Organization
from app.models.passport import PartnerOffer, PassportOfferRedemption


@dataclass(frozen=True, slots=True)
class PassportRedemptionHistoryRow:
    id: uuid.UUID
    redeemed_at: datetime | None
    offer_title: str
    partner_name: str


class PassportRedemptionHistoryRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def list_completed_page(
        self,
        passport_id: uuid.UUID,
        *,
        limit: int,
        after: RedemptionCursorKey | None,
    ) -> list[PassportRedemptionHistoryRow]:
        """Rows of ``passport_id`` strictly after ``after``.

        Order: ``redeemed_at DESC NULLS LAST, id DESC``.
        """
        redemption = PassportOfferRedemption
        stmt = (
            select(
                redemption.id,
                redemption.redeemed_at,
                PartnerOffer.title,
                Organization.name,
            )
            .join(PartnerOffer, PartnerOffer.id == redemption.partner_offer_id)
            .join(Organization, Organization.id == PartnerOffer.organization_id)
            .where(
                redemption.passport_id == passport_id,
                redemption.status == OfferRedemptionStatus.COMPLETED.value,
            )
        )
        if after is not None:
            after_date, after_id = after
            if after_date is None:
                # Already in the undated tail: only undated rows with a smaller id remain.
                stmt = stmt.where(redemption.redeemed_at.is_(None), redemption.id < after_id)
            else:
                stmt = stmt.where(
                    or_(
                        redemption.redeemed_at < after_date,
                        and_(redemption.redeemed_at == after_date, redemption.id < after_id),
                        redemption.redeemed_at.is_(None),
                    )
                )
        stmt = stmt.order_by(
            redemption.redeemed_at.desc().nulls_last(), redemption.id.desc()
        ).limit(limit)
        result = await self._session.execute(stmt)
        return [
            PassportRedemptionHistoryRow(
                id=row_id,
                redeemed_at=redeemed_at,
                offer_title=offer_title,
                partner_name=partner_name,
            )
            for row_id, redeemed_at, offer_title, partner_name in result.all()
        ]
