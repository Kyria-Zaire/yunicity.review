"""EV-01 — what leaves the server: cache, quota, logs, and the shape older clients read."""

from __future__ import annotations

import logging
import uuid
from datetime import timedelta
from typing import Any

import pytest
from app.core.config import get_settings
from app.core.event_discovery_constants import EVENT_DISCOVERY_RATE_LIMIT
from app.core.logging import configure_logging
from app.core.search_log_redaction import mask_event_search, scrub_sentry_transaction
from app.core.sentry_sql_scrubbing import scrub_sentry_event
from app.repositories.event_discovery_repository import EventDiscoveryRepository
from httpx import Response

from tests.conftest_event_discovery import (
    DAYS,
    EVENTS,
    HOUR,
    NOW,
    Discovery,
    Table,
    add_user,
    event_id,
    refusal,
    row,
)

LIMITED = (429, "RATE_LIMITED")

#: Read on ``faac5e10``, before this lot: every field an older client may use.
OLD_ENVELOPE = {"items", "total", "page", "page_size"}
OLD_ITEM = {
    "id", "organization_id", "title", "description", "event_type", "city", "district",
    "starts_at", "ends_at", "time_status", "effective_ends_at", "server_time", "timezone",
    "location_name", "address", "latitude", "longitude", "cover_image_url",
    "moderation_status", "is_cancelled", "interested_by_me", "interest_count",
    "organization", "neighborhood_summary", "created_at",
}  # fmt: skip


# --- C15: cache and accounts ---------------------------------------------------------------


