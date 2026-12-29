"""Text search of event discovery (EV-01), apart from ``search_fts`` and ``/search``.

PostgreSQL maintains ``local_events.discovery_vector`` by itself: a generated column, no
trigger. Text and query go through the SAME normalisation, otherwise they stop matching:
« œ » becomes « oe », accents are removed, ASCII punctuation separates words (PostgreSQL
would read « Rock/Jazz » as a file name).

Changing ``DISCOVERY_VECTOR_SQL`` requires a migration: 20261229_0072 holds its own copy.
"""

from __future__ import annotations

from sqlalchemy import TextClause, text

_NORMALIZED = (
    r"regexp_replace(regexp_replace(normalize("
    r"replace(replace({source}, 'œ', 'oe'), 'Œ', 'OE'), NFD), "
    r"'[\u0300-\u036f]', '', 'g'), '[!-/:-@[-`{{-~]+', ' ', 'g')"
)

DISCOVERY_VECTOR_SQL = "to_tsvector('french'::regconfig, {})".format(
    _NORMALIZED.format(source="title || ' ' || coalesce(description, '') || ' ' || location_name")
)

#: Stop words that PostgreSQL no longer recognises without their accent. « été » is left
#: out on purpose: it is also a season.
_STOP_WORDS = r"\m(a|meme|etais|etait|etaient|etions|etiez|etant)\M"

_QUERY_SQL = (
    "plainto_tsquery('french'::regconfig, regexp_replace("
    + _NORMALIZED.format(source="CAST(:discovery_q AS text)")
    + f", '{_STOP_WORDS}', ' ', 'gi'))"
)


def discovery_query(q: str) -> TextClause:
    """Every significant word is required. Stop words alone find nothing."""
    return text(_QUERY_SQL).bindparams(discovery_q=q)
