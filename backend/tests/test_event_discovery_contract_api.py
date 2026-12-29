"""EV-01 — the contract of ``GET /events`` and ``GET /events/days``, on the real route.

S1 to S12 name the criteria of ``CONTRAT-EV-01.md`` § 10. The expected pages and days come
from the mobile model; the server is never compared with itself.
"""

from __future__ import annotations

import random
import uuid
from datetime import date, datetime, timedelta
from typing import Any

import pytest
from app.core.local_event_timing import effective_end

from tests.conftest_event_discovery import (
    DAYS,
    EVENTS,
    HOUR,
    NOW,
    PARIS,
    TODAY,
    Discovery,
    Row,
    Table,
    add_user,
    event_id,
    ids,
    instant,
    model_rows,
    model_situations,
    paris,
    refusal,
    row,
)

pytestmark = pytest.mark.integration

NOTHING_APPLIED = {
    "city": "Reims",
    "q": None,
    "date_from": None,
    "date_to": None,
    "organization_slug": None,
}


def _day(offset: int, until: int | None = None) -> dict[str, str]:
    return {
        "date_from": str(TODAY + timedelta(days=offset)),
        "date_to": str(TODAY + timedelta(days=offset if until is None else until)),
    }


@pytest.fixture
async def model(discovery: Discovery, table: Table) -> Discovery:
    """The fictional events of the mobile team, on 2027-01-04 at 10:24 in Paris."""
    await table.replace(model_rows(model_situations()[0]))
    discovery.at(NOW)
    return discovery


# --- Same pages, totals and days as the mobile model -------------------------------------


@pytest.mark.parametrize("situation", model_situations(), ids=lambda item: str(item["now"]))
async def test_same_pages_totals_and_days_as_the_mobile_model(
    situation: dict[str, Any], discovery: Discovery, table: Table, no_limit: None
) -> None:
    """S1 to S5 and S7, at five instants: midnight and both clock changes included."""
    await table.replace(model_rows(situation))
    discovery.at(instant(situation["now"]))
    for case in situation["cases"]:
        pages = await discovery.read_all(**case["filters"])
        expected = [[str(event_id(number)) for number in page] for page in case["pages"]]
        assert [ids(page) for page in pages] == expected, case["filters"]
        assert {page["total"] for page in pages} == {case["total"]}, case["filters"]
    for case in situation["days"]:
        found = await discovery.days(**({"q": case["q"]} if case["q"] else {}))
        assert found["days"] == case["days"], case["q"]


async def test_model_totals_of_the_contract(model: Discovery) -> None:
    """S1 to S4, as written in the contract."""

    async def totals(*filters: dict[str, str]) -> list[int]:
        return [(await model.page(**item))["total"] for item in filters]

    assert [len(page["items"]) for page in await model.read_all()] == [20, 20, 7]
    assert await totals(*({"q": q} for q in ("théâtre", "theatre", "THEATRE"))) == [4, 4, 4]
    assert await totals(*({"q": q} for q in ("jardin", "jardins", "zzzz", "le"))) == [22, 22, 0, 0]
    assert await totals(
        _day(5), _day(20), {"q": "théâtre", **_day(1)}, {"q": "théâtre", **_day(5)}
    ) == [23, 1, 3, 0]


async def test_each_day_counts_what_its_filter_returns(model: Discovery, table: Table) -> None:
    """S5 — sixty days, today included."""
    for number, offset in ((9001, 59), (9002, 60)):
        await table.add(row(number, paris(TODAY + timedelta(days=offset), "12:00")))
    found = await model.days()
    assert (found["date_from"], found["date_to"]) == ("2027-01-04", "2027-03-04")
    assert found["days"][0]["date"] == "2027-01-04"
    assert found["days"][-1] == {"date": "2027-03-04", "count": 1}
    for day in found["days"]:
        page = await model.page(date_from=day["date"], date_to=day["date"], page_size=1)
        assert page["total"] == day["count"] > 0, day
    # Beyond the horizon, the event stays reachable by its date.
    assert (await model.page(date_from="2027-03-05"))["total"] == 1


def _model_page(rows: list[Row], now: datetime, first: date | None, last: date | None) -> list[str]:
    """The contract, § 2, written a second time in plain Python."""

    def kept(item: Row) -> bool:
        start, end = item["starts_at"], item["ends_at"]
        if effective_end(start, end) <= now:
            return False
        if last is not None and start >= paris(last + timedelta(days=1)):
            return False
        if first is None or start >= paris(first):
            return True
        return bool(end is not None and end > start and end > paris(first))

    found = sorted((item for item in rows if kept(item)), key=lambda r: (r["starts_at"], r["id"]))
    return [str(item["id"]) for item in found]


