"""Métadonnées de dimensions sur R2 (MEDIA-03) : client DÉDIÉ, délais explicites.

Les originaux et les variantes gardent leur client (`StoryMediaR2Storage`) et ses
réglages, inchangés. Les métadonnées ont le leur, réglé pour échouer VITE : une
métadonnée manquante ne coûte qu'un cadre par défaut, alors qu'un appel qui traîne
occupe une place de `metadata_operations`.

## Durée maximale d'une opération

`MAX_ATTEMPTS` tentatives (tentative initiale comprise, mode `standard` de botocore),
chacune bornée par `CONNECT_TIMEOUT_SECONDS` pour la connexion et `READ_TIMEOUT_SECONDS`
par lecture du socket, plus la pause entre tentatives (moins d'une seconde). Le document
fait moins de 100 octets : une seule lecture suffit, donc `READ_TIMEOUT_SECONDS` borne
la réponse.

⚠️ Pour l'ÉCRITURE, botocore envoie `Expect: 100-continue` et attend jusqu'à 1 s avant
d'envoyer le corps, à chaque tentative. Ce délai n'est pas réglable par `Config`.
Mesuré contre un serveur local muet (botocore 1.43.29) : lecture 4,7 s, écriture
6,6 s. C'est la durée pendant laquelle l'opération garde sa place dans
`metadata_operations` ; l'appelant, lui, n'attend que son propre délai (2 s).

## Échecs

Aucun échec d'appel ne remonte : erreur du service (`ClientError`) ou du transport
(`BotoCoreError` : connexion refusée, délai de connexion ou de lecture, connexion
coupée, réponse tronquée…). Le journal porte le code ou le TYPE de l'erreur, jamais
son message, qui peut contenir l'adresse du stockage ou la clé.

## Client : un par processus et par destination, sûr entre threads

- **Construit dans le pool dédié** (`metadata_operations`), jamais dans la boucle des
  requêtes : la construction a lieu dans une opération ADMISE, donc une requête
  refusée pour saturation ne construit rien, et l'appelant n'attend pas au-delà de son
  délai.
- **Session PRIVÉE** : `boto3.session.Session()` neuve, propre à ce client. La session
  PAR DÉFAUT de boto3 (`boto3.client`), utilisée par les originaux depuis la boucle,
  n'est jamais touchée depuis un thread : deux threads ne la modifient donc jamais
  ensemble.
- **Créé une seule fois**, sous verrou, puis RÉUTILISÉ : un client botocore est sûr
  entre threads une fois créé. Une construction en échec n'est pas retenue ; la
  suivante réessaie.
- **Fermeture** : `close_metadata_clients()`, DERNIÈRE étape de l'arrêt
  (`metadata_lifecycle`), après la fin réelle de toutes les opérations admises : aucun
  client n'est fermé pendant son utilisation. Le cache, une fois fermé, REFUSE toute
  création (`MetadataClientsClosedError` → repli) jusqu'à `open_metadata_clients()`,
  au démarrage du cycle suivant : rien ne peut le repeupler après le nettoyage.
"""

from __future__ import annotations

import hashlib
import logging
import threading
from typing import Any, Final

import boto3  # type: ignore[import-untyped]
from app.core.config import Settings
from app.services.story_media.metadata_operations import MAX_ACTIVE_OPERATIONS
from app.services.story_media.r2_storage import R2Target, require_r2_target
from app.services.story_media.storage_keys import assert_valid_story_media_metadata_key
from botocore.client import Config  # type: ignore[import-untyped]
from botocore.exceptions import (  # type: ignore[import-untyped]
    BotoCoreError,
    ClientError,
)

logger = logging.getLogger(__name__)

CONNECT_TIMEOUT_SECONDS: Final = 1.0
READ_TIMEOUT_SECONDS: Final = 2.0
MAX_ATTEMPTS: Final = 2

_NOT_FOUND_CODES: Final = frozenset({"NoSuchKey", "404", "NotFound"})


def metadata_client_config() -> Config:
    """Réglages réseau des métadonnées, et d'elles seules."""
    return Config(
        signature_version="s3v4",
        connect_timeout=CONNECT_TIMEOUT_SECONDS,
        read_timeout=READ_TIMEOUT_SECONDS,
        # `total_max_attempts` compte la tentative INITIALE ; la clé `max_attempts`,
        # elle, ne compte que les reprises (2 → 3 essais, vérifié contre un serveur muet).
        retries={"total_max_attempts": MAX_ATTEMPTS, "mode": "standard"},
        max_pool_connections=MAX_ACTIVE_OPERATIONS,
    )


