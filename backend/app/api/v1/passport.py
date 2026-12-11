"""Passport HTTP routes — MVP foundation (TICKET-303)."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Body, Depends, Query, Request
from fastapi import Response as FastAPIResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.dependencies import require_authenticated_user
from app.core.errors import AppError
from app.core.passport_constants import PARTNER_OFFER_TYPES, PartnerOfferType
from app.core.rate_limit import enforce_rate_limit
from app.db.session import get_db
from app.models.user import User
from app.schemas.partner_offer_public import PartnerOfferPublicListResponse
from app.schemas.passport import (
    PassportActivateRequest,
    PassportMeResponse,
    PassportStampListResponse,
    PassportTierListResponse,
)
from app.schemas.passport_redemption_history import (
    PASSPORT_REDEMPTION_HISTORY_CURSOR_MAX_LENGTH,
    PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_DEFAULT,
    PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_MAX,
    PassportRedemptionHistoryResponse,
)
from app.schemas.passport_stamp_claim import StampClaimRequest, StampClaimResponse
from app.schemas.scan import PassportQrResponse
from app.services.passport_service import PassportService
from app.services.passport_stamp_claim_service import PassportStampClaimService
from app.services.public_partner_offer_service import (
    PublicPartnerOfferService,
)


def _parse_offer_type(value: str | None) -> PartnerOfferType | None:
    if value is None:
        return None
    normalized = value.strip().lower()
    if normalized not in PARTNER_OFFER_TYPES:
        return None
    return PartnerOfferType(normalized)


router = APIRouter(prefix="/passport", tags=["passport"])


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    if request.client:
        return request.client.host
    return "unknown"


@router.get("/tiers", response_model=PassportTierListResponse)
async def list_passport_tiers(
    session: Annotated[AsyncSession, Depends(get_db)],
) -> PassportTierListResponse:
    return await PassportService(session).list_public_tiers()


@router.get("/me/qr", response_model=PassportQrResponse)
async def get_passport_qr(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> PassportQrResponse:
    return await PassportService(session).get_qr(current_user)


@router.get("/me/redemptions", response_model=PassportRedemptionHistoryResponse)
async def list_passport_redemptions(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
    limit: int = Query(
        default=PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_DEFAULT,
        ge=1,
        le=PASSPORT_REDEMPTION_HISTORY_PAGE_SIZE_MAX,
    ),
    cursor: str | None = Query(
        default=None,
        min_length=1,
        max_length=PASSPORT_REDEMPTION_HISTORY_CURSOR_MAX_LENGTH,
    ),
) -> PassportRedemptionHistoryResponse:
    """PASSPORT-HISTORY-REDEMPTIONS-01 — used offers of the caller's ACTIVE Passport.

    Read only. No parameter can target another user or Passport.
    """
    return await PassportService(session).list_redemptions(
        current_user, limit=limit, cursor=cursor
    )


@router.get("/me", response_model=PassportMeResponse)
async def get_passport_me(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> PassportMeResponse:
    return await PassportService(session).get_me(current_user)


@router.post("/activate", response_model=PassportMeResponse)
async def activate_passport(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
    payload: Annotated[PassportActivateRequest | None, Body()] = None,
) -> PassportMeResponse:
    return await PassportService(session).activate(
        current_user,
        payload or PassportActivateRequest(),
    )


@router.get("/stamps", response_model=PassportStampListResponse)
async def list_passport_stamps(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> PassportStampListResponse:
    return await PassportService(session).list_stamps(current_user)


@router.post("/stamps/claim", response_model=StampClaimResponse)
async def claim_passport_stamp(
    payload: StampClaimRequest,
    request: Request,
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
    response: FastAPIResponse,
) -> StampClaimResponse:
    await enforce_rate_limit(
        f"stamp:claim:{current_user.id}",
        limit=20,
        window_seconds=3600,
    )
    await enforce_rate_limit(
        f"stamp:claim:ip:{_client_ip(request)}",
        limit=60,
        window_seconds=3600,
    )
    result, created = await PassportStampClaimService(session).claim(current_user, payload.token)
    response.status_code = 201 if created else 200
    return result


@router.get("/offers", response_model=PartnerOfferPublicListResponse)
async def list_passport_offers(
    current_user: Annotated[User, Depends(require_authenticated_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
    city: str | None = Query(default=None, min_length=1, max_length=128),
    partner_slug: str | None = Query(default=None),
    featured: bool = Query(default=False),
    type: str | None = Query(default=None, alias="type"),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> PartnerOfferPublicListResponse:
    return await PublicPartnerOfferService(session).list_for_passport_user(
        current_user,
        city=city,
        partner_slug=partner_slug,
        featured_only=featured,
        offer_type=_parse_offer_type(type),
        limit=limit,
        offset=offset,
    )


@router.post(
    "/offers/{offer_id}/redeem",
    response_model=None,
    responses={
        403: {"description": "La consommation d'une offre exige une validation partenaire."}
    },
)
async def redeem_passport_offer(
    offer_id: uuid.UUID,
    current_user: Annotated[User, Depends(require_authenticated_user)],
) -> None:
    """PASSPORT-SELF-REDEEM-API-01 — décision produit (2026-11-05) : un citoyen ne
    consomme pas une offre seul. La validation passe par le scan partenaire
    (``/scan/resolve`` puis ``/scan/redeem``). Réponse identique quelle que soit
    l'offre : aucune lecture métier, aucune écriture.
    """
    raise AppError(
        status_code=403,
        code="OFFER_PARTNER_VALIDATION_REQUIRED",
        detail="Cette offre se valide chez le partenaire : présentez votre QR Passport.",
    )
