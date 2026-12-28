"""Modes d'ouverture des inscriptions — AUTH-04A, borné dans le temps par AUTH-04B.

Une seule source de vérité, côté backend. Auparavant l'état se lisait dans trois
variables indépendantes (`REGISTRATION_ENABLED`, `REGISTRATION_RATE_LIMIT_PER_HOUR`
côté API, `NEXT_PUBLIC_REGISTRATION_ENABLED` côté WEB), qu'il fallait tenir
cohérentes à la main — ce qui a été fait à la main pour le pilote, et ce qui peut
donc être oublié.

Ici le mode décide, et les seuils en découlent. Le frontend ne déclare plus rien :
il lit `GET /auth/registration-status`.

AUTH-04B ajoute la dimension manquante : le temps. `REGISTRATION_CLOSES_AT` était
annoncé au frontend sans jamais être comparé à l'heure — un pilote ouvert « pour
24 h » restait donc ouvert indéfiniment, et seule une intervention humaine le
refermait. La règle tient désormais en une ligne, évaluée à CHAQUE requête :

    open  ⇔  mode == PILOT  et  cutoff valide  et  now < cutoff

Aucun planificateur n'est introduit, et c'est délibéré : une tâche de fond peut
mourir, prendre du retard, ou ne pas exister sur une seconde instance. Une
comparaison faite sur le chemin de la requête, elle, ne peut pas être oubliée.

REGISTRATION-REOPEN-01 ajoute une seule exception, explicite : le mot exact
`never`, avec `REGISTRATION_MODE=pilot` DÉCLARÉ, ouvre un pilote sans échéance.
Une fin absente, illisible, sans fuseau ou approchante reste une faute : elle
ferme et `/ready` la nomme. L'oubli et la décision ne se confondent donc pas.

Un mode déclaré inconnu ferme aussi, et se nomme (`REGISTRATION_MODE`) — il
levait auparavant `ValueError`, soit une erreur 500 sur le statut, l'inscription
et `/ready`.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum

from app.core.config import Settings


class RegistrationMode(StrEnum):
    CLOSED = "closed"
    PILOT = "pilot"
    PUBLIC = "public"


#: Seule valeur de `REGISTRATION_CLOSES_AT` qui ouvre un pilote sans échéance.
#: Comparée exactement (casse et espaces de bord ignorés) : `none`, `null`,
#: `false`, `0` ou une faute de frappe restent illisibles, donc fermants.
OPEN_ENDED_CUTOFF = "never"


@dataclass(frozen=True)
class RegistrationPolicy:
    """Ce que le mode implique, résolu une fois puis lu partout."""

    mode: RegistrationMode
    open: bool
    #: Turnstile exigé : un jeton absent ou invalide refuse l'inscription.
    turnstile_required: bool
    #: Plafond par IP et par heure. Haut en PILOT : une salle entière partage une
    #: seule IP publique derrière le NAT de son établissement.
    ip_hourly_limit: int
    #: Plafond par IP sur une minute, contre l'automatisation en rafale.
    ip_burst_limit: int
    #: Plafond d'inscriptions abouties, toutes IP confondues. Seul garde-fou
    #: contre un robot réparti sur de nombreuses adresses.
    global_hourly_limit: int
    #: Fin de la fenêtre PILOT, en UTC. CONTRAIGNANTE depuis AUTH-04B. Reste
    #: renseignée après l'échéance : le frontend peut alors dire « la fenêtre est
    #: terminée » plutôt que « indisponible », qui enverrait réessayer pour rien.
    #: `None` si le mode n'en porte pas, ou si la valeur est inexploitable.
    closes_at: datetime | None


def parse_registration_cutoff(raw: str) -> datetime | None:
    """Lit `REGISTRATION_CLOSES_AT` et rend un instant UTC, ou `None`.

    Rend `None` — donc ferme, en PILOT — dès que la valeur n'est pas une échéance
    exploitable : absente, illisible, ou **sans fuseau**. Ce dernier cas est le
    plus sournois : prêter UTC d'office à un horodatage naïf, comme le faisait
    l'implémentation précédente, décale silencieusement la fermeture d'une ou
    deux heures. Un instant ambigu n'ouvre rien ; il se corrige.

    Ne lève jamais : l'appelant est sur le chemin d'une requête, et une valeur
    mal saisie doit refermer les inscriptions, pas produire un 500.
    """
    value = (raw or "").strip()
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(UTC)


@dataclass(frozen=True)
class PilotEnd:
    """Fin d'un pilote, lue sans ambiguïté.

    `closes_at` porte l'échéance UTC ; `None` signifie « sans échéance, voulu »
    — jamais « absente » : une fin absente ou illisible ne produit aucun
    `PilotEnd` (voir `read_pilot_end`).
    """

    closes_at: datetime | None


def _is_open_ended_cutoff(raw: str) -> bool:
    return (raw or "").strip().lower() == OPEN_ENDED_CUTOFF


def read_pilot_end(settings: Settings) -> PilotEnd | None:
    """Lecture unique de la fin du pilote, pour la policy ET pour `/ready`.

    Trois issues, et seulement trois :

    - une date avec fuseau → `PilotEnd(closes_at=<UTC>)` ;
    - `never` avec `REGISTRATION_MODE=pilot` déclaré → `PilotEnd(closes_at=None)` ;
    - tout le reste → `None` : inexploitable, donc fermé et signalé.

    `never` exige un mode DÉCLARÉ : par le repli `REGISTRATION_ENABLED`, il
    reste inexploitable, et le booléen historique ne peut toujours pas rouvrir
    sans fin. Ne lève jamais.
    """
    raw = settings.registration_closes_at
    if _is_open_ended_cutoff(raw):
        if _declared_mode(settings) is RegistrationMode.PILOT:
            return PilotEnd(closes_at=None)
        return None
    cutoff = parse_registration_cutoff(raw)
    return None if cutoff is None else PilotEnd(closes_at=cutoff)


def resolve_registration_policy(
    settings: Settings, *, now: datetime | None = None
) -> RegistrationPolicy:
    """Résout la politique pour un instant donné.

    `now` est injectable pour que les bornes se testent à la microseconde sans
    `sleep` ni monkeypatch d'horloge globale. Un seul instant sert à toute la
    résolution : deux lectures d'horloge dans la même décision pourraient tomber
    de part et d'autre de l'échéance.
    """
    mode = _resolve_mode(settings)
    instant = now if now is not None else datetime.now(UTC)
    if instant.tzinfo is None:
        # Comparer un instant naïf à un instant aware lève TypeError en Python.
        # Refuser ici donne un message utile, au lieu d'un 500 sur /register.
        raise ValueError("resolve_registration_policy: `now` doit être aware (UTC)")

    if mode is RegistrationMode.CLOSED:
        return RegistrationPolicy(
            mode=mode,
            open=False,
            turnstile_required=False,
            ip_hourly_limit=settings.registration_rate_limit_per_hour,
            ip_burst_limit=settings.registration_ip_burst_limit,
            global_hourly_limit=settings.registration_global_hourly_limit,
            closes_at=None,
        )

    if mode is RegistrationMode.PILOT:
        fin = read_pilot_end(settings)
        cutoff = None if fin is None else fin.closes_at
        return RegistrationPolicy(
            mode=mode,
            # `cutoff is None` ne vaut ici que pour `never` : une fin absente ou
            # illisible ne produit aucun `PilotEnd`, donc `fin is None`.
            open=fin is not None and (cutoff is None or instant < cutoff),
            # Configurable, mais jamais imposé : un pilote se surveille, et la
            # verification d'adresse reste obligatoire de toute facon.
            turnstile_required=settings.turnstile_required_in_pilot,
            ip_hourly_limit=settings.registration_pilot_ip_hourly_limit,
            ip_burst_limit=settings.registration_ip_burst_limit,
            global_hourly_limit=settings.registration_global_hourly_limit,
            closes_at=cutoff,
        )

    return RegistrationPolicy(
        mode=mode,
        open=True,
        turnstile_required=True,
        # Memes plafonds IP qu'en PILOT : quel que soit le mode, l'IP ne doit
        # jamais etre ce qui empeche une salle entiere de s'inscrire. En PUBLIC
        # les protections reelles sont Turnstile et le plafond global.
        ip_hourly_limit=settings.registration_public_ip_hourly_limit,
        ip_burst_limit=settings.registration_ip_burst_limit,
        global_hourly_limit=settings.registration_global_hourly_limit,
        # Une ouverture publique ne s'arrête pas d'elle-même : ce serait une
        # panne programmée. Seul un pilote se borne dans le temps.
        closes_at=None,
    )


#: Valeurs reconnues de `REGISTRATION_MODE`. Une recherche dans une table, et non
#: `RegistrationMode(valeur)` : celle-ci lève sur une valeur inconnue, et rien ne
#: doit être rattrapé ici — une autre erreur ne serait pas masquée.
_MODES_BY_VALUE: dict[str, RegistrationMode] = {mode.value: mode for mode in RegistrationMode}


def _declared_value(settings: Settings) -> str:
    return (settings.registration_mode or "").strip().lower()


def _declared_mode(settings: Settings) -> RegistrationMode | None:
    """Mode explicitement déclaré, ou `None` s'il est absent ou inconnu."""
    return _MODES_BY_VALUE.get(_declared_value(settings))


