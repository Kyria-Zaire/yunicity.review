"""PRD-EVENT-INTEREST-01 — switches, historical ``POST`` and rate limits.

The two switches are independent (D10). Absent, nothing can be written: commands closed,
``POST`` closed. Tests of an open ``POST`` run on the schema before the barrier.
"""

from __future__ import annotations

import uuid

import pytest
from app.core.config import Settings, get_settings
from app.core.event_interest_constants import (
    EVENT_INTEREST_READ_LIMIT,
    EVENT_INTEREST_READ_WINDOW_SECONDS,
    EVENT_INTEREST_WRITE_LIMIT,
    EVENT_INTEREST_WRITE_WINDOW_SECONDS,
)
from app.core.rate_limit import enforce_rate_limit
from app.integrations.redis import close_redis, init_redis
from httpx import AsyncClient, Response

from tests.conftest_event_interest import (
    InterestApi,
    NewInterest,
    SetFlags,
    Stored,
    execute,
    new_citizen,
    scalar,
)

pytestmark = pytest.mark.integration

NO_STORE = "private, no-store"


def _refusal(response: Response) -> tuple[int, str]:
    return response.status_code, response.json()["code"]


async def _all_commands(api: InterestApi, revision: int = 0) -> list[Response]:
    return [await api.get(), await api.put(revision), await api.delete(revision)]


# --- Switches ----------------------------------------------------------------------


@pytest.mark.unit
def test_switches_default_to_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("EVENT_INTEREST_COMMANDS_ENABLED", raising=False)
    monkeypatch.delenv("EVENT_INTEREST_TOGGLE_CLOSED", raising=False)
    settings = Settings(_env_file=None)
    assert settings.event_interest_commands_enabled is False
    assert settings.event_interest_toggle_closed is True


async def test_unset_switches_let_nothing_be_written(
    new_interest: NewInterest, set_flags: SetFlags
) -> None:
    api = await new_interest()
    set_flags(commands=None, toggle_closed=None)
    for response in await _all_commands(api):
        assert _refusal(response) == (503, "EVENT_INTEREST_NOT_ENABLED")
        assert response.headers["cache-control"] == NO_STORE
    assert _refusal(await api.post()) == (405, "EVENT_INTEREST_TOGGLE_RETIRED")
    assert await api.stored() == Stored(False, None)


async def test_closed_commands_answer_before_session_quota_and_database(
    new_interest: NewInterest, set_flags: SetFlags, interest_client: AsyncClient
) -> None:
    api = await new_interest()
    set_flags(commands=False, toggle_closed=True)
    await close_redis()
    for method in ("GET", "PUT", "DELETE"):
        response = await interest_client.request(method, f"/api/v1/events/{uuid.uuid4()}/interest")
        assert _refusal(response) == (503, "EVENT_INTEREST_NOT_ENABLED")
    assert await api.stored() == Stored(False, None)


