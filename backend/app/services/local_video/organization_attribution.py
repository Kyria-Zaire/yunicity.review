"""Rattachement d'une Local Video a une organisation (LOCAL-VIDEO-ORG-AUTHZ-P1).

Aucun parcours produit ne rattache une video a une organisation, et aucune preuve
d'appartenance n'est controlee. Tout `organization_id` non nul est donc refuse aux
deux entrees (initialisation et publication), AVANT toute lecture ou ecriture.

La reponse est identique que l'organisation existe ou non : aucune requete sur
`organizations` n'est faite, donc aucun oracle d'existence.
"""

from __future__ import annotations

import uuid

from app.core.errors import AppError

LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED = "LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED"


def ensure_no_organization_attribution(organization_id: uuid.UUID | None) -> None:
    """Refuse tout rattachement explicite ; absent ou `null` reste accepte."""
    if organization_id is None:
        return
    raise AppError(
        status_code=400,
        code=LOCAL_VIDEO_ORGANIZATION_NOT_SUPPORTED,
        detail="Le rattachement d'une vidéo à une organisation n'est pas disponible.",
    )