@pytest.mark.parametrize("day", ["2027-01-04", "2027-03-27", "2027-10-30"])
async def test_random_events_around_midnight_and_clock_changes(
    day: str, discovery: Discovery, table: Table, no_limit: None
) -> None:
    """S7 — ends missing, equal, reversed, at midnight or days later."""
    seed = random.randrange(2**32)
    print(f"seed={seed}")
    pick = random.Random(seed)
    base = date.fromisoformat(day)
    for shift, clock in ((0, "21:30"), (0, "23:59"), (1, "00:00"), (1, "00:59"), (1, "03:30")):
        now = paris(base + timedelta(days=shift), clock)
        rows = []
        for number in pick.sample(range(1, 5000), 60):
            start = now + pick.randrange(-192, 192) * HOUR / 4
            midnight = paris(start.astimezone(PARIS).date() + timedelta(days=1))
            end = pick.choice(
                [None, None, start, start - HOUR, midnight, start + pick.randint(1, 60) * HOUR]
            )
            rows.append(row(number, start, end))
        await table.replace(rows)
        discovery.at(now)
        today = paris(base + timedelta(days=shift), "12:00").date()
        for first, last in ((None, None), *((n, n) for n in range(-1, 3)), (0, 2), (1, None)):
            lower = None if first is None else today + timedelta(days=first)
            upper = None if last is None else today + timedelta(days=last)
            expected = _model_page(rows, now, lower, upper)
            bounds = {"date_from": lower, "date_to": upper}
            page = await discovery.page(
                page_size=50, **{k: str(v) for k, v in bounds.items() if v is not None}
            )
            assert ids(page) == expected[:50], (seed, now, bounds)
            assert page["total"] == len(expected), (seed, now, bounds)


# --- Presence in the list, and belonging to a day: two rules -------------------------------


async def test_without_an_end_an_event_is_listed_until_its_d9_end_under_its_first_day_only(
    discovery: Discovery, table: Table
) -> None:
    """S6."""
    await table.replace([row(1, paris(TODAY, "23:00"))])
    seen = []
    tomorrow = TODAY + timedelta(days=1)
    moments = [(TODAY, "23:59"), *((tomorrow, at) for at in ("00:00", "00:59", "01:00"))]
    for day, clock in moments:
        discovery.at(paris(day, clock))
        page = await discovery.page()
        assert all(item["time_status"] == "ongoing" for item in page["items"])
        same_day, next_day = await discovery.page(**_day(0)), await discovery.page(**_day(1))
        seen.append((page["total"], same_day["total"], next_day["total"]))
    assert seen == [(1, 1, 0), (1, 1, 0), (1, 1, 0), (0, 0, 0)]
    discovery.at(paris(tomorrow, "00:30"))
    assert (await discovery.days())["days"] == []


async def test_an_end_at_midnight_excludes_the_day_that_starts(
    discovery: Discovery, table: Table
) -> None:
    """S7."""
    evening = paris(TODAY + timedelta(days=2), "20:00")
    midnight = paris(TODAY + timedelta(days=3))
    just_after = midnight + timedelta(minutes=1)
    await table.replace([row(1, evening, midnight), row(2, evening, just_after)])
    discovery.at(NOW)
    assert (await discovery.days())["days"] == [
        {"date": "2027-01-06", "count": 2},
        {"date": "2027-01-07", "count": 1},
    ]


async def test_an_event_without_duration_leaves_the_list_when_it_starts(
    discovery: Discovery, table: Table
) -> None:
    await table.replace([row(1, NOW, NOW), row(2, NOW, NOW - HOUR)])
    discovery.at(NOW - timedelta(seconds=1))
    assert (await discovery.page())["total"] == 2
    discovery.at(NOW)
    assert ids(await discovery.page()) == [str(event_id(2))]


