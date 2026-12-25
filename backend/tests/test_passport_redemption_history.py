"""PASSPORT-HISTORY-REDEMPTIONS-01 — ``GET /api/v1/passport/me/redemptions``.

Fictitious data only. Covers: isolation between citizens on every page (cursor included),
the four-field response, ``completed`` rows of every channel and no other status,
deterministic pagination (ties and undated rows), cursor validation, current titles of
renamed or archived offers, and the absence of any side effect of the read.
"""

from __future__ import annotations

import base64
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from app.core.passport_constants import (
    OfferRedemptionStatus,
    PartnerOfferStatus,
    PartnerOfferType,
    PassportStatus,
)
from app.core.passport_redemption_cursor import encode_passport_redemption_cursor
from app.db.session import get_engine
from app.models.organization import Organization
from app.models.passport import (
    PartnerOffer,
    Passport,
    PassportOfferRedemption,
    PassportStamp,
)
from app.models.yuni_wallet import YuniTransaction
from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.conftest_passport import (
    activate_passport,
    auth_header,
    create_verified_org_with_offer,
    partner_redeem,
    register_partner_for_org,
    register_user,
)

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]

URL = "/api/v1/passport/me/redemptions"
ITEM_FIELDS = {"id", "redeemed_at", "offer_title", "partner_name"}
BASE = datetime(2026, 11, 1, 12, 0, tzinfo=UTC)
SCAN_AUDIT: dict[str, Any] = {
    "audit": {
        "event": "redemption_success",
        "redeemed_by_user_id": "11111111-1111-1111-1111-111111111111",
        "organization_id": "22222222-2222-2222-2222-222222222222",
        "client_ip": "203.0.113.77",
        "at": "2026-11-01T12:00:00+00:00",
    }
}


def _factory() -> async_sessionmaker[AsyncSession]:
    engine = get_engine()
    assert engine is not None
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def _citizen(client: AsyncClient, suffix: str) -> tuple[str, uuid.UUID]:
    token, _, passport_id = await _citizen_with_user(client, suffix)
    return token, passport_id


async def _citizen_with_user(client: AsyncClient, suffix: str) -> tuple[str, str, uuid.UUID]:
    data = await register_user(client, suffix=f"-hist-{suffix}")
    passport = await activate_passport(client, data["access_token"])
    return data["access_token"], data["user"]["id"], uuid.UUID(passport["id"])


async def _org(session: AsyncSession, suffix: str) -> Organization:
    org, _ = await create_verified_org_with_offer(
        session, slug_suffix=f"hist-{suffix}", offer_title=f"Amorce {suffix}"
    )
    return org


async def _add_redemption(
    session: AsyncSession,
    *,
    org: Organization,
    passport_id: uuid.UUID,
    title: str,
    redeemed_at: datetime | None,
    status: OfferRedemptionStatus = OfferRedemptionStatus.COMPLETED,
    metadata: dict[str, Any] | None = None,
    offer_status: PartnerOfferStatus = PartnerOfferStatus.PUBLISHED,
) -> tuple[uuid.UUID, uuid.UUID]:
    """One fictitious offer and its redemption row. Returns ``(redemption_id, offer_id)``."""
    offer = PartnerOffer(
        organization_id=org.id,
        title=title,
        description="Offre fictive",
        offer_type=PartnerOfferType.DRINK,
        status=offer_status,
        is_active=offer_status == PartnerOfferStatus.PUBLISHED,
    )
    session.add(offer)
    await session.flush()
    redemption = PassportOfferRedemption(
        passport_id=passport_id,
        partner_offer_id=offer.id,
        status=status,
        redeemed_at=redeemed_at,
        metadata_=metadata if metadata is not None else {},
    )
    session.add(redemption)
    await session.flush()
    return redemption.id, offer.id


def _expected_order(rows: list[tuple[uuid.UUID, datetime | None]]) -> list[uuid.UUID]:
    """``redeemed_at DESC NULLS LAST, id DESC`` (PostgreSQL ``uuid`` order = integer order)."""
    dated = sorted(
        (r for r in rows if r[1] is not None),
        key=lambda r: (r[1], r[0].int),
        reverse=True,
    )
    undated = sorted((r for r in rows if r[1] is None), key=lambda r: r[0].int, reverse=True)
    return [r[0] for r in dated] + [r[0] for r in undated]


async def _get(client: AsyncClient, token: str, **params: Any) -> Any:
    return await client.get(URL, params=params, headers=auth_header(token))


