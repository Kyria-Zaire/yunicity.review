"""Pilote sans échéance, voulu et déclaré — REGISTRATION-REOPEN-01.

AUTH-04B a posé la règle « un pilote sans fin annoncée ne s'ouvre pas ». Elle
reste vraie pour une fin absente, illisible ou ambiguë **par erreur**. Ce ticket
ajoute la seule exception assumée : le mot exact `never`, avec
`REGISTRATION_MODE=pilot` déclaré explicitement.

Trois propriétés structurent ce fichier :

1. **Volontaire ≠ oubli.** `never` ouvre ; une valeur vide, illisible, sans
   fuseau ou approchante ferme, et `/ready` nomme la variable fautive.
2. **Rien d'autre ne bouge.** Turnstile, plafonds, `closed`, `public` et le
   format du statut restent ceux du pilote daté.
3. **Un mode inconnu ferme proprement (C11).** Auparavant il levait `ValueError`
   et produisait une erreur 500 sur le statut, l'inscription et `/ready`.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from app.core.config import Settings
from app.core.registration_mode import (
    RegistrationMode,
    registration_config_problems,
    resolve_registration_policy,
)

_JWT = "dev-only-insecure-jwt-secret-change-in-env-32chars"

#: Instant de référence. `never` doit tenir bien au-delà de toute date réelle.
MAINTENANT = datetime(2026, 12, 18, 13, 0, 0, tzinfo=UTC)
TRES_LOIN = datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC)

#: Mots qui ressemblent à une ouverture sans fin sans en être une. Aucun ne doit
#: ouvrir : seul le mot exact compte.
_APPROCHANTS = (
    "none",
    "null",
    "false",
    "0",
    "nevr",
    "never!",
    "nev er",
    "jamais",
    "illimité",
    "open-ended",
    "forever",
)

#: Le contrat public du statut. Ce ticket ne doit ni ajouter ni retirer de champ.
_CHAMPS_STATUT = {
    "open",
    "mode",
    "turnstile_required",
    "turnstile_site_key",
    "closes_at",
    "temporarily_unavailable",
}


def _settings(**kwargs: Any) -> Settings:
    """Mode et échéance TOUJOURS explicites, pour ne rien hériter de l'hôte."""
    base: dict[str, Any] = {
        "JWT_SECRET_KEY": _JWT,
        "REGISTRATION_CLOSES_AT": "",
        "REGISTRATION_MODE": "",
    }
    base.update(kwargs)
    return Settings(**base)


def _pilote_complet(cutoff: str, **kwargs: Any) -> Settings:
    base: dict[str, Any] = {
        "REGISTRATION_MODE": "pilot",
        "REGISTRATION_CLOSES_AT": cutoff,
        "RATE_LIMIT_KEY_PEPPER": "pepper-reopen01",
        "REDIS_URL": "redis://127.0.0.1:6379/1",
    }
    base.update(kwargs)
    return _settings(**base)


def _public_complet(**kwargs: Any) -> Settings:
    base: dict[str, Any] = {
        "REGISTRATION_MODE": "public",
        "TURNSTILE_SITE_KEY": "site",
        "TURNSTILE_SECRET_KEY": "secret",
        "TURNSTILE_EXPECTED_HOSTNAME": "preview.yunicity.city",
        "RATE_LIMIT_KEY_PEPPER": "pepper-reopen01",
        "REDIS_URL": "redis://127.0.0.1:6379/1",
    }
    base.update(kwargs)
    return _settings(**base)


# ------------------------------------------------- ouverture sans échéance


def test_an_explicit_never_opens_a_declared_pilot_without_deadline() -> None:
    settings = _pilote_complet("never")

    for instant in (MAINTENANT, MAINTENANT + timedelta(days=3650), TRES_LOIN):
        policy = resolve_registration_policy(settings, now=instant)
        assert policy.mode is RegistrationMode.PILOT
        assert policy.open is True, f"`never` doit rester ouvert à {instant.isoformat()}"
        assert policy.closes_at is None

    assert registration_config_problems(settings) == []


