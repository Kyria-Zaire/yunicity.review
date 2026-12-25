#!/usr/bin/env python3
"""Renouvelle la génération des intérêts d'événements (PRD-EVENT-INTEREST-01, P7).

À lancer après CHAQUE restauration de la base, avant de rouvrir les commandes. La
génération est restaurée avec la base : sans ce renouvellement, d'anciennes commandes
redeviennent valables et RIEN ne le détecte.

Ordre : fermer les commandes (EVENT_INTEREST_COMMANDS_ENABLED=false) et le POST ;
vérifier qu'aucune transaction d'intérêt n'est ouverte ; restaurer ; lancer ce script ;
contrôler la barrière si elle est installée ; demander un GO avant de rouvrir. Le script
ne voit pas la configuration du serveur : il ne vérifie PAS que les commandes sont fermées.

Simulation par défaut. L'écriture exige la base et la génération relevées par la simulation :

    python scripts/renew_event_interest_generation.py
    python scripts/renew_event_interest_generation.py --execute \\
        --expected-database <nom> --expected-generation <uuid>
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import uuid
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.core.config import get_settings  # noqa: E402
from app.repositories.event_interest_repository import EventInterestRepository  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Renouvelle la génération des intérêts — simulation par défaut."
    )
    parser.add_argument("--execute", action="store_true", help="Écrire la nouvelle génération.")
    parser.add_argument("--expected-database", help="Obligatoire avec --execute.")
    parser.add_argument("--expected-generation", type=uuid.UUID, help="Obligatoire avec --execute.")
    return parser


def _refuse(reason: str) -> int:
    print(f"REFUS : {reason}", file=sys.stderr)
    return 2


async def run(args: argparse.Namespace) -> int:
    settings = get_settings()
    if not settings.database_url:
        return _refuse("DATABASE_URL absente.")
    engine = create_async_engine(settings.database_url, echo=False, hide_parameters=True)
    try:
        async with AsyncSession(engine) as session:
            database = str(await session.scalar(text("SELECT current_database()")))
            repository = EventInterestRepository(session)
            current = await repository.read_generation()
            print(f"base={database} generation={current}")
            if not args.execute:
                print("Simulation seulement : aucune écriture.")
                return 0
            if args.expected_database != database:
                return _refuse("--expected-database absent ou différent de la base connectée.")
            if args.expected_generation is None or args.expected_generation != current:
                return _refuse("--expected-generation absente ou différente de l'actuelle.")
            renewed = await repository.renew_generation(expected=args.expected_generation)
            if renewed is None:
                return _refuse("la génération a changé entre-temps.")
            await session.commit()
            print(f"Génération renouvelée : {renewed}")
            return 0
    finally:
        await engine.dispose()


def main() -> int:
    return asyncio.run(run(build_parser().parse_args()))


if __name__ == "__main__":
    raise SystemExit(main())
