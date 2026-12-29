"""Map Post ORM to API feed/post DTOs (TICKET-402)."""

from __future__ import annotations

import uuid
from typing import Literal

from app.core.flash_offer import build_flash_snapshot
from app.models.post import Post
from app.schemas.feed import (
    FeedAuthor,
    FeedCreatorContentMeta,
    FeedEventMeta,
    FeedLocation,
    FeedMediaItem,
    FeedOfferMeta,
    FeedPostItem,
)
from app.schemas.post import PostResponse
from app.services.neighborhood_summary import resolve_feed_neighborhood_summary
from app.services.post_composer_mapper import to_composer_meta_response
from app.services.story_media.image_dimensions import is_valid_display_size


def _event_meta(post: Post, *, interested_by_me: bool = False) -> FeedEventMeta | None:
    if post.local_event_id is None or post.local_event is None:
        return None
    event = post.local_event
    return FeedEventMeta(
        local_event_id=post.local_event_id,
        starts_at=event.starts_at,
        ends_at=event.ends_at,
        location_name=event.location_name,
        district=event.district,
        event_type=event.event_type,
        interested_by_me=interested_by_me,
    )


def _creator_content_meta(post: Post) -> FeedCreatorContentMeta | None:
    if post.partner_creator_content_id is None:
        return None
    content = post.partner_creator_content
    published_at = content.moderated_at if content is not None else None
    return FeedCreatorContentMeta(
        partner_creator_content_id=post.partner_creator_content_id,
        published_at=published_at,
    )


def _offer_meta(post: Post) -> FeedOfferMeta | None:
    if post.partner_offer_id is None or post.partner_offer is None:
        return None
    offer = post.partner_offer
    flash = build_flash_snapshot(offer)
    return FeedOfferMeta(
        partner_offer_id=post.partner_offer_id,
        valid_from=offer.valid_from,
        valid_until=offer.valid_until,
        offer_type=offer.offer_type,
        is_flash=flash.is_flash,
        flash_ends_at=flash.flash_ends_at,
        remaining_hours=flash.remaining_hours,
        remaining_minutes=flash.remaining_minutes,
    )


def _location(post: Post) -> FeedLocation | None:
    point = post.location_point
    if point is None:
        return None
    return FeedLocation(latitude=point["latitude"], longitude=point["longitude"])


def _media_items(post: Post) -> list[FeedMediaItem]:
    """Liste ORDONNÉE des médias d'une publication (MEDIA-MULTI-PHOTO-01).

    L'ordre de la colonne est l'ordre de publication : il est conservé tel
    quel, c'est lui que l'auteur a choisi.

    Les doublons d'URL sont écartés : chaque média affiché déclenche sa propre
    résolution autorisée côté client, et deux tuiles pour un même fichier
    paieraient deux fois le même appel sans rien montrer de plus.

    Une publication dont la colonne est vide rend une liste VIDE — et non un
    repli fabriqué depuis `media_url` : deviner le `media_type` d'un média
    historique reviendrait à inventer une donnée. Le client retombe alors sur
    `media_url`, exactement comme avant.
    """
    items: list[FeedMediaItem] = []
    seen: set[str] = set()
    for entry in post.media_urls or []:
        if not isinstance(entry, dict):
            continue
        raw_url = entry.get("url")
        url = raw_url.strip() if isinstance(raw_url, str) else ""
        if not url or url in seen:
            continue
        seen.add(url)
        media_type: Literal["image", "video"] = (
            "video" if entry.get("media_type") == "video" else "image"
        )
        # MEDIA-03 : valeurs STOCKÉES relues défensivement — entiers stricts, bornés,
        # les deux ou aucune, et jamais pour une vidéo. Sinon : repli actuel du client.
        raw_width, raw_height = entry.get("width"), entry.get("height")
        width: int | None = None
        height: int | None = None
        if (
            media_type == "image"
            and is_valid_display_size(raw_width, raw_height)
            and isinstance(raw_width, int)
            and isinstance(raw_height, int)
        ):
            width, height = raw_width, raw_height
        items.append(FeedMediaItem(url=url, media_type=media_type, width=width, height=height))
    return items


def to_feed_item(
    post: Post,
    *,
    author: FeedAuthor,
    liked_by_me: bool,
    interested_event_ids: set[uuid.UUID] | None = None,
) -> FeedPostItem:
    interested = interested_event_ids or set[uuid.UUID]()
    event_interested = (
        post.local_event_id in interested if post.local_event_id is not None else False
    )
    return FeedPostItem(
        id=post.id,
        type=post.type,
        author=author,
        city=post.city,
        title=post.title,
        body=post.body,
        media_url=post.media_url,
        media_urls=_media_items(post),
        location=_location(post),
        like_count=post.like_count,
        comment_count=post.comment_count,
        liked_by_me=liked_by_me,
        offer=_offer_meta(post),
        event=_event_meta(post, interested_by_me=event_interested),
        creator_content=_creator_content_meta(post),
        neighborhood_summary=resolve_feed_neighborhood_summary(post),
        created_at=post.created_at,
        updated_at=post.updated_at,
    )


def to_post_response(
    post: Post,
    *,
    author: FeedAuthor,
    liked_by_me: bool,
) -> PostResponse:
    return PostResponse(
        id=post.id,
        type=post.type,
        author=author,
        city=post.city,
        title=post.title,
        body=post.body,
        media_url=post.media_url,
        location=_location(post),
        like_count=post.like_count,
        comment_count=post.comment_count,
        is_active=post.is_active,
        liked_by_me=liked_by_me,
        offer=_offer_meta(post),
        event=_event_meta(post, interested_by_me=False),
        creator_content=_creator_content_meta(post),
        neighborhood_summary=resolve_feed_neighborhood_summary(post),
        composer=to_composer_meta_response(post),
        created_at=post.created_at,
        updated_at=post.updated_at,
    )


def city_priority_for_post(post: Post, user_city: str | None) -> int:
    if not user_city or not post.city:
        return 0
    return 1 if post.city.strip().lower() == user_city.strip().lower() else 0