@pytest.mark.parametrize("brut", ["NEVER", "Never", " never ", "\tnever\n"])
def test_never_ignores_case_and_surrounding_whitespace(brut: str) -> None:
    settings = _pilote_complet(brut)
    policy = resolve_registration_policy(settings, now=MAINTENANT)

    assert policy.open is True
    assert policy.closes_at is None
    assert registration_config_problems(settings, policy) == []


@pytest.mark.parametrize("brut", _APPROCHANTS)
def test_a_near_miss_stays_closed_and_names_the_cutoff(brut: str) -> None:
    settings = _pilote_complet(brut)
    policy = resolve_registration_policy(settings, now=MAINTENANT)
    manquants = registration_config_problems(settings, policy)

    assert policy.open is False, f"{brut!r} ne doit jamais ouvrir"
    assert policy.closes_at is None
    assert manquants == ["REGISTRATION_CLOSES_AT"]
    assert all(brut.strip() not in nom for nom in manquants if brut.strip())


def test_an_empty_cutoff_is_still_a_mistake_not_an_open_ended_pilot() -> None:
    """La distinction exigée : l'oubli ferme et se signale, `never` ouvre."""
    oubli = _pilote_complet("")
    voulu = _pilote_complet("never")

    assert resolve_registration_policy(oubli, now=MAINTENANT).open is False
    assert registration_config_problems(oubli) == ["REGISTRATION_CLOSES_AT"]
    assert resolve_registration_policy(voulu, now=MAINTENANT).open is True
    assert registration_config_problems(voulu) == []


def test_the_legacy_flag_cannot_open_indefinitely_even_with_never() -> None:
    """`never` exige un mode DÉCLARÉ : l'ancien booléen ne rouvre pas sans fin."""
    settings = _settings(
        REGISTRATION_ENABLED=True,
        REGISTRATION_CLOSES_AT="never",
        RATE_LIMIT_KEY_PEPPER="p",
        REDIS_URL="redis://x",
    )
    policy = resolve_registration_policy(settings, now=MAINTENANT)

    assert policy.mode is RegistrationMode.PILOT
    assert policy.open is False
    assert policy.closes_at is None
    assert registration_config_problems(settings, policy) == ["REGISTRATION_MODE"]


def test_a_dated_pilot_is_unchanged() -> None:
    echeance = MAINTENANT + timedelta(days=7)
    settings = _pilote_complet(echeance.isoformat())

    avant = resolve_registration_policy(settings, now=echeance - timedelta(microseconds=1))
    pile = resolve_registration_policy(settings, now=echeance)

    assert avant.open is True
    assert avant.closes_at == echeance
    assert pile.open is False
    assert pile.closes_at == echeance
    assert registration_config_problems(settings, pile) == []


# ------------------------------------------------------ rien d'autre ne bouge


def test_closed_mode_ignores_never() -> None:
    settings = _settings(REGISTRATION_MODE="closed", REGISTRATION_CLOSES_AT="never")
    policy = resolve_registration_policy(settings, now=MAINTENANT)

    assert policy.mode is RegistrationMode.CLOSED
    assert policy.open is False
    assert policy.closes_at is None
    assert registration_config_problems(settings, policy) == []


def test_public_mode_ignores_never() -> None:
    settings = _public_complet(REGISTRATION_CLOSES_AT="never")
    policy = resolve_registration_policy(settings, now=MAINTENANT)

    assert policy.mode is RegistrationMode.PUBLIC
    assert policy.open is True
    assert policy.turnstile_required is True
    assert policy.closes_at is None
    assert registration_config_problems(settings, policy) == []


