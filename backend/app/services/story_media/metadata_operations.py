"""Opérations sur les métadonnées de dimensions (MEDIA-03) : bornées, isolées.

## Pourquoi un pool dédié

Lire ou écrire `derived/meta/…` est un appel BLOQUANT (boto3 en R2, disque en local).
Lancées par `asyncio.to_thread`, ces opérations partageaient le pool par défaut avec la
dérivation des variantes, sans aucune limite : sous un stockage lent, les dix lectures
d'une publication survivaient au délai de 2 s et s'accumulaient (mesure du 04/12).

## Les quatre bornes

1. **Pool DÉDIÉ** de `MAX_ACTIVE_OPERATIONS` threads : ni les variantes, ni les
   originaux, ni le reste de l'API ne s'y trouvent, et réciproquement.
2. **Admission sans attente** : une place est prise AVANT de soumettre. Sans place,
   repli IMMÉDIAT (`saturated`) : la photo n'aura pas de dimensions. Le pool ne reçoit
   donc jamais plus de travaux que de places : aucune file d'attente ne grossit.
3. **Place rendue par le THREAD**, quand l'opération se termine réellement, et jamais
   par l'appelant qui renonce. Une opération qui dépasse le délai de l'appelant continue
   donc de compter dans la limite, tant qu'elle tourne.
4. **Attente bornée de l'appelant** (`timeout`). L'opération n'est pas annulée, car un
   thread ne s'annule pas. Sa durée est bornée par les délais réseau explicites du
   client de métadonnées (`r2_metadata_store`).

## Portée : le PROCESSUS

Comme le sémaphore des variantes, la limite vit en mémoire locale : chaque worker
Uvicorn ou chaque instance a la sienne. Le compteur est protégé par un verrou de
`threading`, pas d'`asyncio`, car il est rendu depuis les threads du pool.

## Cycle de vie : ouverte → fermée → (rouverte)

Ouverte à la création, et rouverte par `open()` au démarrage de chaque cycle de
l'application. À l'arrêt (`metadata_lifecycle`) : `close_admission()` refuse toute
nouvelle opération (`closed`, sans attente), puis `wait_until_idle()` attend la fin
RÉELLE de toutes les opérations admises, hors de la boucle des requêtes.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Final, Literal

logger = logging.getLogger(__name__)

#: Opérations de métadonnées simultanées dans CE processus, lectures et écritures
#: confondues. Seize places couvrent une publication de dix photos (le maximum) et
#: les envois concurrents ; au-delà, repli sans dimensions.
MAX_ACTIVE_OPERATIONS: Final = 16

#: Attente maximale de la création d'une publication : toutes ses lectures partent
#: ENSEMBLE et attendent chacune au plus ce délai, donc la création attend au plus ce
#: délai au total. Il ne s'additionne pas par photo.
LOOKUP_WAIT_SECONDS: Final = 2.0

#: Attente maximale de l'envoi d'une photo pour l'écriture de ses dimensions. Sous un
#: stockage normal, l'écriture se termine bien avant : la publication créée juste après
#: trouve ses dimensions. Au-delà, l'envoi répond quand même ; l'écriture continue dans
#: sa place, sous les délais réseau du client de métadonnées.
UPLOAD_WRITE_WAIT_SECONDS: Final = 2.0

#: `closed` : admission refusée parce que l'application s'arrête.
OperationStatus = Literal["done", "saturated", "timeout", "failed", "closed"]


@dataclass(frozen=True)
class OperationOutcome[T]:
    """Issue d'une opération, vue de l'appelant. `value` n'a de sens que pour `done`."""

    status: OperationStatus
    value: T | None = None


