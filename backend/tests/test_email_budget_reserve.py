"""Budget d'e-mails : un refus ne consomme rien — C8, REGISTRATION-REOPEN-01.

Avant ce correctif, `EmailBudget.try_consume` incrémentait le compteur PUIS
comparait au plafond. Une confirmation refusée restait donc comptée : passé le
plafond courant, chaque refus entamait la réserve destinée aux e-mails critiques
(réinitialisation de mot de passe, annulation de suppression). Une vague
d'inscriptions pouvait ainsi priver quelqu'un de la récupération de son compte —
exactement ce que la réserve devait empêcher.

Règles épinglées ici :

1. **Refus avant envoi = rien consommé.** Vérification, incrément et TTL sont une
   seule exécution côté Redis : le script déjà relu du plafond global
   d'inscriptions (`_RESERVE_SLOT`).
2. **Les confirmations n'entament jamais la réserve**, même en rafale concurrente.
3. **Une tentative transmise reste comptée**, quelle qu'en soit l'issue : un envoi
   dont le sort est inconnu (délai dépassé, transport coupé) a pu partir, et le
   rembourser ferait dépasser le quota du fournisseur.
"""

from __future__ import annotations

import asyncio
import os
from datetime import UTC, datetime
from typing import Any

import pytest
from app.core import rate_limit
from app.core.config import Settings
from app.services.email_budget import EmailBudget, EmailCategory, budget_key

_JWT = "dev-only-insecure-jwt-secret-change-in-env-32chars"

#: Jour figé : la clé du compteur ne dépend ni de l'heure réelle ni de minuit.
JOUR = datetime(2026, 12, 18, 13, 0, 0, tzinfo=UTC)


def _settings(**kwargs: Any) -> Settings:
    base: dict[str, Any] = {"JWT_SECRET_KEY": _JWT, "REGISTRATION_MODE": ""}
    base.update(kwargs)
    return Settings(**base)


class _FakeRedis:
    """Doublure Redis fidèle aux deux façons de compter.

    - `incr` / `expire` / `get` : opérations unitaires, comme le client réel.
    - `eval` : n'accepte QUE le script de réservation relu (`_RESERVE_SLOT`) et
      l'exécute sans point de suspension, comme Redis exécute un script Lua :
      d'un bloc, sans qu'aucune autre commande ne s'intercale.

    `entrelace=True` rend la main à la boucle avant chaque commande, pour que des
    requêtes concurrentes s'entremêlent réellement entre deux allers-retours.
    """

    def __init__(self, *, entrelace: bool = False) -> None:
        self.valeurs: dict[str, int] = {}
        self.ttls: dict[str, int] = {}
        self._entrelace = entrelace

    async def _ceder(self) -> None:
        if self._entrelace:
            await asyncio.sleep(0)

    async def get(self, key: str) -> str | None:
        await self._ceder()
        valeur = self.valeurs.get(key)
        return None if valeur is None else str(valeur)

    async def incr(self, key: str) -> int:
        await self._ceder()
        self.valeurs[key] = self.valeurs.get(key, 0) + 1
        return self.valeurs[key]

    async def expire(self, key: str, ttl: int) -> None:
        await self._ceder()
        self.ttls[key] = int(ttl)

    async def eval(self, script: str, numkeys: int, key: str, *args: str) -> int:
        await self._ceder()
        assert script == rate_limit._RESERVE_SLOT, "seul le script de réservation relu est admis"
        assert numkeys == 1
        limite, fenetre = int(args[0]), int(args[1])
        # Exécution atomique : aucun `await` d'ici au retour.
        courant = self.valeurs.get(key, 0)
        if courant >= limite:
            return -1
        rang = courant + 1
        self.valeurs[key] = rang
        if rang == 1 or key not in self.ttls:
            self.ttls[key] = fenetre
        return rang


def _brancher(monkeypatch: pytest.MonkeyPatch, redis: _FakeRedis) -> None:
    monkeypatch.setattr("app.services.email_budget.get_redis_client", lambda: redis)


def _budget(total: int = 20, reserve: int = 10) -> EmailBudget:
    return EmailBudget(_settings(EMAIL_DAILY_BUDGET=total, EMAIL_DAILY_BUDGET_RESERVE=reserve))


# --------------------------------------------- 1. un refus ne consomme rien


@pytest.mark.asyncio
async def test_a_refused_confirmation_consumes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = _FakeRedis()
    _brancher(monkeypatch, redis)
    budget = _budget(total=20, reserve=10)

    accordes = [await budget.try_consume(EmailCategory.ROUTINE, now=JOUR) for _ in range(10)]
    refuses = [await budget.try_consume(EmailCategory.ROUTINE, now=JOUR) for _ in range(5)]

    assert accordes == [True] * 10
    assert refuses == [False] * 5
    assert redis.valeurs[budget_key(JOUR)] == 10, "les 5 refus ne doivent rien avoir compté"


