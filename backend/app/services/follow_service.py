"""Citizen follow rules (CITIZEN-FOLLOW-01).

- The follower is always the signed-in citizen; the client never names it.
- Reading and following require a profile the viewer may display (uniform 404).
- Following a suspended account is refused with the same 404; existing relations stay.
- Unfollowing never fails and never reveals anything: whatever the target (unknown,
  private, suspended, pending deletion), the answer is ``following: false``.
- No counter, list, notification or feed effect here.
"""

from __future__ import annotations

import logging
import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.profile_username import is_valid_username_format, normalize_username
from app.models.user import User
from app.repositories.follow_repository import FollowRepository
from app.repositories.profile_repository import ProfileRepository
from app.repositories.user_repository import UserRepository
from app.schemas.follow import FollowStateResponse
from app.services.profile_service import ProfileService

logger = logging.getLogger(__name__)


def _profile_not_found() -> AppError:
    # Same code and wording as ProfileService: an unavailable target is indistinguishable
    # from an unknown or private one.
    return AppError(status_code=404, code="PROFILE_NOT_FOUND", detail="Profil introuvable.")


def _follow_self_error() -> AppError:
    return AppError(
        status_code=422,
        code="FOLLOW_SELF",
        detail="Vous ne pouvez pas vous suivre vous-même.",
    )


class FollowService:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self._follows = FollowRepository(session)
        self._profiles = ProfileRepository(session)
        self._users = UserRepository(session)
        self._profile_service = ProfileService(session)

    async def get_state(self, viewer: User, username: str) -> FollowStateResponse:
        target_id = await self._profile_service.resolve_viewable_user_id(username, viewer=viewer)
        if target_id == viewer.id:
            raise _follow_self_error()
        following = await self._follows.exists(follower_id=viewer.id, followed_id=target_id)
        return FollowStateResponse(following=following)

    async def follow(self, viewer: User, username: str) -> FollowStateResponse:
        target_id = await self._profile_service.resolve_viewable_user_id(username, viewer=viewer)
        if target_id == viewer.id:
            raise _follow_self_error()
        target = await self._users.get_by_id(target_id)
        if target is None or not target.is_active:
            # Same answer as an unknown profile: suspension is not disclosed here.
            raise _profile_not_found()
        await self._follows.insert_if_absent(follower_id=viewer.id, followed_id=target_id)
        await self._session.commit()
        self._log("follow", viewer.id, target_id)
        return FollowStateResponse(following=True)

    async def unfollow(self, viewer: User, username: str) -> FollowStateResponse:
        normalized = normalize_username(username)
        target_id = (
            await self._profiles.get_user_id_by_username_any_state(normalized)
            if is_valid_username_format(normalized)
            else None
        )
        if target_id is not None and target_id != viewer.id:
            await self._follows.delete_pair(follower_id=viewer.id, followed_id=target_id)
            await self._session.commit()
            self._log("unfollow", viewer.id, target_id)
        return FollowStateResponse(following=False)

    @staticmethod
    def _log(action: str, follower_id: uuid.UUID, followed_id: uuid.UUID) -> None:
        # Internal identifiers only — no username, no personal data.
        logger.info(
            "follow_changed action=%s follower_id=%s followed_id=%s",
            action,
            follower_id,
            followed_id,
        )
