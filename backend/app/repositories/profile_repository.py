"""User profile persistence."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.profile_username import pick_available_username
from app.models.user import User
from app.models.user_profile import ProfileVisibility, UserProfile, UserProfileUsernameHistory


class ProfileRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def username_exists(self, username: str) -> bool:
        normalized = username.lower()
        current = await self._session.scalar(
            select(UserProfile.id)
            .where(func.lower(UserProfile.username) == normalized)
            .limit(1)
        )
        if current is not None:
            return True
        historical = await self._session.scalar(
            select(UserProfileUsernameHistory.user_id)
            .where(func.lower(UserProfileUsernameHistory.username) == normalized)
            .limit(1)
        )
        return historical is not None

    async def get_by_user_id_for_update(self, user_id: uuid.UUID) -> UserProfile | None:
        result = await self._session.execute(
            select(UserProfile)
            .where(UserProfile.user_id == user_id)
            .with_for_update()
        )
        return result.scalar_one_or_none()

    async def get_by_user_id(self, user_id: uuid.UUID) -> UserProfile | None:
        result = await self._session.execute(
            select(UserProfile).where(UserProfile.user_id == user_id)
        )
        return result.scalar_one_or_none()

    async def get_public_identity(self, user_id: uuid.UUID) -> UserProfile | None:
        """Profil d'un utilisateur pour AFFICHAGE PUBLIC, par identifiant.

        Rend `None` pour un compte dont la suppression est demandée. Les
        appelants ont déjà un repli neutre pour ce cas — « Citoyen », sans
        pseudonyme ni avatar — de sorte que le contenu reste affiché tandis que
        l'identité disparaît, sans nouvelle logique de rendu.

        Distinct de `get_by_user_id`, qui sert aussi à lire SON PROPRE profil :
        y poser le filtre casserait des chemins internes légitimes.
        """
        result = await self._session.execute(
            select(UserProfile)
            .join(User, User.id == UserProfile.user_id)
            .where(
                UserProfile.user_id == user_id,
                User.deletion_requested_at.is_(None),
            )
        )
        return result.scalar_one_or_none()

    async def list_public_identities(self, user_ids: list[uuid.UUID]) -> list[UserProfile]:
        """Version groupée de `get_public_identity`, pour éviter le N+1."""
        if not user_ids:
            return []
        result = await self._session.execute(
            select(UserProfile)
            .join(User, User.id == UserProfile.user_id)
            .where(
                UserProfile.user_id.in_(user_ids),
                User.deletion_requested_at.is_(None),
            )
        )
        return list(result.scalars().all())

    async def list_by_user_ids(self, user_ids: list[uuid.UUID]) -> list[UserProfile]:
        if not user_ids:
            return []
        result = await self._session.execute(
            select(UserProfile).where(UserProfile.user_id.in_(user_ids))
        )
        return list(result.scalars().all())

    async def get_by_username(self, username: str) -> UserProfile | None:
        """Résolution PUBLIQUE d'un profil par son pseudonyme.

        Point d'entrée unique des quatre routes publiques — profil, publications,
        contributions, tribus — d'où le filtre ici plutôt que répété dans chaque
        service, où il finirait par manquer à l'une d'elles.

        Un compte dont la suppression est demandée n'est plus résolu : son
        identité disparaît des parcours publics (AUTH-02A). Ses contenus, eux,
        ne sont pas touchés — rien n'est supprimé pendant le délai de grâce, et
        les commentaires ou publications d'autrui qui s'y rattachent restent
        entiers.
        """
        result = await self._session.execute(
            select(UserProfile)
            .join(User, User.id == UserProfile.user_id)
            .where(
                UserProfile.username == username,
                User.deletion_requested_at.is_(None),
            )
        )
        return result.scalar_one_or_none()

    async def get_user_id_by_username_any_state(self, username: str) -> uuid.UUID | None:
        """Résolution INTERNE pseudonyme → identifiant, quel que soit l'état du compte.

        Réservée au retrait d'un suivi (CITIZEN-FOLLOW-01) : un citoyen doit pouvoir
        cesser de suivre un compte suspendu ou en cours de suppression. Ne renvoie
        **qu'un identifiant**, jamais un profil, et ne doit alimenter aucune réponse :
        l'appelant répond de la même façon que la cible existe ou non.
        """
        user_id: uuid.UUID | None = await self._session.scalar(
            select(UserProfile.user_id).where(UserProfile.username == username)
        )
        return user_id

    async def create_for_user(
        self,
        *,
        user_id: uuid.UUID,
        email: str,
        full_name: str,
        city: str | None,
        display_name: str | None = None,
    ) -> UserProfile:
        username = await pick_available_username(
            self.username_exists,
            full_name=full_name,
            email=email,
            user_id=user_id,
        )
        profile = UserProfile(
            user_id=user_id,
            username=username,
            display_name=(display_name or full_name).strip() or None,
            city=city.strip() if city else None,
            interests=[],
            visibility=ProfileVisibility.PUBLIC,
            onboarding_completed=False,
            onboarding_step="city",
            preferred_language="fr",
            notification_preferences={
                "social": True,
                "passport": True,
                "offers": True,
            },
        )
        self._session.add(profile)
        await self._session.flush()
        return profile

    async def update_fields(
        self,
        profile: UserProfile,
        *,
        fields: dict[str, Any],
    ) -> UserProfile:
        for key, value in fields.items():
            setattr(profile, key, value)
        await self._session.flush()
        return profile
