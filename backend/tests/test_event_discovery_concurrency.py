"""EV-01 — K1 to K6: the list changes while it is read, on a real PostgreSQL.

The application reads through its own connections; ``table`` writes and commits through
another one. The order is imposed by the test, never by a delay. Each guarantee has a
witness: the same test with the mechanism removed must break.
"""

from __future__ import annotations

import random
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import Any

import pytest
from app.core import event_discovery_cursor as cursors
from app.repositories import event_discovery_repository as repository
from sqlalchemy.ext.asyncio import AsyncSession

from tests.conftest_event_discovery import (
    HOUR,
    NOW,
    Discovery,
    Row,
    Table,
    add_user,
    event_id,
    ids,
    instant,
    model_rows,
    model_situations,
    refusal,
    row,
)

pytestmark = pytest.mark.integration

MICROSECOND = timedelta(microseconds=1)
FILTERS: tuple[dict[str, Any], ...] = (
    {},
    {"q": "jardin"},
    {"date_from": "2027-01-09", "date_to": "2027-01-09"},
)
Step = Callable[[], Awaitable[None]]


@pytest.fixture
async def rows(discovery: Discovery, table: Table) -> list[Row]:
    found = model_rows(model_situations()[0])
    await table.replace(found)
    discovery.at(NOW)
    return found


async def _read(
    discovery: Discovery, change: Step | None = None, by_number: bool = False, **filters: Any
) -> list[dict[str, Any]]:
    """Every page, one minute apart, ``change`` being committed before each next one."""
    discovery.at(NOW)
    pages = [await discovery.page(**filters)]
    while pages[-1]["next_cursor"] and len(pages) < 20:
        if change is not None:
            await change()
        discovery.at(NOW + len(pages) * timedelta(minutes=1))
        following: dict[str, Any] = (
            {"page": len(pages) + 1} if by_number else {"cursor": pages[-1]["next_cursor"]}
        )
        pages.append(await discovery.page(**filters, **following))
    return pages


# --- K1 ----------------------------------------------------------------------------------------


def _random_changes(table: Table, rows: list[Row], pick: random.Random, touched: set[str]) -> Step:
    alive = {item["id"]: item["starts_at"] for item in rows}

    async def _change() -> None:
        for _ in range(pick.randint(1, 4)):
            target = pick.choice(list(alive))
            when = NOW + timedelta(seconds=pick.randrange(31 * 86_400))
            kind = pick.choice(["cancel", "delete", "add", "move", "rename", "shorten"])
            if kind == "add":
                target = uuid.UUID(int=pick.getrandbits(128), version=4)
                await table.add(row(1, when, title="Atelier jardin ajouté", id=target))
                alive[target] = when
            elif kind == "cancel":
                await table.update(target, is_cancelled=True)
            elif kind == "delete":
                await table.delete(target)
                del alive[target]
            elif kind == "move":
                await table.update(target, starts_at=when, ends_at=when + HOUR)
                alive[target] = when
            elif kind == "rename":
                await table.update(target, title="Titre modifié", description="")
            else:
                await table.update(target, ends_at=alive[target])
            touched.add(str(target))

    return _change


async def _broken_readings(
    discovery: Discovery, table: Table, rows: list[Row], seeds: range, *, by_number: bool = False
) -> list[int]:
    """Seeds for which an event left alone was not received exactly once (G1)."""
    broken = []
    for seed in seeds:
        filters = FILTERS[seed % len(FILTERS)]
        await table.replace(rows)
        untouched = set(ids(*await _read(discovery, **filters)))
        touched: set[str] = set()
        change = _random_changes(table, rows, random.Random(seed), touched)
        pages = await _read(discovery, change, by_number=by_number, **filters)
        received = Counter(ids(*pages))
        if any(received[event] != 1 for event in untouched - touched):
            broken.append(seed)
    return broken


async def test_k1_untouched_events_are_received_once(
    discovery: Discovery, table: Table, rows: list[Row], no_limit: None
) -> None:
    first = random.randrange(2**31)
    print(f"first seed={first}")
    broken = await _broken_readings(discovery, table, rows, range(first, first + 45))
    assert broken == []


async def test_k1_witness_page_numbers_do_skip_or_repeat(
    discovery: Discovery, table: Table, rows: list[Row], no_limit: None
) -> None:
    assert await _broken_readings(discovery, table, rows, range(1, 25), by_number=True)


async def test_k1_known_limits_are_corrected_by_a_refresh(
    discovery: Discovery, table: Table, rows: list[Row], no_limit: None
) -> None:
    """L1 brought forward and L2 added: missed; L6 postponed: received twice."""
    before = ids(*await _read(discovery))
    starts = {str(item["id"]): item["starts_at"] for item in rows}
    early, late = starts[before[4]] + MICROSECOND, starts[before[40]] + MICROSECOND
    forward, postponed, added = uuid.UUID(before[30]), uuid.UUID(before[5]), event_id(9000)

    async def _expect(change: Step, target: uuid.UUID, times: int, totals: list[int]) -> None:
        await table.replace(rows)
        done = False

        async def _once() -> None:
            nonlocal done
            if not done:
                await change()
            done = True

        pages = await _read(discovery, _once)
        assert ids(*pages).count(str(target)) == times
        assert [page["total"] for page in pages] == totals
        assert ids(*await _read(discovery)).count(str(target)) == 1

    await _expect(
        lambda: table.update(forward, starts_at=early, ends_at=None), forward, 0, [47, 47, 47]
    )
    await _expect(lambda: table.add(row(9000, early)), added, 0, [47, 48, 48])
    await _expect(
        lambda: table.update(postponed, starts_at=late, ends_at=None), postponed, 2, [47, 47, 47]
    )