def test_public_mode_still_demands_cloudflare_with_never() -> None:
    settings = _public_complet(REGISTRATION_CLOSES_AT="never", TURNSTILE_SECRET_KEY="")
    assert registration_config_problems(settings) == ["TURNSTILE_SECRET_KEY"]


def test_an_open_ended_pilot_keeps_turnstile_optional() -> None:
    defaut = resolve_registration_policy(_pilote_complet("never"), now=MAINTENANT)
    exige = resolve_registration_policy(
        _pilote_complet("never", TURNSTILE_REQUIRED_IN_PILOT=True), now=MAINTENANT
    )

    assert defaut.turnstile_required is False
    assert exige.turnstile_required is True


def test_an_open_ended_pilot_still_needs_its_real_dependencies() -> None:
    settings = _pilote_complet("never", RATE_LIMIT_KEY_PEPPER="", REDIS_URL="")
    assert registration_config_problems(settings) == ["RATE_LIMIT_KEY_PEPPER", "REDIS_URL"]


def test_an_open_ended_pilot_has_exactly_the_limits_of_a_dated_pilot() -> None:
    date = (MAINTENANT + timedelta(days=7)).isoformat()
    sans_fin = resolve_registration_policy(_pilote_complet("never"), now=MAINTENANT)
    borne = resolve_registration_policy(_pilote_complet(date), now=MAINTENANT)

    assert sans_fin.ip_hourly_limit == borne.ip_hourly_limit
    assert sans_fin.ip_burst_limit == borne.ip_burst_limit
    assert sans_fin.global_hourly_limit == borne.global_hourly_limit
    assert sans_fin.turnstile_required == borne.turnstile_required


def test_policy_and_readiness_read_the_cutoff_the_same_way() -> None:
    """Un seul analyseur, trois états : `/ready` ne peut pas diverger de la policy.

    Avant l'échéance, « ouvert » et « signalé » s'excluent toujours : un `/ready`
    vert sur une valeur que la policy juge illisible ferait croire à un pilote
    ouvrable qui ne s'ouvrira jamais.
    """
    date = (MAINTENANT + timedelta(days=1)).isoformat()
    for brut in (date, "never", "NEVER", "", "naif-2026", "2026-12-25T14:00:00", *_APPROCHANTS):
        settings = _pilote_complet(brut)
        ouvert = resolve_registration_policy(settings, now=MAINTENANT).open
        signale = "REGISTRATION_CLOSES_AT" in registration_config_problems(settings)
        assert ouvert is not signale, f"policy et readiness divergent sur {brut!r}"


# ------------------------------------------------------- C11 : mode inconnu


@pytest.mark.parametrize("brut", ["pilote", "close", "opened", "true", "public!", "pilot,public"])
def test_an_unknown_mode_closes_and_is_named(brut: str) -> None:
    settings = _pilote_complet("never", REGISTRATION_MODE=brut)
    policy = resolve_registration_policy(settings, now=MAINTENANT)
    manquants = registration_config_problems(settings, policy)

    assert policy.mode is RegistrationMode.CLOSED
    assert policy.open is False
    assert policy.turnstile_required is False
    assert policy.closes_at is None
    assert manquants == ["REGISTRATION_MODE"]
    assert all(brut not in nom for nom in manquants)


def test_an_unknown_mode_never_falls_back_to_the_legacy_flag() -> None:
    """Un mode déclaré mais faux ne doit pas laisser l'ancien booléen ouvrir."""
    settings = _settings(
        REGISTRATION_MODE="pilote",
        REGISTRATION_ENABLED=True,
        REGISTRATION_CLOSES_AT=(MAINTENANT + timedelta(days=1)).isoformat(),
        RATE_LIMIT_KEY_PEPPER="p",
        REDIS_URL="redis://x",
    )
    policy = resolve_registration_policy(settings, now=MAINTENANT)

    assert policy.mode is RegistrationMode.CLOSED
    assert policy.open is False
    assert registration_config_problems(settings, policy) == ["REGISTRATION_MODE"]