async def _all_pages(client: AsyncClient, token: str, *, limit: int) -> list[list[dict[str, Any]]]:
    pages: list[list[dict[str, Any]]] = []
    cursor: str | None = None
    for _ in range(50):
        params: dict[str, Any] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        response = await _get(client, token, **params)
        assert response.status_code == 200, response.text
        body = response.json()
        pages.append(body["items"])
        cursor = body["next_cursor"]
        if cursor is None:
            return pages
    raise AssertionError("pagination did not terminate")


async def test_requires_authentication(auth_client: AsyncClient) -> None:
    response = await auth_client.get(URL)
    assert response.status_code == 401


@pytest.mark.parametrize("status", [PassportStatus.SUSPENDED, PassportStatus.REVOKED])
async def test_an_inactive_passport_returns_404_and_shows_nothing(
    auth_client: AsyncClient, status: PassportStatus
) -> None:
    # Registration activates the Passport automatically (auth_service._ensure_passport_active):
    # the "no active Passport" case is reached by deactivating it.
    token, passport_id = await _citizen(auth_client, f"inactive-{status.value}")
    async with _factory()() as session:
        org = await _org(session, f"inactive-{status.value}")
        await _add_redemption(
            session, org=org, passport_id=passport_id, title="Cachée", redeemed_at=BASE
        )
        await session.execute(
            update(Passport).where(Passport.id == passport_id).values(status=status.value)
        )
        await session.commit()

    response = await _get(auth_client, token)
    assert response.status_code == 404
    assert response.json()["code"] == "PASSPORT_NOT_ACTIVE"
    assert "Cachée" not in response.text


async def test_lists_completed_rows_of_every_channel_and_nothing_else(
    auth_client: AsyncClient,
) -> None:
    token_a, passport_a = await _citizen(auth_client, "a1")
    token_b, passport_b = await _citizen(auth_client, "b1")
    async with _factory()() as session:
        org = await _org(session, "canaux")
        scan_id, _ = await _add_redemption(
            session,
            org=org,
            passport_id=passport_a,
            title="Scan",
            redeemed_at=BASE + timedelta(hours=3),
            metadata=SCAN_AUDIT,
        )
        self_id, _ = await _add_redemption(
            session, org=org, passport_id=passport_a, title="Ancien canal self", redeemed_at=BASE
        )
        unknown_id, _ = await _add_redemption(
            session,
            org=org,
            passport_id=passport_a,
            title="Canal inconnu",
            redeemed_at=BASE + timedelta(hours=1),
            metadata={"audit": {"note": "legacy"}},
        )
        for status in (
            OfferRedemptionStatus.PENDING,
            OfferRedemptionStatus.CANCELLED,
            OfferRedemptionStatus.FAILED,
        ):
            await _add_redemption(
                session,
                org=org,
                passport_id=passport_a,
                title=f"Statut {status.value}",
                redeemed_at=BASE + timedelta(hours=5),
                status=status,
            )
        b_id, _ = await _add_redemption(
            session, org=org, passport_id=passport_b, title="Ligne de B", redeemed_at=BASE
        )
        await session.commit()

    response = await _get(auth_client, token_a)
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"items", "next_cursor"}
    assert body["next_cursor"] is None
    assert [item["id"] for item in body["items"]] == [str(scan_id), str(unknown_id), str(self_id)]
    for item in body["items"]:
        assert set(item) == ITEM_FIELDS
        assert item["partner_name"] == "Partner hist-canaux"
    assert [item["offer_title"] for item in body["items"]] == [
        "Scan",
        "Canal inconnu",
        "Ancien canal self",
    ]

    # Field names are already pinned by ITEM_FIELDS; check that no sensitive VALUE leaks.
    raw = response.text
    for forbidden in (
        "203.0.113.77",
        "11111111-1111-1111-1111-111111111111",
        "22222222-2222-2222-2222-222222222222",
        "redemption_success",
        str(passport_a),
        str(b_id),
        "Ligne de B",
        "@example.com",
    ):
        assert forbidden not in raw, forbidden

    response_b = await _get(auth_client, token_b)
    assert [item["id"] for item in response_b.json()["items"]] == [str(b_id)]


async def test_foreign_query_parameters_are_ignored(auth_client: AsyncClient) -> None:
    token_a, passport_a = await _citizen(auth_client, "a2")
    _, user_b, passport_b = await _citizen_with_user(auth_client, "b2")
    async with _factory()() as session:
        org = await _org(session, "params")
        await _add_redemption(session, org=org, passport_id=passport_a, title="A", redeemed_at=BASE)
        await _add_redemption(session, org=org, passport_id=passport_b, title="B", redeemed_at=BASE)
        await session.commit()

    plain = (await _get(auth_client, token_a)).json()
    tampered = (
        await _get(
            auth_client,
            token_a,
            passport_id=str(passport_b),
            passport=str(passport_b),
            user_id=user_b,
        )
    ).json()
    assert tampered == plain
    assert [item["offer_title"] for item in plain["items"]] == ["A"]