def _declared_mode_is_unknown(settings: Settings) -> bool:
    declared = _declared_value(settings)
    return bool(declared) and declared not in _MODES_BY_VALUE


def _resolve_mode(settings: Settings) -> RegistrationMode:
    """Déduit le mode, en respectant l'ancienne variable le temps de la transition.

    `REGISTRATION_MODE` fait autorité dès qu'elle est déclarée. Tant qu'elle ne
    l'est pas, on retombe sur `REGISTRATION_ENABLED`.

    Ce repli mène à PILOT, donc — depuis AUTH-04B — il exige lui aussi une
    échéance valide. C'est volontaire : le booléen historique est exactement ce
    qui a servi à ouvrir le premier pilote, et le laisser ouvrir sans fin
    laisserait intacte la porte que ce ticket ferme.

    Un mode déclaré mais INCONNU ferme (C11), sans jamais retomber sur
    l'ancien booléen : une faute de frappe ne doit pas rouvrir par un autre
    chemin. `registration_config_problems` nomme alors `REGISTRATION_MODE`.
    """
    if _declared_mode_is_unknown(settings):
        return RegistrationMode.CLOSED
    declared = _declared_mode(settings)
    if declared is not None:
        return declared
    return RegistrationMode.PILOT if settings.registration_enabled else RegistrationMode.CLOSED