@pytest.mark.asyncio
async def test_a_refused_critical_email_consumes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = _FakeRedis()
    _brancher(monkeypatch, redis)
    budget = _budget(total=3, reserve=1)

    resultats = [await budget.try_consume(EmailCategory.CRITICAL, now=JOUR) for _ in range(6)]

    assert resultats == [True, True, True, False, False, False]
    assert redis.valeurs[budget_key(JOUR)] == 3


@pytest.mark.asyncio
async def test_no_routine_room_at_all_consumes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Budget entièrement réservé : aucune confirmation, et le compteur reste vierge."""
    redis = _FakeRedis()
    _brancher(monkeypatch, redis)
    budget = _budget(total=10, reserve=10)

    assert [await budget.try_consume(EmailCategory.ROUTINE, now=JOUR) for _ in range(4)] == [
        False
    ] * 4
    assert redis.valeurs.get(budget_key(JOUR), 0) == 0
    assert [await budget.try_consume(EmailCategory.CRITICAL, now=JOUR) for _ in range(10)] == [
        True
    ] * 10


# ------------------------------- 2. la réserve critique reste intacte


@pytest.mark.asyncio
async def test_refused_confirmations_cannot_eat_into_the_critical_reserve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _FakeRedis()
    _brancher(monkeypatch, redis)
    budget = _budget(total=20, reserve=10)

    for _ in range(10):
        assert await budget.try_consume(EmailCategory.ROUTINE, now=JOUR) is True
    # Une vague de confirmations au-delà du plafond courant : toutes refusées.
    for _ in range(50):
        assert await budget.try_consume(EmailCategory.ROUTINE, now=JOUR) is False

    critiques = [await budget.try_consume(EmailCategory.CRITICAL, now=JOUR) for _ in range(11)]
    assert critiques == [True] * 10 + [False], "la réserve de 10 doit rester entière"
    assert redis.valeurs[budget_key(JOUR)] == 20


# --------------------------------- 3. la concurrence ne dépasse rien


@pytest.mark.asyncio
async def test_concurrent_requests_never_exceed_the_caps(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = _FakeRedis(entrelace=True)
    _brancher(monkeypatch, redis)
    budget = _budget(total=20, reserve=10)

    courants = await asyncio.gather(
        *(budget.try_consume(EmailCategory.ROUTINE, now=JOUR) for _ in range(60))
    )
    assert sum(courants) == 10, "plafond courant dépassé sous concurrence"
    assert redis.valeurs[budget_key(JOUR)] == 10, "des refus concurrents ont été comptés"

    critiques = await asyncio.gather(
        *(budget.try_consume(EmailCategory.CRITICAL, now=JOUR) for _ in range(30))
    )
    assert sum(critiques) == 10, "la réserve critique doit couvrir exactement 10 envois"
    assert redis.valeurs[budget_key(JOUR)] == 20


@pytest.mark.asyncio
async def test_mixed_concurrent_traffic_keeps_the_reserve(monkeypatch: pytest.MonkeyPatch) -> None:
    """Confirmations et e-mails critiques mêlés : jamais plus de 10 confirmations."""
    redis = _FakeRedis(entrelace=True)
    _brancher(monkeypatch, redis)
    budget = _budget(total=20, reserve=10)

    categories = [EmailCategory.ROUTINE] * 40 + [EmailCategory.CRITICAL] * 5
    resultats = await asyncio.gather(*(budget.try_consume(c, now=JOUR) for c in categories))
    courants = sum(
        r for r, c in zip(resultats, categories, strict=True) if c is EmailCategory.ROUTINE
    )
    critiques = sum(
        r for r, c in zip(resultats, categories, strict=True) if c is EmailCategory.CRITICAL
    )

    assert courants <= 10
    assert critiques == 5, "les e-mails critiques passent tant que le total le permet"
    assert redis.valeurs[budget_key(JOUR)] == courants + critiques <= 20


@pytest.mark.asyncio
async def test_the_counter_still_dies_with_its_day(monkeypatch: pytest.MonkeyPatch) -> None:
    redis = _FakeRedis()
    _brancher(monkeypatch, redis)

    assert await _budget().try_consume(EmailCategory.ROUTINE, now=JOUR) is True
    # 13:00:00 UTC → minuit UTC : 11 heures.
    assert redis.ttls[budget_key(JOUR)] == 11 * 3600


@pytest.mark.asyncio
async def test_an_unreachable_counter_still_defers_without_counting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _RedisEnPanne(_FakeRedis):
        async def eval(self, script: str, numkeys: int, key: str, *args: str) -> int:
            raise ConnectionError("redis down")

    _brancher(monkeypatch, _RedisEnPanne())
    assert await _budget().try_consume(EmailCategory.CRITICAL, now=JOUR) is False
    assert await _budget().try_consume(EmailCategory.ROUTINE, now=JOUR) is False


# ------------------ 4. refus avant envoi ≠ tentative réellement transmise


class _Jetons:
    async def invalidate_unused_for_user(self, _user_id: Any) -> None:
        return None

    async def create(self, **_: Any) -> None:
        return None


class _Utilisateur:
    id = "00000000-0000-0000-0000-000000000001"
    email = "budget-c8@example.com"


def _service(monkeypatch: pytest.MonkeyPatch, settings: Settings) -> Any:
    from app.services.email_verification_service import EmailVerificationService

    service = EmailVerificationService(session=_SessionNeutre(), settings=settings)  # type: ignore[arg-type]
    monkeypatch.setattr(service, "_tokens", _Jetons())
    return service


class _SessionNeutre:
    """Aucune méthode : le chemin d'envoi ne doit pas toucher la session."""


