"""The QA dataset must load on the MIGRATED schema, where direct writes are refused."""

from __future__ import annotations

import pytest
from app.db.seeds.qa_fixtures import seed_qa_fixtures
from httpx import AsyncClient
from sqlalchemy.exc import DBAPIError

from tests.conftest_event_interest import SetFlags, execute, scalar, sessions

pytestmark = pytest.mark.integration


async def test_qa_seed_loads_twice_with_the_barrier_installed(
    interest_client: AsyncClient, set_flags: SetFlags
) -> None:
    for _ in range(2):
        async with sessions()() as session:
            await seed_qa_fixtures(session)
    assert await scalar("SELECT count(*) FROM event_interests") == 1
    # The seed is allowed to write; it does not open the table to anyone else.
    with pytest.raises(DBAPIError, match="write refused"):
        await execute("DELETE FROM event_interests")
