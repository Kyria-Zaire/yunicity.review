"""PRD-EVENT-INTEREST-01 — ``GET``/``PUT``/``DELETE`` contract and revision rules.

Names T1…T22 refer to the PRD (V3, §9).
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from app.core.config import get_settings
from app.core.local_event_constants import LocalEventModerationStatus
from app.core.security import create_access_token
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


def _state(response: Response) -> tuple[int, bool, int]:
    body = response.json()
    assert "interested" in body, response.text
    return response.status_code, body["interested"], body["revision"]


async def test_get_describes_an_untouched_pair_without_writing(new_interest: NewInterest) -> None:
    api = await new_interest()
    response = await api.get()
    assert response.status_code == 200, response.text
    assert response.json() == {
        "event_id": str(api.event_id),
        "interested": False,
        "interest_count": 0,
        "revision": 0,
        "generation": api.generation,
    }
    assert await api.stored() == Stored(False, None)


async def test_put_then_repeated_put_writes_once(new_interest: NewInterest) -> None:
    """T1."""
    api = await new_interest()
    first = await api.put(0)
    assert first.json() == {
        "event_id": str(api.event_id),
        "interested": True,
        "interest_count": 1,
        "revision": 1,
        "generation": api.generation,
    }
    second = await api.put(0)
    assert second.json() == {
        "detail": "Votre choix a changé entre-temps.",
        "code": "EVENT_INTEREST_REVISION_CONFLICT",
        "errors": [],
        "event_id": str(api.event_id),
        "interested": True,
        "interest_count": 1,
        "revision": 1,
        "generation": api.generation,
    }
    assert (first.status_code, second.status_code) == (200, 409)
    assert await api.stored() == Stored(True, 1)


@pytest.mark.parametrize("interested_first", [True, False])
async def test_repeated_delete_writes_once(
    new_interest: NewInterest, interested_first: bool
) -> None:
    """T2."""
    api = await new_interest()
    revision = 0
    if interested_first:
        assert _state(await api.put(0)) == (200, True, 1)
        revision = 1
    assert _state(await api.delete(revision)) == (200, False, revision + 1)
    assert _state(await api.delete(revision)) == (409, False, revision + 1)
    assert await api.stored() == Stored(False, revision + 1)


async def test_accepted_command_advances_even_without_a_change(new_interest: NewInterest) -> None:
    """T3."""
    api = await new_interest()
    assert _state(await api.delete(0)) == (200, False, 1)
    assert _state(await api.put(1)) == (200, True, 2)
    assert _state(await api.put(2)) == (200, True, 3)
    assert await api.stored() == Stored(True, 3)


async def test_late_put_cannot_undo_a_withdrawal(new_interest: NewInterest) -> None:
    """T4 (S1 and S6): the withdrawal here changes nothing, the add was never received."""
    api = await new_interest()
    assert _state(await api.delete(0)) == (200, False, 1)
    assert _state(await api.put(0)) == (409, False, 1)
    assert await api.stored() == Stored(False, 1)


async def test_late_delete_cannot_undo_an_add(new_interest: NewInterest) -> None:
    """T5."""
    api = await new_interest()
    assert _state(await api.put(0)) == (200, True, 1)
    assert _state(await api.delete(0)) == (409, True, 1)
    assert await api.stored() == Stored(True, 1)


async def test_revision_survives_a_withdrawal(new_interest: NewInterest) -> None:
    """T6."""
    api = await new_interest()
    await api.put(0)
    await api.delete(1)
    assert _state(await api.get()) == (200, False, 2)


async def test_revision_from_the_future_is_refused(new_interest: NewInterest) -> None:
    api = await new_interest()
    assert _state(await api.put(7)) == (409, False, 0)
    # The refused command leaves nothing behind, not even a revision row.
    assert await api.stored() == Stored(False, None)


@pytest.mark.parametrize("method", ["PUT", "DELETE"])
async def test_another_generation_is_refused_before_the_revision(
    new_interest: NewInterest, method: str
) -> None:
    api = await new_interest()
    await api.put(0)
    response = await api.command(method, 1, uuid.uuid4())
    assert _state(response) == (409, True, 1)
    assert response.json()["code"] == "EVENT_INTEREST_REVISION_CONFLICT"
    assert response.json()["generation"] == api.generation
    assert await api.stored() == Stored(True, 1)


async def test_commands_never_touch_another_account(new_interest: NewInterest) -> None:
    """T15: a command only acts on the account of its token, whatever the revision."""
    a = await new_interest()
    b = a.as_citizen(await new_citizen())
    await a.put(0)
    assert _state(await b.get()) == (200, False, 0)
    assert _state(await b.delete(0)) == (200, False, 1)
    assert await a.stored() == Stored(True, 1)
    assert await b.stored() == Stored(False, 1)


async def test_client_supplied_identity_is_ignored(
    new_interest: NewInterest, interest_client: AsyncClient
) -> None:
    a = await new_interest()
    b = await new_citizen()
    response = await interest_client.put(
        a.url,
        params={
            "expected_revision": 0,
            "expected_generation": a.generation,
            "user_id": str(b.user_id),
        },
        headers=a.citizen.headers,
    )
    assert response.status_code == 200
    assert await a.stored() == Stored(True, 1)
    assert await a.as_citizen(b).stored() == Stored(False, None)


async def test_count_covers_every_account(new_interest: NewInterest) -> None:
    """T20."""
    first = await new_interest()
    others = [first.as_citizen(await new_citizen()) for _ in range(3)]
    for api in (first, *others):
        await api.put(0)
    assert (await others[0].delete(1)).json()["interest_count"] == 3
    assert (await first.get()).json()["interest_count"] == 3
    assert (
        await scalar("SELECT count(*) FROM event_interests WHERE event_id = :e", e=first.event_id)
        == 3
    )


async def _suspend(api: InterestApi) -> None:
    await execute("UPDATE users SET is_active = false WHERE id = :u", u=api.citizen.user_id)


async def _ask_deletion(api: InterestApi) -> None:
    await execute(
        "UPDATE users SET deletion_requested_at = now() WHERE id = :u", u=api.citizen.user_id
    )


async def _cancel(api: InterestApi) -> None:
    await execute("UPDATE local_events SET is_cancelled = true WHERE id = :e", e=api.event_id)


async def _reject(api: InterestApi) -> None:
    await execute(
        "UPDATE local_events SET moderation_status = :s WHERE id = :e",
        s=LocalEventModerationStatus.REJECTED.value,
        e=api.event_id,
    )


@pytest.mark.parametrize(
    ("change", "status", "code"),
    [
        (_suspend, 403, "ACCOUNT_SUSPENDED"),
        (_ask_deletion, 403, "ACCOUNT_PENDING_DELETION"),
        (_cancel, 410, "EVENT_CANCELLED"),
        (_reject, 404, "EVENT_NOT_FOUND"),
    ],
)
async def test_refusals_write_nothing_and_are_never_cached(
    new_interest: NewInterest, change: object, status: int, code: str
) -> None:
    """T16 and T21."""
    api = await new_interest()
    await api.put(0)
    assert callable(change)
    await change(api)
    for response in (await api.get(), await api.put(1), await api.delete(1)):
        assert (response.status_code, response.json()["code"]) == (status, code)
        assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == Stored(True, 1)


async def test_session_is_required_and_refusals_are_never_cached(
    new_interest: NewInterest, interest_client: AsyncClient
) -> None:
    """T16 and T21."""
    api = await new_interest()
    params = {"expected_revision": "0", "expected_generation": api.generation}
    for headers in ({}, {"Authorization": "Bearer not-a-token"}):
        for method in ("GET", "PUT", "DELETE"):
            response = await interest_client.request(
                method, api.url, params=params, headers=headers
            )
            assert (response.status_code, response.json()["code"]) == (401, "UNAUTHORIZED")
            assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == Stored(False, None)


async def test_same_command_succeeds_with_a_renewed_token(
    new_interest: NewInterest, interest_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T14."""
    api = await new_interest()
    monkeypatch.setenv("ACCESS_TOKEN_EXPIRE_MINUTES", "-1")
    get_settings.cache_clear()
    expired = create_access_token(api.citizen.user_id)
    monkeypatch.delenv("ACCESS_TOKEN_EXPIRE_MINUTES")
    get_settings.cache_clear()
    params = {"expected_revision": "0", "expected_generation": api.generation}
    refused = await interest_client.put(
        api.url, params=params, headers={"Authorization": f"Bearer {expired}"}
    )
    assert refused.status_code == 401
    assert await api.stored() == Stored(False, None)
    assert _state(await api.put(0)) == (200, True, 1)


