"""Dimensions d'AFFICHAGE d'une photo de publication (MEDIA-03-INTRINSIC-DIMENSIONS).

## Pourquoi

Le fil réserve un cadre portrait 4:5 tant qu'il ne connaît pas la photo, puis le
contracte une fois l'image décodée : le texte et les publications suivantes
remontent sous les yeux du lecteur. Connaître les dimensions À L'ENVOI permet de
réserver le bon cadre dès le premier rendu.

## Ce que ce module garantit

- **Aucun pixel décodé.** `Image.open` est paresseux : il lit l'en-tête. L'EXIF est
  lu dans les octets déjà présents (`info["exif"]` pour JPEG et WebP, bloc `eXIf`
  parcouru à la main pour PNG). `Image.getexif()` n'est JAMAIS appelé : sur un PNG
  dont l'EXIF suit les données d'image, il charge l'image entière.
- **Plafond de pixels AVANT toute autre opération.** `MAX_SOURCE_PIXELS` (le même que
  la dérivation des variantes) est vérifié sur la taille de l'en-tête, avant de
  toucher à l'EXIF. L'avertissement « bombe de décompression » de Pillow est traité
  comme un REFUS, jamais ignoré.
- **Dimensions REDRESSÉES, ou rien.** Les orientations EXIF 5 à 8 font pivoter l'image
  d'un quart de tour : largeur et hauteur s'échangent. Ce redressement est appliqué
  par le serveur aux variantes (`image_variants._exif_upright`) et par le navigateur
  à l'original JPEG. Pour un PNG ou un WebP pivoté d'un quart de tour servi en
  ORIGINAL, le comportement des navigateurs n'est pas établi : on ne publie alors
  AUCUNE dimension plutôt qu'une dimension peut-être fausse.
- **Jamais d'exception vers l'appelant.** Une photo illisible n'empêche pas l'envoi :
  elle n'a simplement pas de dimensions. Le motif est journalisé, sans donnée.
"""

from __future__ import annotations

import io
import logging
import struct
import warnings
from dataclasses import dataclass
from typing import Final

from app.services.story_media.image_variants import DERIVABLE_CONTENT_TYPES, MAX_SOURCE_PIXELS
from PIL import Image, UnidentifiedImageError

logger = logging.getLogger(__name__)

#: Balise EXIF « Orientation ».
_EXIF_ORIENTATION_TAG: Final = 0x0112
#: Orientations qui font pivoter l'image d'un quart de tour (5 transposée, 6 rotation
#: 90°, 7 transverse, 8 rotation 270°) : ce sont les seules qui échangent les côtés.
_QUARTER_TURN_ORIENTATIONS: Final = frozenset({5, 6, 7, 8})
#: Formats dont le redressement EXIF de l'ORIGINAL par le navigateur est normalisé
#: et vérifié. Pour les autres, un quart de tour rend les dimensions incertaines.
_BROWSER_UPRIGHTS_ORIGINAL: Final = frozenset({"image/jpeg"})
#: Bord maximal tenu pour cohérent, à l'écriture comme à la relecture.
MAX_DISPLAY_EDGE: Final = 50_000

_PNG_SIGNATURE: Final = b"\x89PNG\r\n\x1a\n"
#: Garde du parcours des blocs PNG : un fichier légitime en a quelques dizaines.
_PNG_MAX_CHUNKS: Final = 10_000


@dataclass(frozen=True)
class DisplaySize:
    width: int
    height: int


class _UnknownOrientation(Exception):
    """L'orientation n'a pas pu être établie : aucune dimension ne sera publiée."""


def is_valid_display_size(width: object, height: object) -> bool:
    """Entiers stricts (un booléen n'en est pas un), positifs, bornés."""
    return all(
        isinstance(value, int) and not isinstance(value, bool) and 0 < value <= MAX_DISPLAY_EDGE
        for value in (width, height)
    )


def read_display_size(data: bytes, content_type: str) -> DisplaySize | None:
    """Largeur et hauteur telles qu'affichées, ou `None` s'il faut s'en passer."""
    if content_type not in DERIVABLE_CONTENT_TYPES:
        return None
    try:
        with warnings.catch_warnings():
            # Au-delà de la limite propre de Pillow, l'avertissement devient un refus.
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as image:
                width, height = image.size
                # Plafond AVANT toute lecture supplémentaire : rien d'autre n'a été lu.
                if width <= 0 or height <= 0 or width * height > MAX_SOURCE_PIXELS:
                    logger.info("story_media_display_size_declined reason=pixels")
                    return None
                raw_exif = image.info.get("exif")
    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ) as exc:
        logger.info("story_media_display_size_declined reason=%s", type(exc).__name__)
        return None

    try:
        if content_type == "image/png" and raw_exif is None:
            raw_exif = _png_exif_chunk(data)
        orientation = _orientation_from_exif(raw_exif)
    except _UnknownOrientation:
        logger.info("story_media_display_size_declined reason=orientation_unknown")
        return None

    if orientation in _QUARTER_TURN_ORIENTATIONS:
        if content_type not in _BROWSER_UPRIGHTS_ORIGINAL:
            logger.info("story_media_display_size_declined reason=orientation_uncertain")
            return None
        width, height = height, width
    if not is_valid_display_size(width, height):
        return None
    return DisplaySize(width=width, height=height)


def _orientation_from_exif(raw: object) -> int | None:
    """Orientation EXIF des octets fournis. `None` si aucun EXIF ou aucune balise."""
    if raw is None:
        return None
    if not isinstance(raw, bytes | bytearray) or not raw:
        raise _UnknownOrientation
    exif = Image.Exif()
    try:
        exif.load(bytes(raw))
    except (OSError, ValueError, KeyError, SyntaxError, struct.error) as exc:
        raise _UnknownOrientation from exc
    value = exif.get(_EXIF_ORIENTATION_TAG)
    if value is None:
        return None
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 8:
        raise _UnknownOrientation
    return value


def _png_exif_chunk(data: bytes) -> bytes | None:
    """Contenu du bloc `eXIf` d'un PNG, où qu'il soit, SANS décompresser l'image.

    Parcours des en-têtes de blocs seulement (longueur, type) jusqu'à `IEND`. Un
    fichier tronqué ou incohérent rend l'orientation inconnue — donc aucune dimension.
    """
    if not data.startswith(_PNG_SIGNATURE):
        raise _UnknownOrientation
    offset = len(_PNG_SIGNATURE)
    for _ in range(_PNG_MAX_CHUNKS):
        if offset + 8 > len(data):
            raise _UnknownOrientation
        length, chunk_type = struct.unpack(">I4s", data[offset : offset + 8])
        start = offset + 8
        end = start + length
        if end + 4 > len(data):
            raise _UnknownOrientation
        if chunk_type == b"eXIf":
            return data[start:end]
        if chunk_type == b"IEND":
            return None
        offset = end + 4  # données + CRC
    raise _UnknownOrientation
