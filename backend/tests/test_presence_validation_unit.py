"""Unit tests for 01C pure helpers (PASSPORT-PRESENCE-01C, ADR § 7, PRD § 6). No I/O.

Covers the local safe parser (rule C5), the versioned fingerprint (E5), the minimised
preview (E6) and the window / expiry boundaries (B8, E2).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import unicodedata
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from app.core import presence_credentials as pc
from app.core.presence_constants import (
    PRESENCE_AGENT_BODY_MAX_BYTES,
    PRESENCE_CONFIRM_ACTION,
    PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH,
    PRESENCE_ERROR_RESPONSES,
    PRESENCE_PERSISTED_REJECTIONS,
    PresenceErrorCode,
    PresenceSource,
)
from app.core.presence_request import (
    AgentCredential,
    parse_confirmation_body,
    parse_resolve_body,
)
from app.core.presence_rules import (
    is_expired,
    is_within_window,
    mask_passport_number,
    participant_display_name,
    participant_initial,
)

# Test-only values, not secrets of any environment.
PEPPER = "unit-test-presence-pepper-0123456789abcdef"
OTHER_PEPPER = "another-unit-test-presence-pepper-0123456789"
MARKER = "SECRET-MARKER-7f3a"
OPERATION_ID = "0b6f0d1e-4c1a-4f0e-9d3b-2a7c5e8f9a10"


def _confirm(**overrides: object) -> bytes:
    body: dict[str, object] = {
        "client_operation_id": OPERATION_ID,
        "credential": {"type": "manual", "value": "ABCD-1234"},
    }
    body.update(overrides)
    return json.dumps(body).encode()


# --- local safe parser (rule C5) ---------------------------------------------------


def test_valid_bodies_are_parsed() -> None:
    parsed = parse_confirmation_body(_confirm())
    assert parsed is not None
    assert parsed.client_operation_id == uuid.UUID(OPERATION_ID)
    assert parsed.credential == AgentCredential(type="manual", value="ABCD-1234")
    resolved = parse_resolve_body(b'{"credential": {"type": "qr", "value": "YNCP2:abc"}}')
    assert resolved == AgentCredential(type="qr", value="YNCP2:abc")


def test_clear_value_is_redacted_from_repr() -> None:
    credential = AgentCredential(type="qr", value=MARKER)
    assert MARKER not in repr(credential)
    parsed = parse_confirmation_body(_confirm(credential={"type": "manual", "value": MARKER}))
    assert parsed is not None and MARKER not in repr(parsed)


@pytest.mark.parametrize(
    "raw",
    [
        # value of the wrong type
        _confirm(credential={"type": "qr", "value": {"nested": MARKER}}),
        _confirm(credential={"type": "qr", "value": [MARKER]}),
        _confirm(credential={"type": "qr", "value": 12345678}),
        _confirm(credential={"type": "qr", "value": None}),
        _confirm(credential={"type": "qr", "value": True}),
        # value too long or empty
        _confirm(credential={"type": "qr", "value": MARKER * 20}),
        _confirm(
            credential={"type": "qr", "value": "x" * (PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH + 1)}
        ),
        _confirm(credential={"type": "qr", "value": ""}),
        # wrong envelope
        _confirm(credential=MARKER),
        _confirm(credential=[{"type": "qr", "value": MARKER}]),
        _confirm(credential={"type": "barcode", "value": MARKER}),
        _confirm(credential={"type": ["qr"], "value": MARKER}),
        _confirm(credential={"type": "qr", "value": MARKER, "extra": 1}),
        _confirm(credential={"value": MARKER}),
        _confirm(extra=MARKER),
        json.dumps({"credential": {"type": "qr", "value": MARKER}}).encode(),
        json.dumps([{"credential": {"type": "qr", "value": MARKER}}]).encode(),
        json.dumps(MARKER).encode(),
        b"42",
        b"null",
        # client_operation_id not a canonical UUID v4
        _confirm(client_operation_id=MARKER),
        _confirm(client_operation_id=12),
        _confirm(client_operation_id="0b6f0d1e-4c1a-1f0e-9d3b-2a7c5e8f9a10"),  # v1
        _confirm(client_operation_id="0b6f0d1e4c1a4f0e9d3b2a7c5e8f9a10"),
        _confirm(client_operation_id="{0b6f0d1e-4c1a-4f0e-9d3b-2a7c5e8f9a10}"),
        # syntactically malformed JSON carrying the marker
        f'{{"credential": {{"type": "qr", "value": "{MARKER}"'.encode(),
        f'{{"credential": {{"type": "qr", "value": {MARKER}}}}}'.encode(),
        f"{{'credential': '{MARKER}'}}".encode(),
        b'{"client_operation_id": NaN, "credential": {}}',
        # duplicate keys, non UTF-8, oversized, deeply nested
        (
            f'{{"client_operation_id": "{OPERATION_ID}", '
            '"credential": {"type": "qr", "value": "a"}, '
            f'"credential": {{"type": "qr", "value": "{MARKER}"}}}}'
        ).encode(),
        b'{"credential": "\xff\xfe' + MARKER.encode() + b'"}',
        b" " * (PRESENCE_AGENT_BODY_MAX_BYTES + 1),
        b"[" * 400 + b"]" * 400,
        b"",
    ],
)
def test_malformed_bodies_are_refused(raw: bytes) -> None:
    assert parse_confirmation_body(raw) is None


@pytest.mark.parametrize(
    "raw",
    [
        b'{"credential": {"type": "qr", "value": 1}}',
        b'{"credential": {"type": "qr", "value": "a"}, "client_operation_id": "x"}',
        b'{"credential": null}',
        b'{"credential": {"type": "qr", "value": "a"}',
        b"[]",
    ],
)
def test_malformed_resolve_bodies_are_refused(raw: bytes) -> None:
    assert parse_resolve_body(raw) is None


def test_body_size_bound_is_inclusive() -> None:
    body = _confirm()
    padded = body + b" " * (PRESENCE_AGENT_BODY_MAX_BYTES - len(body))
    assert len(padded) == PRESENCE_AGENT_BODY_MAX_BYTES
    assert parse_confirmation_body(padded) is not None
    assert parse_confirmation_body(padded + b" ") is None


# --- fingerprint (E5) ----------------------------------------------------------------


def _digest(
    value: str = "ABCD1234", source: PresenceSource = PresenceSource.MANUAL
) -> pc.CredentialDigest:
    return pc.CredentialDigest(source=source, digest=pc.manual_code_hmac(value, PEPPER))


def test_fingerprint_is_a_versioned_peppered_hmac() -> None:
    campaign_id = uuid.uuid4()
    digest = _digest()
    fingerprint = pc.operation_fingerprint(
        action=PRESENCE_CONFIRM_ACTION, campaign_id=campaign_id, credential=digest, pepper=PEPPER
    )
    canonical = json.dumps(
        {
            "action": "confirm",
            "campaign_id": str(campaign_id),
            "credential_hmac": digest.digest,
            "source": "manual",
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    expected = hmac.new(
        PEPPER.encode(), f"operation-fingerprint:v1:{canonical}".encode(), hashlib.sha256
    ).hexdigest()
    assert fingerprint == expected
    assert len(fingerprint) == 64
    # Not the unkeyed SHA-256 of the same content: unlinkable without the pepper.
    assert fingerprint != hashlib.sha256(canonical.encode()).hexdigest()
    assert fingerprint != digest.digest


def test_fingerprint_changes_with_every_member_and_the_pepper() -> None:
    campaign_id = uuid.uuid4()
    base = pc.operation_fingerprint(
        action="confirm", campaign_id=campaign_id, credential=_digest(), pepper=PEPPER
    )
    variants = {
        pc.operation_fingerprint(
            action="resolve", campaign_id=campaign_id, credential=_digest(), pepper=PEPPER
        ),
        pc.operation_fingerprint(
            action="confirm", campaign_id=uuid.uuid4(), credential=_digest(), pepper=PEPPER
        ),
        pc.operation_fingerprint(
            action="confirm",
            campaign_id=campaign_id,
            credential=_digest(source=PresenceSource.SCAN),
            pepper=PEPPER,
        ),
        pc.operation_fingerprint(
            action="confirm", campaign_id=campaign_id, credential=_digest("WXYZ5678"), pepper=PEPPER
        ),
        pc.operation_fingerprint(
            action="confirm", campaign_id=campaign_id, credential=_digest(), pepper=OTHER_PEPPER
        ),
    }
    assert base not in variants
    assert len(variants) == 5
    assert base == pc.operation_fingerprint(
        action="confirm", campaign_id=campaign_id, credential=_digest(), pepper=PEPPER
    )


def test_fingerprint_refuses_a_short_pepper() -> None:
    with pytest.raises(pc.PresencePepperError):
        pc.operation_fingerprint(
            action="confirm", campaign_id=uuid.uuid4(), credential=_digest(), pepper="short"
        )


# --- minimised preview (E6) -----------------------------------------------------------


def _comparable_name(value: str) -> str:
    return unicodedata.normalize("NFC", " ".join(value.split()).casefold())


@pytest.mark.parametrize(
    ("profile", "full_name", "expected"),
    [
        # Profile initialised with the full name at registration: ignored.
        ("Dominique Martin", "Dominique Martin", "Dominique"),
        # Case, whitespace and Unicode variants of the full name: still ignored.
        ("dominique MARTIN", "Dominique Martin", "Dominique"),
        ("  Dominique   Martin ", "Dominique Martin", "Dominique"),
        ("Dominique Martin", "Dominique Martin", "Dominique"),
        ("Dominique\tMartin\n", " Dominique  Martin ", "Dominique"),
        ("Élodie Durand", "Élodie Durand", "Élodie"),
        ("ÉLODIE DURAND", "élodie durand", "élodie"),
        ("Anna STRASSE", "Anna Straße", "Anna"),
        # Legitimate public name: returned, normalised.
        ("Dom", "Dominique Martin", "Dom"),
        ("  Dom   R.  ", "Dominique Martin", "Dom R."),
        ("Dominique", "Dominique Martin", "Dominique"),
        ("Dom", "Dominique", "Dom"),
        # No public name: first word of a name of at least two words.
        ("   ", "Dominique Martin", "Dominique"),
        (None, "Dominique Martin", "Dominique"),
        # Compound names.
        (None, "Jean-Pierre de La Fontaine", "Jean-Pierre"),
        ("Jean-Pierre de La Fontaine", "Jean-Pierre  de la Fontaine", "Jean-Pierre"),
        (None, "Marie Dupont-Durand", "Marie"),
        # Single-word (or empty) full name: nothing at all.
        (None, "Dominique", None),
        (None, "  Dominique  ", None),
        ("Dominique", "Dominique", None),
        ("dominique ", "DOMINIQUE", None),
        ("   ", "Dominique", None),
        (None, "", None),
        (None, "   ", None),
    ],
)
def test_display_name_never_exposes_the_full_name(
    profile: str | None, full_name: str, expected: str | None
) -> None:
    value = participant_display_name(profile, full_name)
    assert value == expected
    if value is not None:
        assert _comparable_name(value) != _comparable_name(full_name)


@pytest.mark.parametrize(
    ("full_name", "expected"),
    [
        ("Dominique Martin", "M"),
        ("Jean-Pierre de La Fontaine", "F"),
        ("Marie Dupont-Durand", "D"),
        ("dominique martin", "M"),
        ("Dominique Martin", "M"),
        ("Élodie  éric", "É"),
        ("Élodie éric", "É"),
        ("Dominique", None),
        ("  Dominique  ", None),
        ("", None),
    ],
)
def test_initial_only_with_two_words(full_name: str, expected: str | None) -> None:
    assert participant_initial(full_name) == expected


@pytest.mark.parametrize("profile", [None, "", "Dominique", "dominique"])
def test_single_word_full_name_exposes_neither_name_nor_initial(profile: str | None) -> None:
    assert participant_display_name(profile, "Dominique") is None
    assert participant_initial("Dominique") is None


@pytest.mark.parametrize(
    ("number", "expected"),
    [
        ("YUN-REIMS-A1B2", "•••• A1B2"),
        ("ABCD", "•••• ABCD"),
        ("ABC", None),
        ("", None),
    ],
)
def test_passport_mask_exposes_only_four_characters(number: str, expected: str | None) -> None:
    assert mask_passport_number(number) == expected


# --- window and expiry (B8, E2) -------------------------------------------------------


def test_window_opens_inclusive_and_closes_exclusive() -> None:
    opens = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
    closes = opens + timedelta(hours=2)
    tick = timedelta(microseconds=1)
    assert not is_within_window(opens, closes, opens - tick)
    assert is_within_window(opens, closes, opens)
    assert is_within_window(opens, closes, closes - tick)
    assert not is_within_window(opens, closes, closes)


def test_expiry_matches_the_live_predicate_of_01b() -> None:
    expires = datetime(2026, 12, 1, 9, 0, 0, tzinfo=UTC)
    tick = timedelta(microseconds=1)
    assert not is_expired(expires, expires - tick)
    assert is_expired(expires, expires)
    assert is_expired(expires, expires + tick)


# --- error table ------------------------------------------------------------------------


def test_every_code_has_a_status_and_persisted_rejections_are_business_refusals() -> None:
    assert set(PRESENCE_ERROR_RESPONSES) == set(PresenceErrorCode)
    assert PresenceErrorCode.AGENT_NOT_ASSIGNED not in PRESENCE_PERSISTED_REJECTIONS
    assert PresenceErrorCode.IDEMPOTENCY_KEY_REUSED not in PRESENCE_PERSISTED_REJECTIONS
    assert PresenceErrorCode.OPERATION_NOT_FOUND not in PRESENCE_PERSISTED_REJECTIONS
    assert PRESENCE_ERROR_RESPONSES[PresenceErrorCode.CREDENTIAL_EXPIRED][0] == 410
    assert PRESENCE_ERROR_RESPONSES[PresenceErrorCode.CREDENTIAL_INVALID][0] == 422