async def test_unknown_event_is_not_found(new_interest: NewInterest) -> None:
    api = await new_interest()
    ghost = InterestApi(api._client, api.citizen, uuid.uuid4(), api.generation)
    for response in (await ghost.get(), await ghost.put(0), await ghost.delete(0)):
        assert (response.status_code, response.json()["code"]) == (404, "EVENT_NOT_FOUND")


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"expected_revision": "0"},
        {"expected_generation": str(uuid.uuid4())},
        {"expected_revision": "-1", "expected_generation": str(uuid.uuid4())},
        {"expected_revision": "abc", "expected_generation": str(uuid.uuid4())},
        {"expected_revision": str(2**63), "expected_generation": str(uuid.uuid4())},
        {"expected_revision": "0", "expected_generation": "not-a-generation"},
    ],
)
async def test_malformed_commands_are_rejected(
    new_interest: NewInterest, interest_client: AsyncClient, params: dict[str, str]
) -> None:
    """T16 and T21."""
    api = await new_interest()
    for method in ("PUT", "DELETE"):
        response = await interest_client.request(
            method, api.url, params=params, headers=api.citizen.headers
        )
        assert response.status_code == 422, response.text
        assert response.headers["cache-control"] == NO_STORE
    assert await api.stored() == Stored(False, None)


