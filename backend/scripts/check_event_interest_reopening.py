#!/usr/bin/env python3
"""Contrôle à faire AVANT de rouvrir les commandes d'intérêt (PRD-EVENT-INTEREST-01, P7).

Les routes publiques restent fermées pendant le contrôle. Il répond à trois questions, avec
le compte de base de données et le code qui serviront ensuite :

- la génération a-t-elle bien changé depuis la restauration ?
- les commandes émises avant sont-elles refusées ?
- la barrière arrête-t-elle RÉELLEMENT l'écriture d'un ancien serveur ?

Il écrit un compte et un événement fictifs dans UNE transaction, toujours annulée : aucune
donnée d'utilisateur n'est lue ni modifiée, rien ne reste en base.

    python scripts/check_event_interest_reopening.py --previous-generation <uuid>
    python scripts/check_event_interest_reopening.py --first-opening

``<uuid>`` est la génération affichée par la SIMULATION du renouvellement, avant celui-ci.

Codes : 0, tout est vérifié ; 1, ne pas rouvrir ; 2, contrôle refusé, rien n'a été tenté.

Limites : les réglages lus sont ceux de CE processus, pas ceux des autres instances. Un code
0 ne prouve ni que toutes les anciennes instances sont arrêtées, ni que leurs transactions
sont terminées. Un renouvellement oublié n'est vu que si ce contrôle est lancé.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.core.config import get_settings  # noqa: E402
from app.core.errors import AppError  # noqa: E402
from app.core.local_event_constants import LocalEventModerationStatus  # noqa: E402
from app.db.event_interest_barrier import is_barrier_refusal, read_barrier_state  # noqa: E402
from app.models.local_event import EventInterest, LocalEvent  # noqa: E402
from app.models.user import User  # noqa: E402
from app.repositories.event_interest_repository import EventInterestRepository  # noqa: E402
from app.services.event_interest_service import EventInterestService  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.exc import DBAPIError  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Contrôle avant réouverture des commandes d'intérêt ; rien ne reste en base."
    )
    situation = parser.add_mutually_exclusive_group(required=True)
    situation.add_argument(
        "--previous-generation",
        type=uuid.UUID,
        help="Après une restauration : génération relevée avant le renouvellement.",
    )
    situation.add_argument(
        "--first-opening",
        action="store_true",
        help="Première ouverture, sans restauration.",
    )
    return parser


def _refuse(reason: str) -> int:
    print(f"REFUS : {reason}", file=sys.stderr)
    return 2


def _report(label: str, passed: bool) -> bool:
    print(f"{'OK    ' if passed else 'ECHEC '} {label}")
    return passed


async def _fictive_pair(session: AsyncSession) -> tuple[User, uuid.UUID]:
    user = User(
        id=uuid.uuid4(),
        email=f"controle-{uuid.uuid4().hex}@example.com",
        hashed_password="unused",
        full_name="Compte Fictif",
        city="Reims",
    )
    session.add(user)
    await session.flush()
    event = LocalEvent(
        id=uuid.uuid4(),
        created_by_user_id=user.id,
        title="Contrôle fictif",
        city="Reims",
        location_name="Lieu fictif",
        starts_at=datetime.now(UTC) + timedelta(days=1),
        moderation_status=LocalEventModerationStatus.APPROVED.value,
    )
    session.add(event)
    await session.commit()
    event_id = event.id
    # Detached: the service rolls back on a conflict, which would expire these objects.
    session.expunge_all()
    return user, event_id


async def _old_server_is_refused(
    session: AsyncSession, user_id: uuid.UUID, event_id: uuid.UUID
) -> bool:
    """The write of a server that knows neither the revisions nor the marker."""
    try:
        async with session.begin_nested():
            session.add(EventInterest(user_id=user_id, event_id=event_id))
    except DBAPIError as error:
        if not is_barrier_refusal(error):
            raise
        return True
    return False


async def _command_is_refused(
    session: AsyncSession,
    user: User,
    event_id: uuid.UUID,
    *,
    interested: bool,
    revision: int,
    generation: uuid.UUID,
) -> bool:
    try:
        await EventInterestService(session).set_interest(
            user,
            event_id,
            interested=interested,
            expected_revision=revision,
            expected_generation=generation,
        )
    except AppError as error:
        if error.code != "EVENT_INTEREST_REVISION_CONFLICT":
            raise
        return True
    return False


async def _check(session: AsyncSession, previous: uuid.UUID | None) -> bool:
    current = await EventInterestRepository(session).read_generation()
    if current is None:
        return _report("génération présente", False)
    print(f"génération actuelle : {current}")
    if previous is None:
        print("Première ouverture : aucune restauration contrôlée.")
    elif not _report("génération renouvelée depuis la restauration", current != previous):
        return False

    barrier = await (await session.connection()).run_sync(read_barrier_state)
    if not _report("barrière active dans le catalogue", barrier.is_effective):
        return False

    user, event_id = await _fictive_pair(session)
    # Before any accepted command: the marker it sets lasts until the final rollback.
    if not _report(
        "écriture d'un ancien serveur refusée",
        await _old_server_is_refused(session, user.id, event_id),
    ):
        return False
    refused = await _command_is_refused(
        session, user, event_id, interested=True, revision=0, generation=current
    )
    if not _report("commande actuelle acceptée", not refused):
        return False
    if previous is None:
        return True
    # Revision 1 is now current: only the generation can refuse these two commands.
    for label, interested in (("PUT", True), ("DELETE", False)):
        if not _report(
            f"ancien {label} refusé",
            await _command_is_refused(
                session, user, event_id, interested=interested, revision=1, generation=previous
            ),
        ):
            return False
    return True


async def run(args: argparse.Namespace) -> int:
    settings = get_settings()
    if not settings.database_url:
        return _refuse("DATABASE_URL absente.")
    if settings.event_interest_commands_enabled or not settings.event_interest_toggle_closed:
        return _refuse("commandes ou POST ouverts dans cette configuration : les fermer d'abord.")
    engine = create_async_engine(settings.database_url, echo=False, hide_parameters=True)
    try:
        async with engine.connect() as connection:
            # The service commits and rolls back savepoints; this transaction never commits.
            transaction = await connection.begin()
            try:
                await connection.execute(text("SET LOCAL lock_timeout = '5s'"))
                async with AsyncSession(
                    connection,
                    expire_on_commit=False,
                    join_transaction_mode="create_savepoint",
                ) as session:
                    passed = await _check(session, args.previous_generation)
            finally:
                await transaction.rollback()
    finally:
        await engine.dispose()
    print("Contrôle réussi. Un GO reste nécessaire." if passed else "NE PAS ROUVRIR.")
    return 0 if passed else 1


def main() -> int:
    return asyncio.run(run(build_parser().parse_args()))


if __name__ == "__main__":
    raise SystemExit(main())