def _create_client(target: R2Target) -> Any:
    """Client neuf, issu d'une session PRIVÉE — jamais de la session par défaut."""
    session = boto3.session.Session(
        aws_access_key_id=target.access_key_id,
        aws_secret_access_key=target.secret_access_key,
        region_name="auto",
    )
    return session.client("s3", endpoint_url=target.endpoint, config=metadata_client_config())


class MetadataClientsClosedError(RuntimeError):
    """Cache fermé : l'application s'arrête, aucun client n'est créé."""


_clients_lock = threading.Lock()
#: Empreinte de la destination → client. Une entrée par configuration R2 : une seule
#: en pratique, la configuration ne changeant pas pendant la vie du processus.
_clients: dict[str, Any] = {}
#: Faux entre `close_metadata_clients()` et `open_metadata_clients()`. Protégé par
#: `_clients_lock`, comme `_clients`.
_accepting_clients = True


def _fingerprint(target: R2Target) -> str:
    """Clé du cache : empreinte, pour que le secret n'y figure jamais en clair."""
    material = "\0".join(
        (target.endpoint, target.bucket, target.access_key_id, target.secret_access_key)
    )
    return hashlib.sha256(material.encode()).hexdigest()


def metadata_client(target: R2Target) -> Any:
    """Client des métadonnées pour `target`, créé au premier besoin puis réutilisé.

    Appelée DANS le pool dédié. La création se fait sous verrou : une seule à la fois,
    et jamais deux clients pour la même destination. Un thread qui attend ce verrou
    occupe déjà sa place ; son appelant n'attend que son propre délai.
    """
    key = _fingerprint(target)
    with _clients_lock:
        if not _accepting_clients:
            raise MetadataClientsClosedError("cache des clients de métadonnées fermé")
        client = _clients.get(key)
        if client is None:
            client = _create_client(target)
            _clients[key] = client
        return client


def open_metadata_clients() -> None:
    """Démarrage d'un cycle de l'application : le cache accepte de nouveau les créations."""
    global _accepting_clients
    with _clients_lock:
        _accepting_clients = True


def close_metadata_clients() -> None:
    """Ferme le cache, puis ferme et oublie chaque client.

    ⚠️ Précondition : aucune opération de métadonnées en cours (`metadata_lifecycle`
    l'assure). Le cache est fermé SOUS le verrou, dans la même section que le retrait
    des clients : aucune création ne peut s'intercaler, ni maintenant ni plus tard.
    """
    global _accepting_clients
    with _clients_lock:
        _accepting_clients = False
        clients = list(_clients.values())
        _clients.clear()
    for client in clients:
        try:
            client.close()
        except Exception as exc:
            # À l'arrêt : on journalise et on ferme les autres (type seul, sans message).
            logger.warning("story_media_metadata_client_close_failed error=%s", type(exc).__name__)


class StoryMediaR2MetadataStore:
    """Lit et écrit `derived/meta/…`, et RIEN d'autre : la clé est validée par son
    garde-fou dédié, qui refuse toute clé d'original ou de variante.

    ⚠️ À construire dans le pool dédié (voir `metadata_client`), pas dans la boucle.
    """

    def __init__(self, settings: Settings) -> None:
        target = require_r2_target(settings)
        self._bucket = target.bucket
        self._client = metadata_client(target)

    def read_metadata(self, metadata_key: str) -> bytes | None:
        """Document écrit à l'envoi, ou `None`.

        L'absence est NORMALE (média antérieur, photo sans dimensions) : ni journal, ni
        exception. Tout autre échec est journalisé et vaut absence.
        """
        key = assert_valid_story_media_metadata_key(metadata_key)
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
            body: bytes = response["Body"].read()
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code not in _NOT_FOUND_CODES:
                logger.warning("story_media_metadata_read_failed code=%s", code)
            return None
        except BotoCoreError as exc:
            logger.warning("story_media_metadata_read_failed error=%s", type(exc).__name__)
            return None
        return body

    def write_metadata(self, metadata_key: str, data: bytes) -> None:
        """`put_object` est atomique côté R2. Un échec n'est PAS fatal : la photo
        n'aura simplement pas de dimensions."""
        key = assert_valid_story_media_metadata_key(metadata_key)
        try:
            self._client.put_object(
                Bucket=self._bucket, Key=key, Body=data, ContentType="application/json"
            )
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            logger.warning("story_media_metadata_write_failed code=%s", code)
        except BotoCoreError as exc:
            logger.warning("story_media_metadata_write_failed error=%s", type(exc).__name__)
