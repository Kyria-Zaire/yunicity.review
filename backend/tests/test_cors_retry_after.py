"""CORS: a page served from another allowed origin can read ``Retry-After`` on a ``429``.

Browsers hide this header from scripts unless the API lists it in
``Access-Control-Expose-Headers``. Which origins are allowed does not change.
"""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest
from app.core.config import get_settings
from app.core.errors import AppError
from app.core.event_interest_constants import (
    EVENT_INTEREST_READ_LIMIT,
    EVENT_INTEREST_READ_WINDOW_SECONDS,
    EVENT_INTEREST_WRITE_LIMIT,
    EVENT_INTEREST_WRITE_WINDOW_SECONDS,
)
from app.main import create_app
from httpx import ASGITransport, AsyncClient, Response

from tests.conftest_event_interest import NewInterest

ALLOWED = "https://web.example.test"
OTHER = "https://intrus.example.test"
LIMITED_PATH = "/api/v1/limited-for-test"


@pytest.fixture(autouse=True)
def allowed_origin(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CORS_ORIGINS", f'["{ALLOWED}"]')
    get_settings.cache_clear()


@pytest.fixture
async def limited_client() -> AsyncIterator[AsyncClient]:
    """The real application, plus one route that always answers a ``429`` of known delay."""
    app = create_app()

    async def _limited() -> None:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            detail="Trop de tentatives. Réessayez plus tard.",
            headers={"Retry-After": "247"},
        )

    app.add_api_route(LIMITED_PATH, _limited, methods=["PUT"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield client
    get_settings.cache_clear()


def _exposed(response: Response) -> list[str]:
    raw = response.headers.get("access-control-expose-headers", "")
    return [name.strip() for name in raw.split(",") if name.strip()]


@pytest.mark.unit
async def test_allowed_origin_can_read_an_unchanged_retry_after(
    limited_client: AsyncClient,
) -> None:
    response = await limited_client.put(LIMITED_PATH, headers={"Origin": ALLOWED})
    assert response.status_code == 429
    assert response.headers["retry-after"] == "247"
    # Nothing else becomes readable.
    assert _exposed(response) == ["Retry-After"]
    assert response.headers["access-control-allow-origin"] == ALLOWED
    assert response.headers["access-control-allow-credentials"] == "true"


@pytest.mark.unit
async def test_another_origin_still_reads_nothing(limited_client: AsyncClient) -> None:
    response = await limited_client.put(LIMITED_PATH, headers={"Origin": OTHER})
    assert response.status_code == 429
    # Without this header the browser hides the whole answer, exposed headers included.
    assert "access-control-allow-origin" not in response.headers


@pytest.mark.unit
@pytest.mark.parametrize(("origin", "status"), [(ALLOWED, 200), (OTHER, 400)])
async def test_preflight_rules_are_unchanged(
    limited_client: AsyncClient, origin: str, status: int
) -> None:
    response = await limited_client.options(
        LIMITED_PATH,
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "authorization",
        },
    )
    assert response.status_code == status
    assert response.headers.get("access-control-allow-origin") == (
        ALLOWED if origin == ALLOWED else None
    )
    assert "PUT" in response.headers["access-control-allow-methods"]
    assert response.headers["access-control-allow-headers"] == "authorization"
    assert response.headers["access-control-allow-credentials"] == "true"


@pytest.mark.integration
@pytest.mark.parametrize(
    ("method", "limit", "window"),
    [
        ("GET", EVENT_INTEREST_READ_LIMIT, EVENT_INTEREST_READ_WINDOW_SECONDS),
        ("PUT", EVENT_INTEREST_WRITE_LIMIT, EVENT_INTEREST_WRITE_WINDOW_SECONDS),
        ("DELETE", EVENT_INTEREST_WRITE_LIMIT, EVENT_INTEREST_WRITE_WINDOW_SECONDS),
    ],
)
async def test_interest_quota_delay_is_readable_from_the_web_origin(
    new_interest: NewInterest,
    interest_client: AsyncClient,
    method: str,
    limit: int,
    window: int,
) -> None:
    api = await new_interest()
    params = (
        {} if method == "GET" else {"expected_revision": "0", "expected_generation": api.generation}
    )
    for _ in range(limit + 1):
        response = await interest_client.request(
            method, api.url, params=params, headers={**api.citizen.headers, "Origin": ALLOWED}
        )
    assert response.status_code == 429
    assert 0 < int(response.headers["retry-after"]) <= window
    assert _exposed(response) == ["Retry-After"]
    assert response.headers["access-control-allow-origin"] == ALLOWED