def test_a_known_mode_in_another_case_is_still_read() -> None:
    settings = _pilote_complet("never", REGISTRATION_MODE=" PILOT ")
    assert resolve_registration_policy(settings, now=MAINTENANT).open is True


def test_an_unknown_mode_does_not_swallow_other_errors() -> None:
    """Le traitement de C11 est ciblé : une horloge naïve reste une erreur."""
    settings = _pilote_complet("never", REGISTRATION_MODE="pilote")
    with pytest.raises(ValueError, match="aware"):
        resolve_registration_policy(settings, now=datetime(2026, 12, 18, 13, 0, 0))


# ------------------------------------------------------------------ routes


class _ServiceInterdit:
    def __init__(self, *_: Any, **__: Any) -> None:
        raise AssertionError("AuthService instancie")


class _SessionInterdite:
    def __getattr__(self, nom: str) -> Any:
        raise AssertionError(f"acces base interdit : session.{nom}")


_CHARGE_VALIDE = {
    "email": "pilote-sans-fin@example.com",
    "password": "Un-Mot-De-Passe-Solide-42",
    "full_name": "Sonde Sans Fin",
    "city": "reims",
}


def _app(
    monkeypatch: pytest.MonkeyPatch,
    *,
    mode: str,
    cutoff: str,
    dependances: bool = True,
) -> Any:
    from app.core.config import get_settings

    monkeypatch.setenv("JWT_SECRET_KEY", _JWT)
    monkeypatch.setenv("REGISTRATION_MODE", mode)
    monkeypatch.setenv("REGISTRATION_CLOSES_AT", cutoff)
    if dependances:
        # Aucune connexion n'est ouverte : limitation et Redis sont bouchonnés.
        monkeypatch.setenv("RATE_LIMIT_KEY_PEPPER", "pepper-reopen01")
        monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:6379/15")
    else:
        monkeypatch.delenv("RATE_LIMIT_KEY_PEPPER", raising=False)
        monkeypatch.delenv("REDIS_URL", raising=False)
    get_settings.cache_clear()

    from app.main import create_app

    return create_app()


async def _get(application: Any, chemin: str) -> Any:
    from httpx import ASGITransport, AsyncClient

    transport = ASGITransport(app=application)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get(chemin)


def _neutraliser_limites(
    monkeypatch: pytest.MonkeyPatch, *, service: type = _ServiceInterdit
) -> list[str]:
    import app.api.v1.auth as auth_module

    appels: list[str] = []

    async def _rate_limit(*_: Any, **__: Any) -> None:
        appels.append("enforce_rate_limit")

    async def _reserve(*_: Any, **__: Any) -> bool:
        appels.append("reserve_slot")
        return True

    async def _release(*_: Any, **__: Any) -> None:
        appels.append("release_slot")

    monkeypatch.setattr(auth_module, "enforce_rate_limit", _rate_limit)
    monkeypatch.setattr(auth_module, "reserve_slot", _reserve)
    monkeypatch.setattr(auth_module, "release_slot", _release)
    monkeypatch.setattr(auth_module, "AuthService", service)
    return appels


async def _post_register(application: Any) -> Any:
    from app.db.session import get_db
    from httpx import ASGITransport, AsyncClient

    async def _session() -> Any:
        yield _SessionInterdite()

    application.dependency_overrides[get_db] = _session
    transport = ASGITransport(app=application)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.post("/api/v1/auth/register", json=_CHARGE_VALIDE)


@pytest.mark.asyncio
async def test_the_status_announces_an_open_ended_pilot(monkeypatch: pytest.MonkeyPatch) -> None:
    reponse = await _get(
        _app(monkeypatch, mode="pilot", cutoff="never"), "/api/v1/auth/registration-status"
    )

    assert reponse.status_code == 200
    corps = reponse.json()
    assert set(corps) == _CHAMPS_STATUT, "le format du statut ne doit pas changer"
    assert corps["open"] is True
    assert corps["mode"] == "pilot"
    assert corps["closes_at"] is None
    assert corps["temporarily_unavailable"] is False
    assert corps["turnstile_required"] is False
    assert corps["turnstile_site_key"] is None