class MetadataOperationLimiter:
    def __init__(self, max_active: int, *, thread_name_prefix: str = "story-media-meta") -> None:
        if max_active < 1:
            raise ValueError("max_active doit être au moins 1")
        self._max_active = max_active
        self._thread_name_prefix = thread_name_prefix
        self._lock = threading.Lock()
        # Même verrou : `wait_until_idle` est réveillée par la DERNIÈRE place rendue.
        self._idle = threading.Condition(self._lock)
        self._active = 0
        self._accepting = True
        self._executor: ThreadPoolExecutor | None = None

    @property
    def max_active(self) -> int:
        return self._max_active

    @property
    def active(self) -> int:
        """Opérations admises et pas encore terminées, y compris celles dont
        l'appelant a cessé d'attendre."""
        with self._lock:
            return self._active

    @property
    def accepting(self) -> bool:
        with self._lock:
            return self._accepting

    def _try_acquire(self) -> ThreadPoolExecutor | Literal["saturated", "closed"]:
        with self._lock:
            if not self._accepting:
                return "closed"
            if self._active >= self._max_active:
                return "saturated"
            if self._executor is None:
                # Créé au premier usage de chaque cycle, une seule fois, avec
                # EXACTEMENT autant de threads que de places.
                self._executor = ThreadPoolExecutor(
                    max_workers=self._max_active,
                    thread_name_prefix=self._thread_name_prefix,
                )
            self._active += 1
            return self._executor

    def _release(self) -> None:
        with self._lock:
            self._active -= 1
            if self._active == 0:
                self._idle.notify_all()

    def open(self) -> None:
        """Démarrage d'un cycle de l'application : admission rouverte. Le pool est
        recréé au premier usage."""
        with self._lock:
            self._accepting = True

    def close_admission(self) -> None:
        """Étape 1 de l'arrêt : plus aucune opération admise (`closed`, sans attente).
        Les opérations déjà admises continuent jusqu'à leur fin réelle."""
        with self._lock:
            self._accepting = False

    def wait_until_idle(self) -> None:
        """Étape 2 de l'arrêt, BLOQUANTE : à appeler HORS de la boucle des requêtes
        (`asyncio.to_thread`). Revient quand toutes les opérations admises ont rendu
        leur place, puis libère les threads du pool.

        Pas de délai ici : la durée d'une opération est bornée par les délais réseau
        du client de métadonnées (voir `r2_metadata_store`). Un délai qui expirerait
        laisserait des opérations en cours, donc des clients encore utilisés.
        """
        with self._lock:
            if self._accepting:
                raise RuntimeError("fermer l'admission avant d'attendre le repos")
            while self._active > 0:
                self._idle.wait()
            executor, self._executor = self._executor, None
        if executor is not None:
            # Plus aucun travail admis : les threads sont libres, la jonction est immédiate.
            executor.shutdown(wait=True, cancel_futures=False)

    async def run[T](self, operation: Callable[[], T], *, timeout: float) -> OperationOutcome[T]:
        """Exécute `operation` dans le pool dédié. Ne lève jamais d'exception de
        l'opération : toute issue autre que `done` est un repli sans dimensions."""
        executor = self._try_acquire()
        if isinstance(executor, str):
            # Refus immédiat, rien n'est soumis : `saturated` ou `closed`.
            return OperationOutcome(executor)

        def job() -> T:
            try:
                return operation()
            finally:
                # Rendue ICI, à la fin réelle du travail : jamais par l'appelant.
                self._release()

        try:
            future = asyncio.get_running_loop().run_in_executor(executor, job)
        except RuntimeError as exc:
            # Défensif : pool refusant la soumission (fin de processus). Le travail n'a
            # pas été soumis ; la place est rendue ici.
            self._release()
            logger.warning("story_media_metadata_operation_failed error=%s", type(exc).__name__)
            return OperationOutcome("failed")
        # Un seul point de journalisation des échecs, que l'appelant attende encore
        # ou non. Il consomme aussi l'exception : pas de « never retrieved ».
        future.add_done_callback(_log_failure)

        # `asyncio.wait` n'annule PAS le travail à l'expiration, contrairement à
        # `wait_for` : l'opération continue et garde sa place.
        done, _pending = await asyncio.wait({future}, timeout=timeout)
        if future not in done:
            return OperationOutcome("timeout")
        if future.cancelled() or future.exception() is not None:
            return OperationOutcome("failed")
        return OperationOutcome("done", future.result())


def _log_failure[T](future: asyncio.Future[T]) -> None:
    if future.cancelled():
        return
    exc = future.exception()
    if exc is not None:
        # Le type seul : un message boto3 peut contenir l'adresse du stockage ou la clé.
        logger.warning("story_media_metadata_operation_failed error=%s", type(exc).__name__)


#: Limite unique du processus, partagée par l'envoi et la création.
metadata_operations = MetadataOperationLimiter(MAX_ACTIVE_OPERATIONS)