async def test_pagination_is_deterministic_with_ties_and_undated_rows(
    auth_client: AsyncClient,
) -> None:
    token_a, passport_a = await _citizen(auth_client, "a3")
    token_b, passport_b = await _citizen(auth_client, "b3")
    rows_a: list[tuple[uuid.UUID, datetime | None]] = []
    ids_b: set[str] = set()
    dates: list[datetime | None] = [
        BASE + timedelta(days=2),
        BASE + timedelta(days=1),
        BASE + timedelta(days=1),  # tie
        BASE + timedelta(days=1),  # tie
        BASE,
        None,
        None,
    ]
    async with _factory()() as session:
        org = await _org(session, "pages")
        for index, date in enumerate(dates):
            rid, _ = await _add_redemption(
                session, org=org, passport_id=passport_a, title=f"A{index}", redeemed_at=date
            )
            rows_a.append((rid, date))
        # B shares the same dates, interleaved with A's rows in the global order.
        for index, date in enumerate(dates):
            rid, _ = await _add_redemption(
                session, org=org, passport_id=passport_b, title=f"B{index}", redeemed_at=date
            )
            ids_b.add(str(rid))
        await session.commit()

    expected = [str(rid) for rid in _expected_order(rows_a)]
    ids_a = set(expected)
    for limit in (1, 2, 3, 50):
        pages = await _all_pages(auth_client, token_a, limit=limit)
        for page in pages:
            assert len(page) <= limit
            page_ids = {item["id"] for item in page}
            assert page_ids <= ids_a
            assert not page_ids & ids_b
        flat = [item["id"] for page in pages for item in page]
        assert flat == expected, f"limit={limit}"

    undated = [item for page in await _all_pages(auth_client, token_a, limit=50) for item in page]
    assert [item["redeemed_at"] for item in undated[-2:]] == [None, None]


async def test_a_new_redemption_between_two_pages_does_not_shift_the_next_page(
    auth_client: AsyncClient,
) -> None:
    token, passport_id = await _citizen(auth_client, "a4")
    rows: list[tuple[uuid.UUID, datetime | None]] = []
    async with _factory()() as session:
        org = await _org(session, "shift")
        for index in range(5):
            rid, _ = await _add_redemption(
                session,
                org=org,
                passport_id=passport_id,
                title=f"S{index}",
                redeemed_at=BASE + timedelta(hours=index),
            )
            rows.append((rid, BASE + timedelta(hours=index)))
        await session.commit()
    expected = [str(rid) for rid in _expected_order(rows)]

    first = (await _get(auth_client, token, limit=2)).json()
    assert [item["id"] for item in first["items"]] == expected[:2]

    async with _factory()() as session:
        org = (
            await session.execute(
                select(Organization).where(Organization.slug == "partner-hist-shift")
            )
        ).scalar_one()
        await _add_redemption(
            session,
            org=org,
            passport_id=passport_id,
            title="Nouvelle",
            redeemed_at=BASE + timedelta(days=9),
        )
        await session.commit()

    second = (await _get(auth_client, token, limit=2, cursor=first["next_cursor"])).json()
    assert [item["id"] for item in second["items"]] == expected[2:4]


async def test_a_cursor_built_from_another_citizen_row_never_returns_their_rows(
    auth_client: AsyncClient,
) -> None:
    token_a, passport_a = await _citizen(auth_client, "a5")
    token_b, passport_b = await _citizen(auth_client, "b5")
    ids_a: set[str] = set()
    b_rows: list[tuple[uuid.UUID, datetime | None]] = []
    async with _factory()() as session:
        org = await _org(session, "foreign")
        for index in range(3):
            rid, _ = await _add_redemption(
                session,
                org=org,
                passport_id=passport_a,
                title=f"FA{index}",
                redeemed_at=BASE + timedelta(hours=index),
            )
            ids_a.add(str(rid))
        for index in range(3):
            date = BASE + timedelta(hours=10 + index) if index < 2 else None
            rid, _ = await _add_redemption(
                session, org=org, passport_id=passport_b, title=f"FB{index}", redeemed_at=date
            )
            b_rows.append((rid, date))
        await session.commit()

    for b_id, b_date in b_rows:
        forged = encode_passport_redemption_cursor(b_date, b_id)
        response = await _get(auth_client, token_a, cursor=forged, limit=50)
        assert response.status_code == 200, response.text
        returned = {item["id"] for item in response.json()["items"]}
        assert returned <= ids_a
        assert "FB" not in response.text

    # And the other way round: B with a cursor taken from A's own first page.
    first_a = (await _get(auth_client, token_a, limit=1)).json()
    response_b = await _get(auth_client, token_b, cursor=first_a["next_cursor"], limit=50)
    assert response_b.status_code == 200
    assert {item["id"] for item in response_b.json()["items"]} <= {str(r[0]) for r in b_rows}


