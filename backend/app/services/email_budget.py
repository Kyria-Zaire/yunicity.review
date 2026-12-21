"""Budget d'e-mails transactionnels — AUTH-04A.

Le plan d'envoi a un quota journalier. Rien ne le surveillait : une vague
d'inscriptions pouvait l'épuiser, et la personne qui essayait ensuite de
récupérer son mot de passe ne recevait plus rien — sans que quiconque le sache.

Le budget se tient dans un compteur Redis par jour UTC, et sépare deux
catégories :

- **critique** — réinitialisation de mot de passe, sécurité du compte. Peut
  consommer tout le budget, y compris la réserve. C'est le dernier envoi à
  s'éteindre.
- **courant** — vérification d'adresse à l'inscription. S'arrête plus tôt, en
  laissant intacte la réserve.

Épuisement n'est jamais synonyme de perte : le compte est créé, son jeton est en
base, et le renvoi régénère un lien dès que le budget repart.

**Un refus ne consomme rien** (C8, REGISTRATION-REOPEN-01). Le compteur était
incrémenté avant d'être comparé au plafond : chaque confirmation refusée restait
comptée, et une vague d'inscriptions finissait par entamer la réserve critique.
La vérification, l'incrément et le TTL sont désormais une seule exécution côté
Redis — le script de réservation déjà employé par le plafond global.

**Une place accordée n'est jamais rendue.** Elle correspond à une tentative
transmise au fournisseur, ou sur le point de l'être ; si l'envoi échoue ensuite
(délai dépassé, transport coupé, erreur HTTP), son issue réelle est inconnue :
l'e-mail a pu partir et être décompté par le fournisseur. La rembourser ferait
dépasser son quota.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from enum import StrEnum

from app.core.config import Settings
from app.core.rate_limit import reserve_slot_rank
from app.integrations.redis import get_redis_client

logger = logging.getLogger(__name__)

_KEY_PREFIX = "email:budget"


class EmailCategory(StrEnum):
    #: Récupération de compte et sécurité : prioritaire, puise dans la réserve.
    CRITICAL = "critical"
    #: Vérification d'adresse : s'arrête avant d'entamer la réserve.
    ROUTINE = "routine"


def budget_key(now: datetime | None = None) -> str:
    day = (now or datetime.now(UTC)).astimezone(UTC).strftime("%Y%m%d")
    return f"{_KEY_PREFIX}:{day}"


def _seconds_until_utc_midnight(now: datetime) -> int:
    """TTL du compteur : il doit mourir avec le jour qu'il compte."""
    tomorrow = now.astimezone(UTC).date().toordinal() + 1
    midnight = datetime.fromordinal(tomorrow).replace(tzinfo=UTC)
    return max(int((midnight - now.astimezone(UTC)).total_seconds()), 1)


class EmailBudget:
    """Réservation d'un envoi. Fail-CLOSED — voir `try_consume`."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings

    async def try_consume(self, category: EmailCategory, *, now: datetime | None = None) -> bool:
        """Réserve un envoi. Rend False si le budget de la catégorie est épuisé.

        **Fail-CLOSED** (AUTH-04A-CORRECTION-01). Sans compteur lisible, rien ne
        garantit qu'on ne dépasse pas le quota du fournisseur ni qu'on n'envoie
        pas en boucle : une panne de Redis deviendrait une fenêtre d'épuisement
        du quota et de spam. On préfère différer l'envoi — le compte reste créé,
        son jeton est en base, et le renvoi régénère un lien quand Redis revient.

        Seule exception conservée : aucun budget configuré, donc rien à garantir.
        """
        budget = self._settings.email_daily_budget
        if budget <= 0:
            return True

        client = get_redis_client()
        if client is None:
            # Redis non configuré : pas de compteur, donc pas de garantie. Un
            # budget déclaré sans Redis est une erreur de configuration, et on
            # ne l'ignore pas silencieusement.
            logger.warning("email_budget_without_redis budget=%s", budget)
            return False

        instant = now or datetime.now(UTC)
        plafond = (
            budget
            if category is EmailCategory.CRITICAL
            else max(budget - self._settings.email_daily_budget_reserve, 0)
        )

        try:
            # Atomique : une place n'est prise que si le plafond de la catégorie
            # n'est pas atteint. Un refus laisse le compteur intact, de sorte
            # qu'aucune confirmation refusée n'entame la réserve critique.
            used = await reserve_slot_rank(
                client,
                budget_key(instant),
                plafond,
                _seconds_until_utc_midnight(instant),
            )
        except Exception:
            # Injoignable : on ne peut ni compter ni garantir. Differer est le
            # seul comportement qui ne risque ni le quota ni le spam.
            logger.error("email_budget_backend_unavailable", exc_info=True)
            return False

        if used < 0:
            logger.warning(
                "email_budget_exhausted category=%s cap=%s",
                category.value,
                plafond,
            )
            return False

        if plafond and used == plafond - self._settings.email_daily_budget_reserve:
            logger.info("email_budget_reserve_reached used=%s cap=%s", used, plafond)

        return True

    async def consumed_today(self, *, now: datetime | None = None) -> int:
        """Consommation du jour, pour les métriques. Jamais d'identité, un entier."""
        client = get_redis_client()
        if client is None:
            return 0
        try:
            raw = await client.get(budget_key(now))
        except Exception:
            return 0
        return int(raw) if raw else 0