async def test_pages_read_across_midnight_keep_the_same_total(
    discovery: Discovery, table: Table
) -> None:
    """S8."""
    late = paris(TODAY, "23:00")
    await table.replace([row(n, late + (n // 9) * timedelta(minutes=10)) for n in range(1, 46)])
    discovery.at(paris(TODAY, "23:59"))
    pages = [await discovery.page(**_day(0))]
    discovery.at(paris(TODAY + timedelta(days=1), "00:45"))
    while pages[-1]["next_cursor"]:
        pages.append(await discovery.page(**_day(0), cursor=pages[-1]["next_cursor"]))
    assert [page["total"] for page in pages] == [45, 45, 45]
    assert ids(*pages) == [str(event_id(n)) for n in range(1, 46)]


# --- Search --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("q", "found"),
    [
        ("théâtre", {1}),
        ("THEATRES", {1}),
        ("the\u0301a\u0302tre", {1}),
        ("cœur", {2}),
        ("COEUR", {2}),
        ("été", {3}),
        ("ete", {3}),
        ("concert à Reims", {4}),
        ("concert a reims", {4}),
        ("même concert", {4}),
        ("jazz", {5}),
        ("rock jazz", {5}),
        ("12 ans", {5}),
        ("atelier", {6}),
        ("l'atelier", {6}),
        ("concert atelier", set()),
        ("theat", set()),
        ("à la", set()),
        ("le", set()),
        ("%%a%%", set()),
        ("'; DROP TABLE local_events; -- x1", set()),
    ],
)
async def test_search_words(q: str, found: set[int], discovery: Discovery, table: Table) -> None:
    """S2, S3 — accents, « œ », French variants, stop words, punctuation."""
    later = NOW + HOUR
    await table.replace(
        [
            row(1, later, title="Théâtre d’ombres"),
            row(2, later, title="Au cœur de la ville"),
            row(3, later, title="Fête", description="Un été au bord de la Vesle"),
            row(4, later, title="Concert Reims"),
            row(5, later, title="Soirée Rock/Jazz", description="Pour les 10-12 ans"),
            row(6, later, title="Rencontre", location_name="L’Atelier des Halles"),
        ]
    )
    discovery.at(NOW)
    page = await discovery.page(q=q)
    assert set(ids(page)) == {str(event_id(number)) for number in found}
    assert page["total"] == len(found)


async def test_type_and_district_are_not_searched(discovery: Discovery, table: Table) -> None:
    """S12 — unlike ``/search``."""
    await table.replace([row(1, NOW + HOUR, district="Clairmarais", event_type="exhibition")])
    discovery.at(NOW)
    for q in ("Clairmarais", "exhibition"):
        assert (await discovery.page(q=q))["total"] == 0
    assert (await discovery.page())["total"] == 1


# --- applied ---------------------------------------------------------------------------------


async def test_applied_says_what_was_really_filtered(model: Discovery, table: Table) -> None:
    """S9."""
    assert (await model.page())["applied"] == NOTHING_APPLIED
    page = await model.page(q="  The\u0301âtre \t  matin ", date_from="2027-01-05", city="  Reims ")
    assert page["applied"] == {**NOTHING_APPLIED, "q": "Théâtre matin", "date_from": "2027-01-05"}
    for blank in ("", "   "):
        page = await model.page(q=blank)
        assert (page["applied"], page["total"]) == (NOTHING_APPLIED, 47)
    assert (await model.page(date_to="2027-01-05"))["applied"]["date_from"] is None
    assert (await model.days(q=" théâtre "))["applied"] == {"city": "Reims", "q": "théâtre"}


async def test_applied_city_follows_the_account_then_nothing(
    model: Discovery, table: Table
) -> None:
    """S9 — ``null`` means that no city was filtered, not that the filter was ignored."""
    for city, total in (("Épernay", 1), (None, 48)):
        headers = await add_user(table.connection, uuid.uuid4(), city=city)
        for path in (EVENTS, DAYS):
            body = (await model.get(path, headers=headers)).json()
            assert body["applied"]["city"] == city
        assert (await model.get(headers=headers)).json()["total"] == total
    visitor = (await model.get()).json()
    assert (visitor["applied"]["city"], visitor["total"]) == (None, 48)
    blank = (await model.get(city=" ")).json()
    assert (blank["applied"]["city"], blank["total"]) == ("", 0)


async def test_applied_organization(model: Discovery, table: Table) -> None:
    organization = uuid.uuid4()
    await table.connection.execute(
        "INSERT INTO organizations (id, slug, name, type, city) "
        "VALUES ($1, 'collectif-fictif', 'Collectif', 'commerce', 'Reims')",
        organization,
    )
    await table.update(event_id(86), organization_id=organization)
    page = await model.page(organization_slug=" Collectif-Fictif ")
    assert page["applied"] == {**NOTHING_APPLIED, "organization_slug": "collectif-fictif"}
    assert (ids(page), page["total"]) == ([str(event_id(86))], 1)
    unknown = await model.page(organization_slug="inconnu")
    assert (unknown["applied"]["organization_slug"], unknown["total"]) == ("inconnu", 0)
    assert (await model.page(organization_slug=""))["total"] == 0


# --- total -----------------------------------------------------------------------------------


async def test_total_is_real_even_on_an_empty_page(model: Discovery) -> None:
    for params in ({"page": 4}, {"page": 10**30}, {"page": 2, "page_size": 50}):
        page = await model.page(**params)
        assert (page["items"], page["total"], page["next_cursor"]) == ([], 47, None)
    third = await model.page(page=3)
    assert (len(third["items"]), third["total"], third["page"]) == (7, 47, 3)
    past = await model.page(date_to="2026-12-01")
    assert (past["items"], past["total"], past["next_cursor"]) == ([], 0, None)


async def test_a_full_last_page_has_no_cursor(discovery: Discovery, table: Table) -> None:
    await table.replace([row(n, NOW + HOUR) for n in range(1, 41)])
    discovery.at(NOW)
    assert [len(page["items"]) for page in await discovery.read_all()] == [20, 20]


async def test_page_size_may_change_between_pages(model: Discovery) -> None:
    first = await model.page(page_size=5)
    second = await model.page(page_size=50, cursor=first["next_cursor"])
    assert (len(second["items"]), second["page"], second["page_size"]) == (42, 1, 50)
    assert len(set(ids(first, second))) == 47


# --- Refusals ----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("params", "expected"),
    [
        ({"q": "a"}, (400, "INVALID_SEARCH")),
        ({"q": " é "}, (400, "INVALID_SEARCH")),
        ({"q": "x" * 121}, (400, "INVALID_SEARCH")),
        ({"q": "!?..."}, (400, "INVALID_SEARCH")),
        ({"q": "thé\x00âtre"}, (400, "INVALID_SEARCH")),
        ({"q": "thé\x1bâtre"}, (400, "INVALID_SEARCH")),
        ({"date_from": "20270105"}, (400, "INVALID_PERIOD")),
        ({"date_from": "2027-02-30"}, (400, "INVALID_PERIOD")),
        ({"date_from": ""}, (400, "INVALID_PERIOD")),
        ({"date_to": "9999-12-31"}, (400, "INVALID_PERIOD")),
        ({"date_to": "2101-01-01"}, (400, "INVALID_PERIOD")),
        ({"date_to": "2027-1-5"}, (400, "INVALID_PERIOD")),
        ({"date_to": "٢٠٢٧-٠١-٠٥"}, (400, "INVALID_PERIOD")),
        ({"date_from": "2027-01-05T00:00:00"}, (400, "INVALID_PERIOD")),
        ({"date_from": "2027-01-06", "date_to": "2027-01-05"}, (400, "INVALID_PERIOD")),
        ({"page": 0}, (422, None)),
        ({"page_size": 51}, (422, None)),
        ({"city": "Rei\x00ms"}, (422, None)),
        ({"organization_slug": "a\x00"}, (422, None)),
    ],
)
async def test_refusals(
    params: dict[str, Any], expected: tuple[int, str | None], discovery: Discovery
) -> None:
    """S10, S11 — a refusal is never a ``500``."""
    response = await discovery.get(**params)
    assert refusal(response) == expected
    assert response.headers["cache-control"] == "no-store"
    if "q" in params or "city" in params:
        assert refusal(await discovery.get(DAYS, **params)) == expected


async def test_accepted_limits(discovery: Discovery, table: Table) -> None:
    discovery.at(NOW)
    for params in (
        {"q": "ab"},
        {"q": "x" * 120},
        {"q": f"  {'é' * 120}  "},
        {"date_from": "2100-12-31", "date_to": "2100-12-31"},
        {"date_from": "0001-01-01"},
        {"date_from": "0001-01-01", "date_to": "0001-01-01"},
        {"date_from": "1890-05-05"},
    ):
        assert (await discovery.page(**params))["total"] == 0, params


async def test_an_expired_session_is_refused_not_downgraded(discovery: Discovery) -> None:
    """S10 — otherwise the app would show the list of a visitor."""
    for path in (EVENTS, DAYS):
        response = await discovery.get(path, headers={"Authorization": "Bearer expired"})
        assert refusal(response) == (401, "UNAUTHORIZED")
        assert response.headers["cache-control"] == "no-store"
