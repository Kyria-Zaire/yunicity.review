"""MEDIA-03-INTRINSIC-DIMENSIONS — tests unitaires (aucune base de données).

Images FICTIVES générées en mémoire. Couvre : lecture des dimensions d'affichage
(orientations EXIF, formats, garde-fous), clés de métadonnées, inverse strict de l'URL
protégée, conservation et relecture côté serveur, résolution à la création, mappers.
"""

from __future__ import annotations

import asyncio
import io
import logging
import threading
import time
import uuid
import zlib
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from app.core.config import get_settings
from app.core.errors import AppError
from app.models.post import Post
from app.schemas.post import PostCreateRequest, PostMediaItemInput
from app.services import post_media_dimensions
from app.services.feed_post_mapper import _media_items
from app.services.post_composer_mapper import apply_composer_create_payload
from app.services.story_media import display_size_store, image_dimensions, metadata_operations
from app.services.story_media.display_size_store import load_display_size, record_display_size
from app.services.story_media.filesystem_storage import StoryMediaFilesystemStorage
from app.services.story_media.image_dimensions import (
    MAX_DISPLAY_EDGE,
    DisplaySize,
    is_valid_display_size,
    read_display_size,
)
from app.services.story_media.metadata_operations import MetadataOperationLimiter
from app.services.story_media.storage_keys import (
    assert_valid_story_media_metadata_key,
    build_story_media_key,
    parse_story_media_api_url,
    story_media_api_url,
    story_media_metadata_key,
)
from PIL import Image

# ── Images fictives ──────────────────────────────────────────────────────────


def _exif(orientation: int) -> bytes:
    exif = Image.Exif()
    exif[0x0112] = orientation
    return exif.tobytes()


def _image_bytes(fmt: str, size: tuple[int, int], orientation: int | None = None) -> bytes:
    buffer = io.BytesIO()
    kwargs: dict[str, Any] = {}
    if orientation is not None:
        kwargs["exif"] = _exif(orientation)
    Image.new("RGB", size, (40, 90, 160)).save(buffer, format=fmt, **kwargs)
    return buffer.getvalue()


def _png_with_exif_after_idat(size: tuple[int, int], orientation: int) -> bytes:
    data = _image_bytes("PNG", size)
    iend = data.rfind(b"IEND") - 4
    payload = _exif(orientation)
    if payload.startswith(b"Exif\x00\x00"):
        payload = payload[6:]
    chunk = (
        len(payload).to_bytes(4, "big")
        + b"eXIf"
        + payload
        + zlib.crc32(b"eXIf" + payload).to_bytes(4, "big")
    )
    return data[:iend] + chunk + data[iend:]


# ── Lecture des dimensions ───────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("fmt", "mime"), [("JPEG", "image/jpeg"), ("PNG", "image/png"), ("WEBP", "image/webp")]
)
@pytest.mark.parametrize(
    "size", [(600, 800), (800, 600), (500, 500)], ids=["portrait", "paysage", "carre"]
)
def test_reads_portrait_landscape_square(fmt: str, mime: str, size: tuple[int, int]) -> None:
    assert read_display_size(_image_bytes(fmt, size), mime) == DisplaySize(*size)


@pytest.mark.parametrize("orientation", [1, 2, 3, 4])
def test_jpeg_orientations_without_quarter_turn_keep_stored_size(orientation: int) -> None:
    data = _image_bytes("JPEG", (400, 200), orientation)
    assert read_display_size(data, "image/jpeg") == DisplaySize(400, 200)


@pytest.mark.parametrize("orientation", [5, 6, 7, 8])
def test_jpeg_quarter_turn_orientations_swap_sides(orientation: int) -> None:
    """Le navigateur redresse l'original JPEG, le serveur redresse la variante :
    la taille annoncée est la taille REDRESSÉE (vérifié sur Edge, 04/12)."""
    data = _image_bytes("JPEG", (400, 200), orientation)
    assert read_display_size(data, "image/jpeg") == DisplaySize(200, 400)


