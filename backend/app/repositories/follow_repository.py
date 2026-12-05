"""Follow relation persistence (CITIZEN-FOLLOW-01).

Writes are idempotent at the SQL level so that repeated or concurrent requests
never raise: following uses ``ON CONFLICT DO NOTHING`` on the pair constraint,
unfollowing is a plain conditional ``DELETE``.
"""

from __future__ import annotations

import uuid

from sqlalchemy import delete, exists, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.user_follow import UserFollow


class FollowRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def exists(self, *, follower_id: uuid.UUID, followed_id: uuid.UUID) -> bool:
        result = await self._session.scalar(
            select(
                exists().where(
                    UserFollow.follower_id == follower_id,
                    UserFollow.followed_id == followed_id,
                )
            )
        )
        return bool(result)

    async def insert_if_absent(self, *, follower_id: uuid.UUID, followed_id: uuid.UUID) -> None:
        statement = (
            insert(UserFollow)
            .values(id=uuid.uuid4(), follower_id=follower_id, followed_id=followed_id)
            .on_conflict_do_nothing(constraint="uq_user_follows_pair")
        )
        await self._session.execute(statement)

    async def delete_pair(self, *, follower_id: uuid.UUID, followed_id: uuid.UUID) -> None:
        await self._session.execute(
            delete(UserFollow).where(
                UserFollow.follower_id == follower_id,
                UserFollow.followed_id == followed_id,
            )
        )
