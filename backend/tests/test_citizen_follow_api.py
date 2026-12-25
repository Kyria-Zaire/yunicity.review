"""CITIZEN-FOLLOW-01 — suivi entre citoyens : contrat HTTP, règles et concurrence.

Comptes fictifs, base jetable ``yunicity_test_*`` (garde QA de ``conftest.py``).
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

import pytest
from app.core.follow_constants import FOLLOW_READ_USER_LIMIT, FOLLOW_WRITE_USER_LIMIT
from app.db.session import get_engine
from app.integrations.redis import get_redis_client
from app.models.user import User
from app.models.user_follow import UserFollow
from httpx import AsyncClient
from sqlalchemy import func, insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

pytestmark = [pytest.mark.integration, pytest.mark.asyncio]


@pytest.fixture(autouse=True)
async def _clear_rate_limits(auth_client: AsyncClient) -> AsyncIterator[None]:
    """Les inscriptions en série ne doivent pas consommer les compteurs testés ici."""
    redis = get_redis_client()
    if redis is not None:
        await redis.flushdb()
    yield


class Citizen:
    def __init__(self, user_id: uuid.UUID, username: str, token: str) -> None:
        self.user_id = user_id
        self.username = username
        self.token = token

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}


async def _citizen(
    client: AsyncClient,
    label: str,
    *,
    city: str = "Reims",
    visibility: str | None = None,
) -> Citizen:
    response = await client.post(
        "/api/v1/auth/register",
        json={
            "email": f"suivi-{label}@example.com",
            "password": "StrongPassword1!",
            "full_name": f"Citoyen Fictif {label}",
            "city": city,
        },
    )
    assert response.status_code == 201, response.text
    data: dict[str, Any] = response.json()
    token = data["access_token"]
    headers = {"Authorization": f"Bearer {token}"}
    if visibility is not None:
        patched = await client.patch(
            "/api/v1/profile/me", headers=headers, json={"visibility": visibility}
        )
        assert patched.status_code == 200, patched.text
    completed = await client.post(
        "/api/v1/profile/complete", headers=headers, json={"city": city, "interests": ["tech"]}
    )
    assert completed.status_code == 200, completed.text
    me = await client.get("/api/v1/profile/me", headers=headers)
    body = me.json()
    return Citizen(uuid.UUID(body["user_id"]), body["username"], token)


def _sessions() -> async_sessionmaker[AsyncSession]:
    engine = get_engine()
    assert engine is not None
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def _set_user(user_id: uuid.UUID, **fields: object) -> None:
    async with _sessions()() as session:
        user = await session.get(User, user_id)
        assert user is not None
        for name, value in fields.items():
            setattr(user, name, value)
        await session.commit()


async def _pairs(follower: Citizen, followed: Citizen) -> int:
    async with _sessions()() as session:
        count = await session.scalar(
            select(func.count())
            .select_from(UserFollow)
            .where(
                UserFollow.follower_id == follower.user_id,
                UserFollow.followed_id == followed.user_id,
            )
        )
        return int(count or 0)


def _url(username: str) -> str:
    return f"/api/v1/profile/{username}/follow"


# --- Session -----------------------------------------------------------------------


async def test_follow_routes_require_a_session(auth_client: AsyncClient) -> None:
    target = await _citizen(auth_client, "cible-anon")
    for method in ("GET", "PUT", "DELETE"):
        response = await auth_client.request(method, _url(target.username))
        assert response.status_code == 401, (method, response.text)


async def test_suspended_actor_cannot_read_or_write(auth_client: AsyncClient) -> None:
    actor = await _citizen(auth_client, "acteur-suspendu")
    target = await _citizen(auth_client, "cible-de-suspendu")
    await _set_user(actor.user_id, is_active=False)
    for method in ("GET", "PUT", "DELETE"):
        response = await auth_client.request(method, _url(target.username), headers=actor.headers)
        assert response.status_code == 403, (method, response.text)
        assert response.json()["code"] == "ACCOUNT_SUSPENDED"


# --- Suivre / ne plus suivre ---------------------------------------------------------


async def test_follow_persists_and_is_never_cached(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-persist")
    c = await _citizen(auth_client, "c-persist")

    before = await auth_client.get(_url(c.username), headers=a.headers)
    assert before.status_code == 200, before.text
    assert before.json() == {"following": False}
    assert before.headers["cache-control"] == "private, no-store"

    put = await auth_client.put(_url(c.username), headers=a.headers)
    assert put.status_code == 200, put.text
    assert put.json() == {"following": True}
    assert put.headers["cache-control"] == "private, no-store"

    # « Rechargement » : nouvelle requête, nouvel état lu en base.
    after = await auth_client.get(_url(c.username), headers=a.headers)
    assert after.json() == {"following": True}

    deleted = await auth_client.delete(_url(c.username), headers=a.headers)
    assert deleted.status_code == 200
    assert deleted.json() == {"following": False}
    assert deleted.headers["cache-control"] == "private, no-store"
    assert (await auth_client.get(_url(c.username), headers=a.headers)).json() == {
        "following": False
    }


async def test_writes_are_idempotent(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-idem")
    c = await _citizen(auth_client, "c-idem")

    for _ in range(3):
        response = await auth_client.put(_url(c.username), headers=a.headers)
        assert response.status_code == 200
        assert response.json() == {"following": True}
    assert await _pairs(a, c) == 1

    for _ in range(3):
        response = await auth_client.delete(_url(c.username), headers=a.headers)
        assert response.status_code == 200
        assert response.json() == {"following": False}
    assert await _pairs(a, c) == 0


async def test_concurrent_follows_create_a_single_relation(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-concurrent")
    c = await _citizen(auth_client, "c-concurrent")

    responses = await asyncio.gather(
        *(auth_client.put(_url(c.username), headers=a.headers) for _ in range(6))
    )
    assert [r.status_code for r in responses] == [200] * 6
    assert all(r.json() == {"following": True} for r in responses)
    assert await _pairs(a, c) == 1


async def test_follower_comes_from_the_session_only(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-session")
    b = await _citizen(auth_client, "b-session")
    c = await _citizen(auth_client, "c-session")

    # Un corps qui prétend désigner un autre suiveur est sans effet.
    response = await auth_client.request(
        "PUT",
        _url(c.username),
        headers=a.headers,
        json={"follower_id": str(b.user_id), "followed_id": str(a.user_id)},
    )
    assert response.status_code == 200, response.text
    assert await _pairs(a, c) == 1
    assert await _pairs(b, c) == 0
    assert await _pairs(c, a) == 0


async def test_state_is_isolated_between_accounts(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-iso")
    b = await _citizen(auth_client, "b-iso")
    c = await _citizen(auth_client, "c-iso")

    await auth_client.put(_url(c.username), headers=a.headers)
    assert (await auth_client.get(_url(c.username), headers=a.headers)).json() == {
        "following": True
    }
    assert (await auth_client.get(_url(c.username), headers=b.headers)).json() == {
        "following": False
    }
    # Le suivi n'est pas réciproque.
    assert (await auth_client.get(_url(a.username), headers=c.headers)).json() == {
        "following": False
    }


async def test_username_change_keeps_the_relation(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-rename")
    c = await _citizen(auth_client, "c-rename")
    await auth_client.put(_url(c.username), headers=a.headers)

    renamed = await auth_client.patch(
        "/api/v1/profile/me/username", headers=c.headers, json={"username": "suivi_renomme"}
    )
    assert renamed.status_code == 200, renamed.text

    assert (await auth_client.get(_url("suivi_renomme"), headers=a.headers)).json() == {
        "following": True
    }


# --- Soi-même --------------------------------------------------------------------------


async def test_self_follow_is_refused(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-self")

    for method in ("GET", "PUT"):
        response = await auth_client.request(method, _url(a.username), headers=a.headers)
        assert response.status_code == 422, (method, response.text)
        assert response.json()["code"] == "FOLLOW_SELF"

    deleted = await auth_client.delete(_url(a.username), headers=a.headers)
    assert deleted.status_code == 200
    assert deleted.json() == {"following": False}
    assert await _pairs(a, a) == 0


async def test_database_rejects_self_follow(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-self-db")
    async with _sessions()() as session:
        with pytest.raises(IntegrityError, match="ck_user_follows_not_self"):
            await session.execute(
                insert(UserFollow).values(
                    id=uuid.uuid4(), follower_id=a.user_id, followed_id=a.user_id
                )
            )
            await session.commit()


# --- Profils non visibles : 404 uniforme -----------------------------------------------


async def _not_found_bodies(client: AsyncClient, viewer: Citizen, username: str) -> list[Any]:
    bodies = []
    for method in ("GET", "PUT"):
        response = await client.request(method, _url(username), headers=viewer.headers)
        assert response.status_code == 404, (method, username, response.text)
        bodies.append(response.json())
    return bodies


async def test_unviewable_profiles_share_one_404(auth_client: AsyncClient) -> None:
    viewer = await _citizen(auth_client, "viewer-404", city="Paris")
    private = await _citizen(auth_client, "prive-404", visibility="private")
    city_only = await _citizen(auth_client, "ville-404", visibility="city_only")
    pending = await _citizen(auth_client, "suppression-404")
    await _set_user(pending.user_id, deletion_requested_at=datetime.now(UTC))

    reference = await _not_found_bodies(auth_client, viewer, "inconnu_absolu")
    for username in (private.username, city_only.username, pending.username):
        assert await _not_found_bodies(auth_client, viewer, username) == reference
    assert reference[0]["code"] == "PROFILE_NOT_FOUND"
    async with _sessions()() as session:
        assert await session.scalar(select(func.count()).select_from(UserFollow)) == 0


# --- Cibles suspendues ou en suppression -------------------------------------------------


async def test_suspended_target_cannot_be_newly_followed_but_can_be_left(
    auth_client: AsyncClient,
) -> None:
    a = await _citizen(auth_client, "a-cible-susp")
    b = await _citizen(auth_client, "b-cible-susp")
    c = await _citizen(auth_client, "c-cible-susp")
    await auth_client.put(_url(c.username), headers=a.headers)
    await _set_user(c.user_id, is_active=False)

    refused = await auth_client.put(_url(c.username), headers=b.headers)
    assert refused.status_code == 404
    assert (
        refused.json() == (await auth_client.put(_url("inconnu_absolu"), headers=b.headers)).json()
    )
    assert await _pairs(b, c) == 0

    # La relation existante est conservée et lisible par son seul suiveur…
    assert await _pairs(a, c) == 1
    assert (await auth_client.get(_url(c.username), headers=a.headers)).json() == {
        "following": True
    }
    # … et peut être retirée.
    left = await auth_client.delete(_url(c.username), headers=a.headers)
    assert left.json() == {"following": False}
    assert await _pairs(a, c) == 0


async def test_pending_deletion_target_can_be_left_without_disclosure(
    auth_client: AsyncClient,
) -> None:
    a = await _citizen(auth_client, "a-cible-del")
    c = await _citizen(auth_client, "c-cible-del")
    await auth_client.put(_url(c.username), headers=a.headers)
    await _set_user(c.user_id, deletion_requested_at=datetime.now(UTC))

    # Profil introuvable pour la lecture et le suivi…
    assert (await auth_client.get(_url(c.username), headers=a.headers)).status_code == 404
    assert (await auth_client.put(_url(c.username), headers=a.headers)).status_code == 404
    # … relation conservée pendant le délai de grâce …
    assert await _pairs(a, c) == 1

    # … et retrait possible, avec une réponse identique à celle d'une cible inconnue.
    left = await auth_client.delete(_url(c.username), headers=a.headers)
    unknown = await auth_client.delete(_url("inconnu_absolu"), headers=a.headers)
    malformed = await auth_client.delete(_url("x"), headers=a.headers)
    assert left.status_code == unknown.status_code == malformed.status_code == 200
    assert left.json() == unknown.json() == malformed.json() == {"following": False}
    assert await _pairs(a, c) == 0


# --- Aucun nouvel accès à l'audience « abonnés » ----------------------------------------


async def test_followers_audience_stays_closed_to_followers(auth_client: AsyncClient) -> None:
    a = await _citizen(auth_client, "a-audience")
    c = await _citizen(auth_client, "c-audience")
    created = await auth_client.post(
        "/api/v1/posts",
        headers=c.headers,
        json={"body": "Réservé aux abonnés (fictif)", "visibility": "followers"},
    )
    assert created.status_code == 201, created.text
    post_id = created.json()["id"]

    await auth_client.put(_url(c.username), headers=a.headers)
    assert await _pairs(a, c) == 1

    detail = await auth_client.get(f"/api/v1/posts/{post_id}", headers=a.headers)
    assert detail.status_code == 404, detail.text
    listing = await auth_client.get(f"/api/v1/profile/{c.username}/posts", headers=a.headers)
    assert listing.status_code == 200, listing.text
    assert post_id not in {item["id"] for item in listing.json()["items"]}


# --- Limites d'actions (lectures et écritures distinctes) --------------------------------


async def test_write_limit_is_shared_by_put_and_delete_and_spares_reads(
    auth_client: AsyncClient,
) -> None:
    if get_redis_client() is None:
        pytest.skip("Redis requis pour tester la limite d'actions")
    a = await _citizen(auth_client, "a-limite-w")
    c = await _citizen(auth_client, "c-limite-w")
    redis = get_redis_client()
    assert redis is not None
    await redis.flushdb()

    for index in range(FOLLOW_WRITE_USER_LIMIT):
        method = "PUT" if index % 2 == 0 else "DELETE"
        response = await auth_client.request(method, _url(c.username), headers=a.headers)
        assert response.status_code == 200, (index, response.text)

    blocked = await auth_client.put(_url(c.username), headers=a.headers)
    assert blocked.status_code == 429
    assert blocked.json()["code"] == "RATE_LIMITED"
    blocked_delete = await auth_client.delete(_url(c.username), headers=a.headers)
    assert blocked_delete.status_code == 429

    # Les lectures ont leur propre compteur.
    assert (await auth_client.get(_url(c.username), headers=a.headers)).status_code == 200


async def test_read_limit(auth_client: AsyncClient) -> None:
    if get_redis_client() is None:
        pytest.skip("Redis requis pour tester la limite d'actions")
    a = await _citizen(auth_client, "a-limite-r")
    c = await _citizen(auth_client, "c-limite-r")
    redis = get_redis_client()
    assert redis is not None
    await redis.flushdb()

    for index in range(FOLLOW_READ_USER_LIMIT):
        response = await auth_client.get(_url(c.username), headers=a.headers)
        assert response.status_code == 200, (index, response.text)
    blocked = await auth_client.get(_url(c.username), headers=a.headers)
    assert blocked.status_code == 429
    assert blocked.json()["code"] == "RATE_LIMITED"
    # Les écritures ont leur propre compteur.
    assert (await auth_client.put(_url(c.username), headers=a.headers)).status_code == 200