# --- K2 ----------------------------------------------------------------------------------------


class CommitDuringTheAnswer:
    """Commits a change right after the FIRST statement of the request that reads events."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch, change: Step) -> None:
        self.reads = 0
        original = AsyncSession.execute
        probe = self

        async def _execute(session: AsyncSession, statement: Any, *args: Any, **kw: Any) -> Any:
            result = await original(session, statement, *args, **kw)
            if "FROM local_events" in str(statement):
                probe.reads += 1
                if probe.reads == 1:
                    await change()
            return result

        monkeypatch.setattr(AsyncSession, "execute", _execute)


async def test_k2_items_total_and_cursor_come_from_one_state(
    discovery: Discovery, table: Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    await table.replace([row(n, NOW + n * HOUR) for n in range(1, 22)])
    discovery.at(NOW)
    probe = CommitDuringTheAnswer(monkeypatch, lambda: table.update(event_id(3), is_cancelled=True))
    page = await discovery.page()
    assert probe.reads == 1, "the page and its total must come from a single statement"
    assert (len(page["items"]), page["total"], page["next_cursor"] is None) == (20, 21, False)
    after = await discovery.page()
    assert (len(after["items"]), after["total"], after["next_cursor"]) == (20, 20, None)


async def test_k2_witness_a_separate_count_disagrees(
    discovery: Discovery, table: Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = repository.EventDiscoveryRepository.fetch_page

    async def _separate(self: Any, *args: Any, **kwargs: Any) -> repository.EventPage:
        listed = await original(self, *args, **kwargs)
        counted = await original(self, *args, **kwargs)
        return repository.EventPage(listed.events, counted.total, listed.has_more)

    monkeypatch.setattr(repository.EventDiscoveryRepository, "fetch_page", _separate)
    await table.replace([row(n, NOW + n * HOUR) for n in range(1, 11)])
    discovery.at(NOW)
    CommitDuringTheAnswer(monkeypatch, lambda: table.update(event_id(3), is_cancelled=True))
    page = await discovery.page()
    assert (len(page["items"]), page["total"]) == (10, 9)


# --- K3 ----------------------------------------------------------------------------------------


def _tight_starts() -> list[Row]:
    """Twenty-five starts one microsecond apart, then twenty-five identical ones; ids are
    drawn against the order of insertion."""
    base = NOW + 3 * HOUR + timedelta(microseconds=123_456)
    numbers = [(n * 37) % 101 for n in range(1, 51)]
    return [row(number, base + min(n, 25) * MICROSECOND) for n, number in enumerate(numbers)]


async def test_k3_starts_one_microsecond_apart_then_identical(
    discovery: Discovery, table: Table, no_limit: None
) -> None:
    tight = _tight_starts()
    await table.replace(tight)
    discovery.at(NOW)
    expected = [str(r["id"]) for r in sorted(tight, key=lambda r: (r["starts_at"], r["id"]))]
    for size in (20, 7, 1):
        assert ids(*await discovery.read_all(page_size=size)) == expected


async def test_k3_witness_a_cursor_without_the_id_skips(
    discovery: Discovery, table: Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        repository, "_after", lambda page, position: page.c.starts_at > position.starts_at
    )
    await table.replace(_tight_starts())
    discovery.at(NOW)
    assert len(ids(*await discovery.read_all())) < 50


async def test_k3_witness_a_rounded_cursor_repeats(
    discovery: Discovery, table: Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    exact = cursors.to_microseconds
    monkeypatch.setattr(cursors, "to_microseconds", lambda at: exact(at) // 1000 * 1000)
    await table.replace(_tight_starts())
    discovery.at(NOW)
    first = await discovery.page()
    second = await discovery.page(cursor=first["next_cursor"])
    assert set(ids(first)) & set(ids(second))


# --- K4 ----------------------------------------------------------------------------------------


async def test_k4_an_event_committed_behind_the_reading_point(
    discovery: Discovery, table: Table
) -> None:
    await table.replace([row(n, NOW + n * HOUR) for n in range(1, 46)])
    discovery.at(NOW)
    transaction = table.connection.transaction()
    await transaction.start()
    await table.add(row(900, NOW + 2 * HOUR + MICROSECOND))
    pages = [await discovery.page()]
    assert pages[0]["total"] == 45
    await transaction.commit()
    while pages[-1]["next_cursor"]:
        pages.append(await discovery.page(cursor=pages[-1]["next_cursor"]))
    assert ids(*pages) == [str(event_id(n)) for n in range(1, 46)]
    assert [page["total"] for page in pages] == [45, 46, 46]
    assert ids(await discovery.page())[2] == str(event_id(900))


# --- K5 ----------------------------------------------------------------------------------------


async def test_k5_deleting_the_event_of_the_cursor(
    discovery: Discovery, table: Table, rows: list[Row]
) -> None:
    expected = ids(*await _read(discovery))
    discovery.at(NOW)
    first = await discovery.page()
    await table.delete(uuid.UUID(ids(first)[-1]))
    second = await discovery.page(cursor=first["next_cursor"])
    assert ids(second) == expected[20:40]
    # Asking for the same page again changes nothing (G6).
    assert ids(await discovery.page(cursor=first["next_cursor"])) == expected[20:40]


async def test_k5_age_of_the_cursor(discovery: Discovery, rows: list[Row]) -> None:
    cursor = (await discovery.page())["next_cursor"]

    async def _at(age: timedelta, value: str = cursor) -> Any:
        discovery.at(NOW + age)
        response = await discovery.get(city="Reims", cursor=value)
        return 200 if response.status_code == 200 else refusal(response)

    expired, invalid = (400, "CURSOR_EXPIRED"), (400, "INVALID_CURSOR")
    assert await _at(timedelta(minutes=59)) == 200
    assert await _at(HOUR) == 200
    assert await _at(HOUR + MICROSECOND) == expired
    assert await _at(timedelta(minutes=61)) == expired
    assert await _at(timedelta(seconds=-60)) == 200
    assert await _at(timedelta(seconds=-61)) == invalid
    # Reading a page does not extend the delay.
    discovery.at(NOW + timedelta(minutes=59))
    second = (await discovery.page(cursor=cursor))["next_cursor"]
    assert await _at(timedelta(minutes=61), second) == expired


async def test_k5_refused_cursors(discovery: Discovery, table: Table, rows: list[Row]) -> None:
    cursor: str = (await discovery.page(q="jardin"))["next_cursor"]
    same: dict[str, Any] = {"city": "Reims", "q": "jardin"}
    assert (await discovery.get(**{**same, "city": " REIMS "}, cursor=cursor)).status_code == 200
    malformed = ["", "x", cursor[:-1], cursor[:-6], f"{cursor}A", f"{cursor}=", f" {cursor}"]
    malformed += [cursor.swapcase(), "é" * 40, "A" * 5000, "\x00"]
    refused: list[dict[str, Any]] = [
        {**same, "q": "atelier"},
        {**same, "q": ""},
        {**same, "city": "Épernay"},
        {**same, "date_from": "2027-01-04"},
        {**same, "organization_slug": "collectif"},
        {**same, "page": 1},
        {"q": "jardin"},
        *({**same, "cursor": bad} for bad in malformed),
    ]
    for params in refused:
        response = await discovery.get(**{"cursor": cursor, **params})
        assert refusal(response) == (400, "INVALID_CURSOR"), params


async def test_k5_every_altered_character_is_refused_or_harmless(
    discovery: Discovery, rows: list[Row], no_limit: None
) -> None:
    """No signature: a coherent forgery only names another place of the same public list."""
    cursor: str = (await discovery.page())["next_cursor"]
    for position in range(0, len(cursor), 3):
        for letter in "A9_":
            altered = f"{cursor[:position]}{letter}{cursor[position + 1:]}"
            response = await discovery.get(city="Reims", cursor=altered)
            assert response.status_code == 200 or refusal(response) in (
                (400, "INVALID_CURSOR"),
                (400, "CURSOR_EXPIRED"),
            ), altered


async def test_k5_the_city_of_the_account_is_a_criterion(
    discovery: Discovery, table: Table, rows: list[Row]
) -> None:
    user_id = uuid.uuid4()
    headers = await add_user(table.connection, user_id, city="Reims")
    cursor = (await discovery.get(headers=headers)).json()["next_cursor"]
    assert (await discovery.get(headers=headers, cursor=cursor)).status_code == 200
    await table.connection.execute("UPDATE users SET city = 'Épernay' WHERE id = $1", user_id)
    response = await discovery.get(headers=headers, cursor=cursor)
    assert refusal(response) == (400, "INVALID_CURSOR")


# --- K6 ----------------------------------------------------------------------------------------


async def test_k6_an_event_that_ends_between_two_pages(
    discovery: Discovery, table: Table
) -> None:
    started = NOW - HOUR
    await table.replace(
        [row(n, started + n * MICROSECOND, NOW + timedelta(minutes=5)) for n in range(1, 31)]
    )
    discovery.at(NOW)
    first = await discovery.page()
    assert {item["time_status"] for item in first["items"]} == {"ongoing"}
    later: datetime = NOW + timedelta(minutes=10)
    discovery.at(later)
    second = await discovery.page(cursor=first["next_cursor"])
    assert (len(second["items"]), second["total"]) == (10, 30)
    assert {item["time_status"] for item in second["items"]} == {"ended"}
    assert {instant(item["server_time"]) for item in second["items"]} == {later}
    assert (await discovery.page())["total"] == 0