async def test_success_and_conflict_are_never_cached(new_interest: NewInterest) -> None:
    """T21."""
    api = await new_interest()
    responses = [await api.get(), await api.put(0), await api.put(0), await api.delete(1)]
    assert [r.status_code for r in responses] == [200, 200, 409, 200]
    assert {r.headers["cache-control"] for r in responses} == {NO_STORE}


async def test_finished_event_still_accepts_commands(new_interest: NewInterest) -> None:
    """T17."""
    past = datetime.now(UTC) - timedelta(days=2)
    api = await new_interest(starts_at=past, ends_at=past + timedelta(hours=2))
    assert _state(await api.put(0)) == (200, True, 1)
    assert _state(await api.delete(1)) == (200, False, 2)
    assert _state(await api.get()) == (200, False, 2)


async def test_event_rejected_then_approved_keeps_its_revision(new_interest: NewInterest) -> None:
    """T18."""
    api = await new_interest()
    await api.put(0)
    await api.delete(1)
    await _reject(api)
    await execute(
        "UPDATE local_events SET moderation_status = :s WHERE id = :e",
        s=LocalEventModerationStatus.APPROVED.value,
        e=api.event_id,
    )
    assert _state(await api.put(1)) == (409, False, 2)


async def test_existing_readers_see_the_commands(
    new_interest: NewInterest, interest_client: AsyncClient
) -> None:
    api = await new_interest()
    await api.put(0)
    detail = await interest_client.get(
        f"/api/v1/events/{api.event_id}", headers=api.citizen.headers
    )
    assert (detail.json()["interested_by_me"], detail.json()["interest_count"]) == (True, 1)
    saved = await interest_client.get("/api/v1/events/me/saved", headers=api.citizen.headers)
    assert [item["id"] for item in saved.json()["items"]] == [str(api.event_id)]


async def test_no_log_line_names_the_event(
    new_interest: NewInterest,
    set_flags: SetFlags,
    without_barrier: None,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """PRD §7: every line already carries the account; the event must not join it."""
    api = await new_interest()
    set_flags(commands=True, toggle_closed=False)
    app_logger = logging.getLogger("app")
    disabled = [
        logger
        for name, logger in logging.Logger.manager.loggerDict.items()
        if name.startswith("app.") and isinstance(logger, logging.Logger) and logger.disabled
    ]
    # Alembic's ``fileConfig`` disables existing loggers: a silent logger proves nothing.
    for logger in disabled:
        logger.disabled = False
    try:
        with caplog.at_level(logging.DEBUG, logger=app_logger.name):
            for response in (await api.put(0), await api.put(0), await api.post()):
                assert response.status_code in (200, 409)
    finally:
        for logger in disabled:
            logger.disabled = True
    lines = [f"{record.getMessage()} {record.__dict__}" for record in caplog.records]
    assert not [
        line
        for record, line in zip(caplog.records, lines, strict=True)
        if record.name.startswith("app") and str(api.event_id) in line
    ]