def _raw_cursor(raw: str) -> str:
    return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii").rstrip("=")


_SOME_ID = "00000000-0000-0000-0000-000000000001"


@pytest.mark.parametrize(
    "cursor",
    [
        "!!!",
        _raw_cursor("not-a-cursor"),
        _raw_cursor(f"2026-11-01T12:00:00+00:00|{_SOME_ID}|extra"),
        _raw_cursor("2026-11-01T12:00:00+00:00|not-a-uuid"),
        _raw_cursor(f"yesterday|{_SOME_ID}"),
        # naive datetime: cannot be compared with the timezone-aware column
        _raw_cursor(f"2026-11-01T12:00:00|{_SOME_ID}"),
    ],
)
async def test_an_invalid_cursor_is_refused_with_400(auth_client: AsyncClient, cursor: str) -> None:
    token, _ = await _citizen(auth_client, f"cur-{uuid.uuid4().hex[:8]}")
    response = await _get(auth_client, token, cursor=cursor)
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "INVALID_CURSOR"


@pytest.mark.parametrize("limit", [0, 51, -1])
async def test_limit_out_of_bounds_is_refused(auth_client: AsyncClient, limit: int) -> None:
    token, _ = await _citizen(auth_client, f"lim-{uuid.uuid4().hex[:8]}")
    response = await _get(auth_client, token, limit=limit)
    assert response.status_code == 422


async def test_renamed_and_archived_offers_show_their_current_title(
    auth_client: AsyncClient,
) -> None:
    token, passport_id = await _citizen(auth_client, "a6")
    async with _factory()() as session:
        org = await _org(session, "rename")
        _, renamed_offer = await _add_redemption(
            session,
            org=org,
            passport_id=passport_id,
            title="Titre d'origine",
            redeemed_at=BASE + timedelta(hours=1),
        )
        await _add_redemption(
            session,
            org=org,
            passport_id=passport_id,
            title="Offre archivée",
            redeemed_at=BASE,
            offer_status=PartnerOfferStatus.ARCHIVED,
        )
        await session.execute(
            update(PartnerOffer)
            .where(PartnerOffer.id == renamed_offer)
            .values(title="Titre actuel")
        )
        await session.commit()

    body = (await _get(auth_client, token)).json()
    assert [item["offer_title"] for item in body["items"]] == ["Titre actuel", "Offre archivée"]
    assert "Titre d'origine" not in json.dumps(body)


async def _effect_counts(passport_id: uuid.UUID) -> tuple[int, int, int, int]:
    async with _factory()() as session:
        redemptions = await session.scalar(
            select(func.count()).select_from(PassportOfferRedemption)
        )
        stamps = await session.scalar(select(func.count()).select_from(PassportStamp))
        transactions = await session.scalar(select(func.count()).select_from(YuniTransaction))
        counter = await session.scalar(
            select(Passport.redemptions_count).where(Passport.id == passport_id)
        )
    return int(redemptions or 0), int(stamps or 0), int(transactions or 0), int(counter or 0)


async def test_a_real_partner_scan_is_listed_and_the_read_has_no_side_effect(
    auth_client: AsyncClient,
) -> None:
    data = await register_user(auth_client, suffix="-hist-scan")
    passport = await activate_passport(auth_client, data["access_token"])
    passport_id = uuid.UUID(passport["id"])
    async with _factory()() as session:
        org, offer = await create_verified_org_with_offer(
            session, slug_suffix="hist-scan", offer_title="Café offert (fictif)"
        )
        partner = await register_partner_for_org(
            auth_client, session, organization_id=org.id, suffix="-hist-scan"
        )
        offer_id = offer.id
        await session.commit()

    redeemed = await partner_redeem(
        auth_client,
        partner_token=partner["access_token"],
        citizen_token=data["access_token"],
        offer_id=offer_id,
    )
    assert redeemed.status_code == 200, redeemed.text

    before = await _effect_counts(passport_id)
    for _ in range(2):
        response = await _get(auth_client, data["access_token"])
        assert response.status_code == 200, response.text
    after = await _effect_counts(passport_id)
    assert after == before

    items = response.json()["items"]
    assert len(items) == 1
    assert items[0]["offer_title"] == "Café offert (fictif)"
    assert items[0]["partner_name"] == "Partner hist-scan"
    assert items[0]["redeemed_at"] is not None
    assert partner["user"]["id"] not in response.text