async def test_missing_generation_keeps_commands_closed_but_not_the_post(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    api = await new_interest()
    set_flags(commands=True, toggle_closed=False)
    await execute("DELETE FROM event_interest_protocol")
    try:
        for response in await _all_commands(api):
            assert _refusal(response) == (503, "EVENT_INTEREST_NOT_ENABLED")
        assert await api.stored() == Stored(False, None)
        assert (await api.post()).status_code == 200
    finally:
        await execute(
            "INSERT INTO event_interest_protocol (id, generation) VALUES (1, :g)",
            g=uuid.UUID(api.generation),
        )


# --- Historical POST ---------------------------------------------------------------


async def test_open_post_keeps_its_exact_contract_and_advances_the_revision(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    """T22 and R3."""
    api = await new_interest()
    set_flags(commands=False, toggle_closed=False)
    first, second = await api.post(), await api.post()
    assert (first.status_code, second.status_code) == (200, 200)
    assert first.json() == {
        "event_id": str(api.event_id),
        "interested": True,
        "interest_count": 1,
    }
    assert second.json() == {
        "event_id": str(api.event_id),
        "interested": False,
        "interest_count": 0,
    }
    assert await api.stored() == Stored(False, 2)


async def test_post_works_on_an_interest_older_than_the_revisions(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    api = await new_interest()
    set_flags(commands=True, toggle_closed=False)
    await execute(
        "INSERT INTO event_interests (id, user_id, event_id) VALUES (:id, :u, :e)",
        id=uuid.uuid4(),
        u=api.citizen.user_id,
        e=api.event_id,
    )
    before = (await api.get()).json()
    assert (before["interested"], before["revision"]) == (True, 0)
    assert (await api.post()).json()["interested"] is False
    assert await api.stored() == Stored(False, 1)


async def test_post_between_a_read_and_a_put_invalidates_the_put(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    """T10."""
    api = await new_interest()
    set_flags(commands=True, toggle_closed=False)
    revision = (await api.get()).json()["revision"]
    await api.post()
    refused = await api.put(revision)
    assert (refused.status_code, refused.json()["interested"]) == (409, True)


async def test_known_limit_a_late_open_post_still_inverts(
    new_interest: NewInterest, set_flags: SetFlags, without_barrier: None
) -> None:
    """T11: the documented limit that makes closing the ``POST`` mandatory (D7)."""
    api = await new_interest()
    set_flags(commands=True, toggle_closed=False)
    await api.delete(0)
    after_delete = await api.post()
    assert (after_delete.status_code, after_delete.json()["interested"]) == (200, True)
    await api.put(2)
    after_put = await api.post()
    assert (after_put.status_code, after_put.json()["interested"]) == (200, False)


@pytest.mark.parametrize("commands", [True, False])
async def test_closed_post_refuses_everyone_and_writes_nothing(
    new_interest: NewInterest,
    set_flags: SetFlags,
    interest_client: AsyncClient,
    commands: bool,
) -> None:
    """N1: valid, invalid or missing session, same refusal. ``commands=False`` is the
    refuge state: no interest can be written at all."""
    api = await new_interest()
    await api.put(0)
    set_flags(commands=commands, toggle_closed=True)
    for headers in (api.citizen.headers, {"Authorization": "Bearer expired"}, {}):
        response = await interest_client.post(api.url, headers=headers)
        assert response.status_code == 405
        assert response.json() == {
            "detail": (
                "Cette version n'est plus à jour. Rechargez la page pour modifier votre choix."
            ),
            "code": "EVENT_INTEREST_TOGGLE_RETIRED",
            "errors": [],
        }
        assert response.headers["allow"] == "GET, PUT, DELETE"
        assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == Stored(True, 1)


# --- Rate limits (D9, P6, P8) --------------------------------------------------------


async def test_put_and_delete_share_the_write_quota(new_interest: NewInterest) -> None:
    api = await new_interest()
    # Conflicts count too: revision 0 only succeeds once.
    for attempt in range(EVENT_INTEREST_WRITE_LIMIT):
        response = await (api.put(0) if attempt % 2 else api.delete(0))
        assert response.status_code in (200, 409)
    before = await api.stored()
    for response in (await api.put(1), await api.delete(1)):
        assert _refusal(response) == (429, "RATE_LIMITED")
        assert 0 < int(response.headers["retry-after"]) <= EVENT_INTEREST_WRITE_WINDOW_SECONDS
        assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == before
    assert (await api.get()).status_code == 200
    assert (await api.as_citizen(await new_citizen()).put(0)).status_code == 200


async def test_reads_have_their_own_quota(new_interest: NewInterest) -> None:
    api = await new_interest()
    for _ in range(EVENT_INTEREST_READ_LIMIT):
        assert (await api.get()).status_code == 200
    refused = await api.get()
    assert _refusal(refused) == (429, "RATE_LIMITED")
    assert 0 < int(refused.headers["retry-after"]) <= EVENT_INTEREST_READ_WINDOW_SECONDS
    assert (await api.put(0)).status_code == 200


@pytest.mark.parametrize("redis_state", ["down", "not_configured"])
async def test_without_a_limiter_only_the_commands_are_refused(
    new_interest: NewInterest,
    set_flags: SetFlags,
    interest_client: AsyncClient,
    without_barrier: None,
    redis_state: str,
) -> None:
    api = await new_interest()
    await api.put(0)
    await close_redis()
    if redis_state == "down":
        # Nothing listens on port 1: connection refused.
        await init_redis(get_settings().model_copy(update={"redis_url": "redis://127.0.0.1:1/0"}))
    for response in await _all_commands(api, 1):
        assert _refusal(response) == (503, "EVENT_INTEREST_LIMITER_UNAVAILABLE")
        assert "retry-after" not in response.headers
        assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == Stored(True, 1)

    # Other event reads and the historical POST do not depend on Redis.
    for path in (f"/api/v1/events/{api.event_id}", "/api/v1/events", "/api/v1/events/me/saved"):
        assert (await interest_client.get(path, headers=api.citizen.headers)).status_code == 200
    set_flags(commands=True, toggle_closed=False)
    assert (await api.post()).status_code == 200


async def test_shared_limiter_is_still_a_no_op_without_redis(interest_client: AsyncClient) -> None:
    """P8 only concerns the interest commands."""
    await close_redis()
    for _ in range(3):
        await enforce_rate_limit("event-interest-non-regression", 1, 60)


async def test_quota_refusal_comes_before_the_event_lookup(new_interest: NewInterest) -> None:
    api = await new_interest()
    for _ in range(EVENT_INTEREST_WRITE_LIMIT):
        await api.put(0)
    ghost = InterestApi(api._client, api.citizen, uuid.uuid4(), api.generation)
    assert _refusal(await ghost.put(0)) == (429, "RATE_LIMITED")
    assert await scalar("SELECT count(*) FROM local_events WHERE id = :e", e=ghost.event_id) == 0