@pytest.mark.integration
async def test_every_answer_forbids_storage(
    discovery: Discovery, table: Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _no_store(path: str, status: int, **params: Any) -> None:
        response = await discovery.get(path, **params)
        assert (response.status_code, response.headers["cache-control"]) == (status, "no-store")

    for path in (EVENTS, DAYS):
        await _no_store(path, 200)
        await _no_store(path, 200, q="jardin")
        await _no_store(path, 400, q="a")
        await _no_store(path, 422, city="\x00")
    await _no_store(EVENTS, 400, cursor="x")
    await _no_store(EVENTS, 422, page_size=0)

    async def _fail(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("unexpected")

    monkeypatch.setattr(EventDiscoveryRepository, "fetch_page", _fail)
    monkeypatch.setattr(EventDiscoveryRepository, "count_days", _fail)
    for path in (EVENTS, DAYS):
        await _no_store(path, 500)
        post = await discovery.client.post(path)
        assert (post.status_code, post.headers["cache-control"]) == (405, "no-store")


@pytest.mark.integration
async def test_accounts_never_see_the_interest_of_another(
    discovery: Discovery, table: Table
) -> None:
    await table.replace([row(n, NOW + n * HOUR) for n in (1, 2)])
    discovery.at(NOW)
    first, second = uuid.uuid4(), uuid.uuid4()
    headers = {
        user: await add_user(table.connection, user, city="Reims") for user in (first, second)
    }
    async with table.connection.transaction():
        await table.connection.execute(
            "SELECT set_config('yunicity.interest_writer', 'command_v1', true)"
        )
        await table.connection.execute(
            "INSERT INTO event_interests (id, user_id, event_id) VALUES ($1, $2, $3)",
            uuid.uuid4(),
            first,
            event_id(1),
        )

    async def _seen(who: uuid.UUID | None, **params: str) -> list[tuple[bool, int]]:
        response = await discovery.get(headers=headers[who] if who else None, **params)
        assert response.headers["cache-control"] == "no-store"
        return [(i["interested_by_me"], i["interest_count"]) for i in response.json()["items"]]

    # Interleaved on purpose: nothing may remain from the previous account.
    for params in ({}, {"q": "moment"}, {"date_from": "2027-01-04"}):
        for _ in range(2):
            assert await _seen(first, **params) == [(True, 1), (False, 0)]
            assert await _seen(second, **params) == [(False, 1), (False, 0)]
            assert await _seen(None, **params) == [(False, 1), (False, 0)]


# --- C12: one counter ----------------------------------------------------------------------


async def _spend(discovery: Discovery, count: int, headers: dict[str, str]) -> list[Response]:
    """Search, period, cursor and days, in turn: all on the same counter."""
    calls: list[tuple[str, dict[str, str]]] = [
        (EVENTS, {"q": "jardin"}),
        (EVENTS, {"date_from": "2027-01-05"}),
        (EVENTS, {"cursor": "refused-but-counted"}),
        (DAYS, {}),
        (EVENTS, {"q": "a"}),
        (EVENTS, {"date_to": ""}),
    ]
    return [
        await discovery.get(calls[n % 6][0], headers=headers, **calls[n % 6][1])
        for n in range(count)
    ]


@pytest.mark.integration
async def test_search_period_cursor_and_days_share_one_counter(
    discovery: Discovery, table: Table
) -> None:
    assert EVENT_DISCOVERY_RATE_LIMIT == 60
    one = await add_user(table.connection, uuid.uuid4(), city="Reims")
    other = await add_user(table.connection, uuid.uuid4(), city="Reims")
    spent = await _spend(discovery, 60, one)
    assert 429 not in {response.status_code for response in spent}
    last: list[tuple[str, dict[str, Any]]] = [
        (EVENTS, {"q": "jardin"}),
        (EVENTS, {"cursor": "x"}),
        (DAYS, {}),
    ]
    for path, params in last:
        response = await discovery.get(path, headers=one, **params)
        assert refusal(response) == LIMITED
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["retry-after"].isdecimal()
        assert 1 <= int(response.headers["retry-after"]) <= 60
    # Neither another account, nor the requests of older clients.
    assert (await discovery.get(DAYS, headers=other)).status_code == 200
    old: list[dict[str, Any]] = [{}, {"city": "Reims", "page": 2}, {"organization_slug": "x"}]
    for older in (*old, {"q": "  "}, {"q": ""}):
        assert (await discovery.get(headers=one, **older)).status_code == 200


@pytest.mark.integration
async def test_requests_of_older_clients_are_never_counted(discovery: Discovery) -> None:
    for number in range(EVENT_DISCOVERY_RATE_LIMIT + 5):
        response = await discovery.get(city="Reims", page=number + 1, page_size=50)
        assert response.status_code == 200
    assert (await discovery.get(DAYS)).status_code == 200


@pytest.mark.integration
async def test_a_visitor_is_counted_by_address(discovery: Discovery) -> None:
    here, elsewhere = {"X-Forwarded-For": "192.0.2.1"}, {"X-Forwarded-For": "192.0.2.2"}
    await _spend(discovery, 60, here)
    assert refusal(await discovery.get(q="jardin", headers=here)) == LIMITED
    assert (await discovery.get(q="jardin", headers=elsewhere)).status_code == 200


@pytest.mark.integration
async def test_an_unavailable_counter_refuses_only_what_it_counts(
    discovery: Discovery, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _down(*_args: object) -> tuple[int, int]:
        raise ConnectionError("redis is down")

    monkeypatch.setattr("app.api.v1.event_discovery.count_in_window", _down)
    counted: list[tuple[str, dict[str, Any]]] = [(EVENTS, {"q": "jardin"}), (DAYS, {})]
    for path, params in counted:
        response = await discovery.get(path, **params)
        assert refusal(response) == (503, "RATE_LIMIT_BACKEND_UNAVAILABLE")
        assert response.headers["cache-control"] == "no-store"
    assert (await discovery.get()).status_code == 200


# --- A1: older clients ---------------------------------------------------------------------


@pytest.mark.integration
async def test_older_clients_find_every_field_they_know(discovery: Discovery, table: Table) -> None:
    await table.replace([row(1, NOW + HOUR, description="Un moment")])
    discovery.at(NOW)
    page = await discovery.page(page=1, page_size=20)
    assert set(page) == OLD_ENVELOPE | {"next_cursor", "applied"}
    assert set(page["items"][0]) == OLD_ITEM
    for path in ("/me/saved", f"/{event_id(1)}", "/types"):
        headers = await add_user(table.connection, uuid.uuid4(), city="Reims")
        response = await discovery.get(f"{EVENTS}{path}", headers=headers)
        assert response.status_code == 200
        assert "cache-control" not in response.headers
        assert not {"next_cursor", "applied"} & set(response.json())


@pytest.mark.integration
async def test_the_map_keeps_its_own_rule(discovery: Discovery, table: Table) -> None:
    """Out of this lot: the map still drops an event without an end once it has started."""
    place: dict[str, Any] = {"latitude": 49.25, "longitude": 4.03}
    real_now = await table.connection.fetchval("SELECT now()")
    await table.replace([row(1, real_now - timedelta(minutes=5), **place)])
    box: dict[str, Any] = {"lat_min": 49.2, "lat_max": 49.3, "lon_min": 4.0, "lon_max": 4.1}
    mapped = await discovery.get("/api/v1/map/events", city="Reims", **box)
    assert mapped.status_code == 200, mapped.text
    assert str(event_id(1)) not in mapped.text
    assert (await discovery.page())["total"] == 1


# --- A5: logs ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("target", "masked"),
    [
        ("/api/v1/events?city=Reims&q=th%C3%A9", "/api/v1/events?city=Reims&q=***"),
        ("/api/v1/events/days?q=a&city=Reims", "/api/v1/events/days?q=***&city=Reims"),
        ("/api/v1/events?cursor=abc&q=x&q=y", "/api/v1/events?cursor=***&q=***&q=***"),
        ("/api/v1/events/?%71=secret", "/api/v1/events/?%71=***"),
        ("/api/v1/events?q", "/api/v1/events?q"),
        ("/api/v1/events?city=Reims", "/api/v1/events?city=Reims"),
        ("/api/v1/events", "/api/v1/events"),
        ("/api/v1/search?q=libre", "/api/v1/search?q=libre"),
    ],
)
def test_searched_text_is_masked_in_a_url(target: str, masked: str) -> None:
    assert mask_event_search(target) == masked


def test_access_log_never_shows_the_searched_text(capsys: pytest.CaptureFixture[str]) -> None:
    root = logging.getLogger()
    handlers, level = root.handlers[:], root.level
    access = logging.getLogger("uvicorn.access")
    filters = access.filters[:]
    try:
        configure_logging(get_settings())
        configure_logging(get_settings())
        assert len(access.filters) == len(filters) + 1
        line = '%s - "%s %s HTTP/%s" %d'
        access.info(line, "192.0.2.1:1", "GET", "/api/v1/events?q=secret-text", "1.1", 200)
        access.info("unusual record")
    finally:
        root.handlers[:], access.filters[:] = handlers, filters
        root.setLevel(level)
    printed = capsys.readouterr().out
    assert "/api/v1/events?q=***" in printed and "unusual record" in printed
    assert "secret-text" not in printed


@pytest.mark.parametrize("scrub", [scrub_sentry_event, scrub_sentry_transaction])
def test_error_reports_never_carry_the_searched_text(scrub: Any) -> None:
    """Sentry decodes the query first: a « & » typed in a search looks like a separator."""
    query = "q=rock & roll secret&city=Reims"
    event = {"request": {"url": "http://test/api/v1/events/days", "query_string": query}}
    assert scrub(event, {})["request"]["query_string"] == "***"
    other = {"request": {"url": "http://test/api/v1/search", "query_string": "q=libre"}}
    assert scrub(other, {})["request"]["query_string"] == "q=libre"
    assert scrub({}, {}) == {}