@pytest.mark.parametrize("orientation", [5, 6, 7, 8])
def test_png_quarter_turn_publishes_nothing(orientation: int) -> None:
    """Edge redresse un PNG si l'EXIF précède les données, pas s'il les suit :
    incertain, donc AUCUNE dimension plutôt qu'une dimension peut-être fausse."""
    before = _image_bytes("PNG", (400, 200), orientation)
    after = _png_with_exif_after_idat((400, 200), orientation)
    assert read_display_size(before, "image/png") is None
    assert read_display_size(after, "image/png") is None


@pytest.mark.parametrize("orientation", [5, 6, 7, 8])
def test_webp_quarter_turn_publishes_nothing(orientation: int) -> None:
    """Edge ne redresse pas l'original WebP, le serveur redresse sa variante :
    photo seule et carrousel se contrediraient. Aucune dimension."""
    data = _image_bytes("WEBP", (400, 200), orientation)
    assert read_display_size(data, "image/webp") is None


@pytest.mark.parametrize(("fmt", "mime"), [("PNG", "image/png"), ("WEBP", "image/webp")])
@pytest.mark.parametrize("orientation", [1, 3])
def test_png_webp_orientations_without_quarter_turn_keep_size(
    fmt: str, mime: str, orientation: int
) -> None:
    assert read_display_size(_image_bytes(fmt, (400, 200), orientation), mime) == DisplaySize(
        400, 200
    )


def test_png_exif_after_idat_is_found_without_decoding() -> None:
    data = _png_with_exif_after_idat((400, 200), 3)
    assert read_display_size(data, "image/png") == DisplaySize(400, 200)


def test_png_path_never_calls_getexif(monkeypatch: pytest.MonkeyPatch) -> None:
    """Sur un PNG dont l'EXIF suit les données, `getexif()` CHARGE l'image entière :
    il ne doit pas être appelé. (Pour un JPEG, c'est Pillow lui-même qui l'appelle à
    l'ouverture, pour la résolution, sans décoder de pixels — voir le test suivant.)"""
    png_before = _image_bytes("PNG", (400, 200), 3)
    png_after = _png_with_exif_after_idat((400, 200), 1)

    def _forbidden(self: Image.Image) -> Image.Exif:
        raise AssertionError("getexif() appelé")

    monkeypatch.setattr(Image.Image, "getexif", _forbidden)
    assert read_display_size(png_before, "image/png") == DisplaySize(400, 200)
    assert read_display_size(png_after, "image/png") == DisplaySize(400, 200)


def test_never_loads_pixels(monkeypatch: pytest.MonkeyPatch) -> None:
    samples = [
        (_image_bytes(fmt, (300, 100), 1), mime)
        for fmt, mime in (("JPEG", "image/jpeg"), ("PNG", "image/png"), ("WEBP", "image/webp"))
    ]

    def _forbidden(self: Image.Image) -> None:
        raise AssertionError("pixels décodés")

    monkeypatch.setattr(Image.Image, "load", _forbidden)
    for data, mime in samples:
        assert read_display_size(data, mime) == DisplaySize(300, 100)