#: Ce qu'il faut absolument avoir pour ouvrir au public. L'absence de l'un
#: d'eux n'est jamais une raison de desactiver silencieusement une protection :
#: c'est une raison de refuser les inscriptions.
_PUBLIC_REQUIREMENTS: tuple[tuple[str, Callable[[Settings], bool]], ...] = (
    ("TURNSTILE_SITE_KEY", lambda s: bool(s.turnstile_site_key.strip())),
    ("TURNSTILE_SECRET_KEY", lambda s: bool(s.turnstile_secret_key.strip())),
    ("TURNSTILE_EXPECTED_HOSTNAME", lambda s: bool(s.turnstile_expected_hostname.strip())),
    ("RATE_LIMIT_KEY_PEPPER", lambda s: bool(s.rate_limit_key_pepper.strip())),
    ("REDIS_URL", lambda s: bool((s.redis_url or "").strip())),
)

#: Ce qu'exige un PILOT, et rien de plus — les dépendances réelles du parcours.
#:
#: Turnstile en est volontairement absent : un pilote encadré se surveille à la
#: main, et l'exiger rendrait le développement local impraticable sans rien
#: ajouter à la sécurité. `EMAIL_PROVIDER` en est absent aussi, mais pour une
#: autre raison : `Settings` l'impose déjà en `prod` (voir sa validation), et le
#: redemander ici casserait les pilotes locaux qui tournent légitimement avec le
#: fournisseur `console`.
#:
#: Le cutoff figure ici parce qu'un pilote sans fin annoncée PAR ERREUR ne doit
#: pas s'ouvrir. Une échéance simplement DÉPASSÉE n'est pas un défaut de
#: configuration : elle est lisible, et la fenêtre est close — `/ready` reste
#: donc vert, et le frontend annonce une fin plutôt qu'une indisponibilité.
#: `never` sans mode déclaré se signale par `REGISTRATION_MODE`, la variable à
#: corriger, plutôt que par l'échéance, qui est bien écrite.
_PILOT_REQUIREMENTS: tuple[tuple[str, Callable[[Settings], bool]], ...] = (
    (
        "REGISTRATION_CLOSES_AT",
        lambda s: read_pilot_end(s) is not None or _is_open_ended_cutoff(s.registration_closes_at),
    ),
    (
        "REGISTRATION_MODE",
        lambda s: (
            read_pilot_end(s) is not None or not _is_open_ended_cutoff(s.registration_closes_at)
        ),
    ),
    ("RATE_LIMIT_KEY_PEPPER", lambda s: bool(s.rate_limit_key_pepper.strip())),
    ("REDIS_URL", lambda s: bool((s.redis_url or "").strip())),
)


def registration_config_problems(
    settings: Settings, policy: RegistrationPolicy | None = None
) -> list[str]:
    """Noms des reglages manquants qui interdisent d'ouvrir les inscriptions.

    Seuls des NOMS de variables sont rendus, jamais de valeur : la liste est
    destinee a un diagnostic d'exploitation et peut transiter par `/ready`. Un
    cutoff illisible est donc signalé par son nom, sans que son contenu brut
    n'apparaisse nulle part.

    S'applique à PUBLIC et, depuis AUTH-04B, à PILOT — avec des exigences
    distinctes : voir `_PILOT_REQUIREMENTS`. CLOSED n'exige rien, puisqu'il
    n'ouvre rien — sauf s'il résulte d'un mode déclaré inconnu (C11) : la
    fermeture est alors une faute, et `REGISTRATION_MODE` est nommé.
    """
    if _declared_mode_is_unknown(settings):
        return ["REGISTRATION_MODE"]
    resolved = policy or resolve_registration_policy(settings)
    if resolved.mode is RegistrationMode.PUBLIC:
        exigences = _PUBLIC_REQUIREMENTS
    elif resolved.mode is RegistrationMode.PILOT:
        exigences = _PILOT_REQUIREMENTS
    else:
        return []
    return [nom for nom, present in exigences if not present(settings)]