@pytest.mark.asyncio
async def test_registration_passes_the_barrier_of_an_open_ended_pilot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Contre-épreuve : la requête dépasse la barrière des 403 et atteint la création."""
    appels = _neutraliser_limites(monkeypatch)
    application = _app(monkeypatch, mode="pilot", cutoff="never")

    with pytest.raises(AssertionError, match="AuthService instancie"):
        await _post_register(application)
    assert "reserve_slot" in appels, "le plafond global doit toujours s'appliquer"


@pytest.mark.asyncio
async def test_ready_is_green_for_an_open_ended_pilot(monkeypatch: pytest.MonkeyPatch) -> None:
    import app.api.v1.health as health_module

    async def _redis_ok() -> str:
        return "ok"

    monkeypatch.setattr(health_module, "check_redis", _redis_ok)
    reponse = await _get(_app(monkeypatch, mode="pilot", cutoff="never"), "/api/v1/ready")

    assert reponse.status_code == 200
    assert reponse.json()["checks"]["registration_config"] == []


@pytest.mark.asyncio
async def test_manual_closure_of_an_open_ended_pilot(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fermer = `REGISTRATION_MODE=closed` : fermé, annoncé comme tel, sans faute."""
    appels = _neutraliser_limites(monkeypatch)
    application = _app(monkeypatch, mode="closed", cutoff="never")

    statut = (await _get(application, "/api/v1/auth/registration-status")).json()
    assert statut["open"] is False
    assert statut["mode"] == "closed"
    assert statut["temporarily_unavailable"] is False

    reponse = await _post_register(application)
    assert reponse.status_code == 403
    assert reponse.json()["code"] == "REGISTRATION_CLOSED"
    assert appels == []


@pytest.mark.asyncio
async def test_replacing_never_by_a_past_date_ends_the_window_without_a_fault(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    passe = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
    statut = (
        await _get(
            _app(monkeypatch, mode="pilot", cutoff=passe), "/api/v1/auth/registration-status"
        )
    ).json()

    assert statut["open"] is False
    assert statut["mode"] == "pilot"
    assert statut["temporarily_unavailable"] is False
    assert statut["closes_at"] is not None


@pytest.mark.asyncio
async def test_an_unknown_mode_is_announced_as_unavailable_not_a_500(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reponse = await _get(
        _app(monkeypatch, mode="pilote", cutoff="never"), "/api/v1/auth/registration-status"
    )

    assert reponse.status_code == 200
    corps = reponse.json()
    assert set(corps) == _CHAMPS_STATUT
    assert corps["open"] is False
    assert corps["mode"] == "closed"
    assert corps["temporarily_unavailable"] is True
    assert "pilote" not in reponse.text


@pytest.mark.asyncio
async def test_ready_names_an_unknown_mode_instead_of_failing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reponse = await _get(
        _app(monkeypatch, mode="pilote", cutoff="never", dependances=False), "/api/v1/ready"
    )

    assert reponse.status_code == 200
    corps = reponse.json()
    assert corps["status"] == "degraded"
    assert corps["checks"]["registration_config"] == ["REGISTRATION_MODE"]
    assert "pilote" not in reponse.text


@pytest.mark.asyncio
async def test_registration_with_an_unknown_mode_is_refused_before_anything_happens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    appels = _neutraliser_limites(monkeypatch)
    reponse = await _post_register(_app(monkeypatch, mode="pilote", cutoff="never"))

    assert reponse.status_code == 403
    assert reponse.json()["code"] == "REGISTRATION_CLOSED"
    assert appels == []
