"""Démarrage et arrêt des opérations de métadonnées (MEDIA-03), dans un ordre imposé.

## Arrêt — trois étapes, dans cet ordre

1. **Admission fermée** : toute nouvelle opération est refusée sans attente (`closed`,
   repli sans dimensions). Rien n'est soumis, rien n'est construit.
2. **Attente de la fin RÉELLE** des opérations déjà admises, y compris celles dont
   l'appelant a cessé d'attendre. Elle est bornée par les délais réseau du client de
   métadonnées, pas par un délai propre : un délai qui expirerait laisserait des
   clients en cours d'utilisation.
3. **Cache fermé et vidé, clients fermés** : plus aucune opération ne tourne, donc
   aucun client n'est fermé pendant son utilisation ; le cache refuse ensuite toute
   création, donc rien ne peut le repeupler.

`stop_metadata_operations` est BLOQUANTE : le `lifespan` l'appelle par
`asyncio.to_thread`, donc hors de la boucle des requêtes.

## Plusieurs cycles dans le même processus

`start_metadata_operations`, au démarrage de chaque cycle, rouvre le cache puis
l'admission ; le pool est recréé au premier usage, les clients à leur premier besoin.
"""

from __future__ import annotations

import logging

from app.services.story_media import metadata_operations as operations
from app.services.story_media import r2_metadata_store

logger = logging.getLogger(__name__)


def start_metadata_operations() -> None:
    # Le cache d'abord : une opération admise doit trouver un cache ouvert.
    r2_metadata_store.open_metadata_clients()
    operations.metadata_operations.open()


def stop_metadata_operations() -> None:
    """Arrêt ordonné. BLOQUANT : hors de la boucle des requêtes uniquement."""
    limiter = operations.metadata_operations
    limiter.close_admission()
    limiter.wait_until_idle()
    r2_metadata_store.close_metadata_clients()
    logger.info("story_media_metadata_operations_stopped")