def test_pixel_cap_is_checked_before_reading_exif(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(image_dimensions, "MAX_SOURCE_PIXELS", 1_000)

    def _forbidden(raw: object) -> int | None:
        raise AssertionError("EXIF lu avant le plafond")

    monkeypatch.setattr(image_dimensions, "_orientation_from_exif", _forbidden)
    assert read_display_size(_image_bytes("JPEG", (400, 200), 6), "image/jpeg") is None


def test_decompression_bomb_warning_is_a_refusal(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 1_000)
    assert read_display_size(_image_bytes("PNG", (400, 200)), "image/png") is None


@pytest.mark.parametrize(
    ("data", "mime"),
    [
        (b"", "image/jpeg"),
        (b"not an image at all", "image/png"),
        (bytes.fromhex("ffd8ffe0") + b"\x00" * 12, "image/jpeg"),
        (_image_bytes("JPEG", (10, 10)), "video/mp4"),
    ],
    ids=["vide", "corrompu", "jpeg-tronque", "type-video"],
)
def test_unreadable_or_non_photo_publishes_nothing(data: bytes, mime: str) -> None:
    assert read_display_size(data, mime) is None


def test_truncated_png_without_iend_publishes_nothing() -> None:
    data = _image_bytes("PNG", (400, 200))
    assert read_display_size(data[:-12], "image/png") is None


def test_invalid_exif_orientation_value_publishes_nothing() -> None:
    exif = Image.Exif()
    exif[0x0112] = 42
    buffer = io.BytesIO()
    Image.new("RGB", (400, 200)).save(buffer, format="JPEG", exif=exif.tobytes())
    assert read_display_size(buffer.getvalue(), "image/jpeg") is None


@pytest.mark.parametrize(
    ("width", "height", "valid"),
    [
        (1, 1, True),
        (MAX_DISPLAY_EDGE, 10, True),
        (0, 10, False),
        (-1, 10, False),
        (MAX_DISPLAY_EDGE + 1, 10, False),
        (True, 10, False),
        (10.0, 10, False),
        ("10", 10, False),
        (None, 10, False),
        (10, None, False),
    ],
)
def test_is_valid_display_size(width: object, height: object, valid: bool) -> None:
    assert is_valid_display_size(width, height) is valid


# ── Clés et URL ──────────────────────────────────────────────────────────────

USER = uuid.UUID("1a1a1a1a-1111-4111-8111-11111111abcd")
MEDIA = uuid.UUID("2b2b2b2b-2222-4222-8222-22222222cdef")
PREFIX = "/api/v1"


@pytest.mark.parametrize("ext", [".jpg", ".png", ".webp"])
def test_metadata_key_derives_from_validated_photo_key(ext: str) -> None:
    key = build_story_media_key(USER, MEDIA, ext)
    assert story_media_metadata_key(key) == f"derived/meta/{USER}/{MEDIA}.json"


@pytest.mark.parametrize("ext", [".mp4", ".webm"])
def test_metadata_key_refuses_video(ext: str) -> None:
    with pytest.raises(AppError) as excinfo:
        story_media_metadata_key(build_story_media_key(USER, MEDIA, ext))
    assert excinfo.value.status_code == 415


@pytest.mark.parametrize(
    "key",
    [
        f"derived/card/{USER}/{MEDIA}.json",
        f"derived/meta/{USER}/{MEDIA}.jpg",
        f"derived/meta/../{USER}/{MEDIA}.json",
        f"stories/{USER}/{MEDIA}.json",
        f"derived/meta/{USER}/not-a-uuid.json",
    ],
)
def test_metadata_key_validator_is_closed(key: str) -> None:
    with pytest.raises(AppError):
        assert_valid_story_media_metadata_key(key)


def test_parse_api_url_accepts_only_the_current_protected_form() -> None:
    url = story_media_api_url(PREFIX, build_story_media_key(USER, MEDIA, ".jpg"))
    assert parse_story_media_api_url(PREFIX, url) == (USER, f"{MEDIA}.jpg")


@pytest.mark.parametrize(
    "url",
    [
        f"https://evil.example/api/v1/story-media/{USER}/{MEDIA}.jpg",
        f"https://cdn.example.com/stories/{USER}/{MEDIA}.jpg",
        f"/api/v1/story-media/{USER}/{MEDIA}.jpg?variant=card",
        f"/api/v1/story-media/{USER}/extra/{MEDIA}.jpg",
        f"/api/v1/story-media/not-a-uuid/{MEDIA}.jpg",
        f"/api/v1/story-media/{str(USER).upper()}/{MEDIA}.jpg",
        f"/api/v1/story-media/{USER.hex}/{MEDIA}.jpg",
        f"/api/v1/story-media/{USER}/..",
        f"/api/v1/story-media/{USER}/{MEDIA}.gif",
        f"/api/v2/story-media/{USER}/{MEDIA}.jpg",
    ],
)
def test_parse_api_url_rejects_everything_else(url: str) -> None:
    assert parse_story_media_api_url(PREFIX, url) is None


# ── Conservation côté serveur (stockage local) ───────────────────────────────


@pytest.fixture
def fs_storage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[StoryMediaFilesystemStorage]:
    root = tmp_path / "story-media"
    root.mkdir()
    monkeypatch.setenv("APP_ENV", "dev")
    monkeypatch.setenv("STORY_MEDIA_STORAGE_BACKEND", "filesystem")
    monkeypatch.setenv("STORY_MEDIA_UPLOAD_DIR", str(root))
    monkeypatch.delenv("RAILWAY_ENVIRONMENT", raising=False)
    monkeypatch.delenv("RAILWAY_PROJECT_ID", raising=False)
    get_settings.cache_clear()
    yield StoryMediaFilesystemStorage(get_settings())
    get_settings.cache_clear()


KEY = build_story_media_key(USER, MEDIA, ".jpg")


def _metadata_path(storage: StoryMediaFilesystemStorage) -> Path:
    return storage._dest_for_metadata_key(story_media_metadata_key(KEY))


def test_round_trip_is_atomic_and_carries_the_media_key(
    fs_storage: StoryMediaFilesystemStorage,
) -> None:
    record_display_size(fs_storage, KEY, DisplaySize(1200, 900))
    path = _metadata_path(fs_storage)
    assert path.is_file()
    assert [p.name for p in path.parent.iterdir()] == [path.name]  # aucun .tmp résiduel
    assert f'"key":"{KEY}"' in path.read_text(encoding="utf-8")
    assert load_display_size(fs_storage, KEY) == DisplaySize(1200, 900)


def test_absent_metadata_is_silent(
    fs_storage: StoryMediaFilesystemStorage, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO)
    assert load_display_size(fs_storage, KEY) is None
    assert "display_size" not in caplog.text


@pytest.mark.parametrize(
    "document",
    [
        b"{not json",
        b'{"v":2,"key":"%s","width":10,"height":10}' % KEY.encode(),
        b'{"v":1,"key":"stories/%s/%s.png","width":10,"height":10}'
        % (str(USER).encode(), str(MEDIA).encode()),
        b'{"v":1,"key":"%s","width":true,"height":10}' % KEY.encode(),
        b'{"v":1,"key":"%s","width":0,"height":10}' % KEY.encode(),
        b'{"v":1,"key":"%s","width":-5,"height":10}' % KEY.encode(),
        b'{"v":1,"key":"%s","width":50001,"height":10}' % KEY.encode(),
        b'{"v":1,"key":"%s","width":10}' % KEY.encode(),
        b"[1, 2]",
    ],
    ids=[
        "json",
        "version",
        "autre-media",
        "booleen",
        "zero",
        "negatif",
        "trop-grand",
        "un-seul",
        "liste",
    ],
)
def test_corrupt_or_foreign_metadata_falls_back(
    fs_storage: StoryMediaFilesystemStorage,
    caplog: pytest.LogCaptureFixture,
    document: bytes,
) -> None:
    caplog.set_level(logging.WARNING)
    path = _metadata_path(fs_storage)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(document)
    assert load_display_size(fs_storage, KEY) is None
    assert "story_media_display_size_load_failed" in caplog.text


def test_storage_errors_never_propagate(
    fs_storage: StoryMediaFilesystemStorage,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def _boom(*_args: object) -> None:
        raise OSError("disque indisponible")

    monkeypatch.setattr(fs_storage, "write_metadata", _boom)
    monkeypatch.setattr(fs_storage, "read_metadata", _boom)
    caplog.set_level(logging.WARNING)
    record_display_size(fs_storage, KEY, DisplaySize(10, 10))
    assert load_display_size(fs_storage, KEY) is None
    assert "story_media_display_size_store_failed" in caplog.text
    assert "story_media_display_size_load_failed" in caplog.text


# ── Résolution à la création ─────────────────────────────────────────────────


def _item(url: str, media_type: str = "image") -> PostMediaItemInput:
    return PostMediaItemInput(url=url, media_type=media_type)  # type: ignore[arg-type]


@pytest.fixture
def fresh_limiter(monkeypatch: pytest.MonkeyPatch) -> MetadataOperationLimiter:
    """Limite NEUVE : une lecture lente laissée par un test ne gêne pas le suivant."""
    limiter = MetadataOperationLimiter(metadata_operations.MAX_ACTIVE_OPERATIONS)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    return limiter


@pytest.mark.asyncio
async def test_resolve_attaches_only_the_uploaders_own_photos(
    fs_storage: StoryMediaFilesystemStorage,
) -> None:
    settings = get_settings()
    own = story_media_api_url(settings.api_v1_prefix, KEY)
    other_user = uuid.uuid4()
    other_key = build_story_media_key(other_user, uuid.uuid4(), ".jpg")
    other = story_media_api_url(settings.api_v1_prefix, other_key)
    record_display_size(fs_storage, KEY, DisplaySize(800, 600))
    record_display_size(fs_storage, other_key, DisplaySize(300, 300))
    video = story_media_api_url(
        settings.api_v1_prefix, build_story_media_key(USER, uuid.uuid4(), ".mp4")
    )

    sizes = await post_media_dimensions.resolve_display_sizes(
        settings,
        USER,
        [
            _item(own),
            _item(other),
            _item(video, "video"),
            _item(f"https://cdn.example.com/stories/{USER}/{MEDIA}.jpg"),
        ],
    )
    assert sizes == {own: DisplaySize(800, 600)}


@pytest.mark.asyncio
async def test_resolve_slow_storage_does_not_block(
    fs_storage: StoryMediaFilesystemStorage,
    fresh_limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings = get_settings()
    own = story_media_api_url(settings.api_v1_prefix, KEY)

    def _slow(*_args: object) -> DisplaySize:
        time.sleep(1.0)
        return DisplaySize(1, 1)

    monkeypatch.setattr(post_media_dimensions, "load_display_size_for", _slow)
    monkeypatch.setattr(metadata_operations, "LOOKUP_WAIT_SECONDS", 0.05)
    caplog.set_level(logging.WARNING)
    started = time.monotonic()
    assert await post_media_dimensions.resolve_display_sizes(settings, USER, [_item(own)]) == {}
    assert time.monotonic() - started < 0.9
    assert "post_media_dimensions_degraded photos=1 saturated=0 timeout=1 failed=0" in caplog.text
    # La lecture continue après l'expiration et garde sa place jusqu'à sa fin.
    assert fresh_limiter.active == 1


@pytest.mark.asyncio
async def test_resolve_under_saturation_returns_at_once_without_dimensions(
    fs_storage: StoryMediaFilesystemStorage,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings = get_settings()
    own = story_media_api_url(settings.api_v1_prefix, KEY)
    record_display_size(fs_storage, KEY, DisplaySize(800, 600))
    limiter = MetadataOperationLimiter(1)
    monkeypatch.setattr(metadata_operations, "metadata_operations", limiter)
    release = threading.Event()
    blocker = asyncio.create_task(limiter.run(lambda: release.wait(5), timeout=5))
    while limiter.active == 0:
        await asyncio.sleep(0.01)
    caplog.set_level(logging.WARNING)
    try:
        started = time.monotonic()
        sizes = await post_media_dimensions.resolve_display_sizes(settings, USER, [_item(own)])
        assert time.monotonic() - started < 0.5
    finally:
        release.set()
    await blocker
    assert sizes == {}
    assert "post_media_dimensions_degraded photos=1 saturated=1 timeout=0 failed=0" in caplog.text
    # Récupération : la place rendue, la même publication obtient ses dimensions.
    assert await post_media_dimensions.resolve_display_sizes(settings, USER, [_item(own)]) == {
        own: DisplaySize(800, 600)
    }


@pytest.mark.asyncio
async def test_resolve_unexpected_error_keeps_the_other_photos(
    fs_storage: StoryMediaFilesystemStorage,
    fresh_limiter: MetadataOperationLimiter,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    settings = get_settings()
    good_key = build_story_media_key(USER, uuid.uuid4(), ".png")
    good = story_media_api_url(settings.api_v1_prefix, good_key)
    bad = story_media_api_url(settings.api_v1_prefix, KEY)
    record_display_size(fs_storage, good_key, DisplaySize(640, 480))
    real_load = display_size_store.load_display_size_for

    def _flaky(settings: Any, key: str) -> DisplaySize | None:
        if key == KEY:
            raise RuntimeError("réseau")
        return real_load(settings, key)

    monkeypatch.setattr(post_media_dimensions, "load_display_size_for", _flaky)
    caplog.set_level(logging.WARNING)
    sizes = await post_media_dimensions.resolve_display_sizes(
        settings, USER, [_item(bad), _item(good)]
    )
    assert sizes == {good: DisplaySize(640, 480)}
    assert "story_media_metadata_operation_failed error=RuntimeError" in caplog.text
    assert "post_media_dimensions_degraded photos=2 saturated=0 timeout=0 failed=1" in caplog.text


@pytest.mark.asyncio
async def test_resolve_without_candidate_never_touches_storage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _forbidden(_settings: object) -> None:
        raise AssertionError("stockage construit sans candidat")

    monkeypatch.setattr(display_size_store, "build_metadata_storage", _forbidden)
    settings = get_settings()
    assert (
        await post_media_dimensions.resolve_display_sizes(
            settings, USER, [_item("https://cdn.example.com/photo.jpg")]
        )
        == {}
    )


# ── Mappers ──────────────────────────────────────────────────────────────────


def _new_post() -> Post:
    return Post(author_type="citizen", author_id=uuid.uuid4(), type="post", body="x")


P1 = "/media/photo-1.jpg"
P2 = "/media/photo-2.jpg"
VIDEO = "/media/clip.mp4"


def test_create_payload_without_sizes_is_unchanged() -> None:
    post = _new_post()
    payload = PostCreateRequest(body="x", media_urls=[_item(P1), _item(VIDEO, "video")])
    apply_composer_create_payload(post, payload)
    assert post.media_urls == [
        {"url": P1, "media_type": "image"},
        {"url": VIDEO, "media_type": "video"},
    ]


def test_create_payload_attaches_server_sizes_to_photos_only() -> None:
    post = _new_post()
    payload = PostCreateRequest(
        body="x",
        media_urls=[_item(P1), _item(P2), _item(P1, "video")],
    )
    apply_composer_create_payload(post, payload, display_sizes={P1: DisplaySize(200, 400)})
    assert post.media_urls == [
        {"url": P1, "media_type": "image", "width": 200, "height": 400},
        {"url": P2, "media_type": "image"},
        {"url": P1, "media_type": "video"},
    ]


def test_client_supplied_dimensions_are_ignored_by_the_schema() -> None:
    payload = PostCreateRequest.model_validate(
        {"body": "x", "media_urls": [{"url": P1, "media_type": "image", "width": 9, "height": 1}]}
    )
    assert payload.media_urls[0].model_dump() == {"url": P1, "media_type": "image"}


def test_feed_reads_stored_sizes_defensively() -> None:
    post = cast(
        Post,
        SimpleNamespace(
            media_urls=[
                {"url": "/ok.jpg", "media_type": "image", "width": 1200, "height": 800},
                {"url": "/old.jpg", "media_type": "image"},
                {"url": "/bool.jpg", "media_type": "image", "width": True, "height": 800},
                {"url": "/str.jpg", "media_type": "image", "width": "1200", "height": 800},
                {"url": "/one.jpg", "media_type": "image", "width": 1200},
                {"url": "/big.jpg", "media_type": "image", "width": 60_000, "height": 800},
                {"url": "/v.mp4", "media_type": "video", "width": 1920, "height": 1080},
            ]
        ),
    )
    sizes = {item.url: (item.width, item.height) for item in _media_items(post)}
    assert sizes == {
        "/ok.jpg": (1200, 800),
        "/old.jpg": (None, None),
        "/bool.jpg": (None, None),
        "/str.jpg": (None, None),
        "/one.jpg": (None, None),
        "/big.jpg": (None, None),
        "/v.mp4": (None, None),
    }