@pytest.mark.asyncio
async def test_a_budget_refusal_never_reaches_the_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    import app.services.email_verification_service as module

    redis = _FakeRedis()
    redis.valeurs[budget_key(datetime.now(UTC))] = 10
    _brancher(monkeypatch, redis)
    envois: list[str] = []

    async def _envoi(**_: Any) -> None:
        envois.append("transmis")

    monkeypatch.setattr(module, "send_email_verification_email", _envoi)
    service = _service(monkeypatch, _settings(EMAIL_DAILY_BUDGET=20, EMAIL_DAILY_BUDGET_RESERVE=10))

    assert await service.issue_and_send(_Utilisateur()) is False
    assert envois == [], "un refus budgétaire ne doit rien transmettre"
    assert redis.valeurs[budget_key(datetime.now(UTC))] == 10, "ni rien consommer"


@pytest.mark.asyncio
async def test_a_transmitted_attempt_with_unknown_outcome_stays_counted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Délai dépassé ou transport coupé : l'e-mail a pu partir — aucun remboursement."""
    import app.services.email_verification_service as module
    from app.integrations.resend_email import EmailDeliveryError

    redis = _FakeRedis()
    _brancher(monkeypatch, redis)

    async def _envoi_incertain(**_: Any) -> None:
        raise EmailDeliveryError("Resend transport failed")

    monkeypatch.setattr(module, "send_email_verification_email", _envoi_incertain)
    service = _service(monkeypatch, _settings(EMAIL_DAILY_BUDGET=20, EMAIL_DAILY_BUDGET_RESERVE=10))

    assert await service.issue_and_send(_Utilisateur()) is False
    assert redis.valeurs[budget_key(datetime.now(UTC))] == 1, "la tentative transmise reste comptée"


# --------------------------------------------- 5. contre un vrai Redis


@pytest.mark.asyncio
async def test_concurrency_against_a_real_redis() -> None:
    """Même propriété, contre le serveur réel : c'est lui qui garantit l'atomicité.

    Ne tourne que si `REDIS_URL` est fourni (pile docker-ci). Ignoré sur un poste
    ou un runner sans Redis : la doublure ci-dessus ne prouve que la logique
    Python, pas l'atomicité du script.

    Le client global n'existe qu'après `init_redis` (posé au démarrage de l'app,
    ou par la fixture `auth_client`) : ce test l'ouvre lui-même, puis le ferme
    dans tous les cas, y compris si une assertion échoue.
    """
    url = os.environ.get("REDIS_URL", "").strip()
    if not url:
        pytest.skip("REDIS_URL absent : atomicité du script non éprouvée contre un vrai Redis")

    from app.core.config import get_settings
    from app.integrations.redis import close_redis, get_redis_client, init_redis

    get_settings.cache_clear()
    # La fixture autouse `reset_async_runtime_state` ferme le client après chaque
    # test : un client déjà ouvert ici serait une fuite d'un autre test.
    assert get_redis_client() is None, "client Redis global déjà ouvert avant ce test"
    try:
        await init_redis(get_settings())
        client = get_redis_client()
        assert client is not None, "init_redis n'a ouvert aucun client malgré REDIS_URL"
        jour = datetime(2000, 1, 3, 12, 0, 0, tzinfo=UTC)
        cle = budget_key(jour)
        await client.delete(cle)
        try:
            budget = _budget(total=20, reserve=10)
            courants = await asyncio.gather(
                *(budget.try_consume(EmailCategory.ROUTINE, now=jour) for _ in range(60))
            )
            critiques = await asyncio.gather(
                *(budget.try_consume(EmailCategory.CRITICAL, now=jour) for _ in range(30))
            )
            assert sum(courants) == 10
            assert sum(critiques) == 10
            assert int(await client.get(cle)) == 20
        finally:
            await client.delete(cle)
    finally:
        await close_redis()
    assert get_redis_client() is None
