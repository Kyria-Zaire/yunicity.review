"""Presence validation domain constants (PASSPORT-PRESENCE-01).

Statuses and limits are the single source of truth for models, migration and services.
"""

from __future__ import annotations

from enum import StrEnum


class PresenceCampaignStatus(StrEnum):
    DRAFT = "draft"
    OPEN = "open"
    CLOSED = "closed"
    ARCHIVED = "archived"


class PresenceRegistrationStatus(StrEnum):
    CONFIRMED = "confirmed"
    CANCELLED = "cancelled"


class PresenceAssignmentStatus(StrEnum):
    ACTIVE = "active"
    REVOKED = "revoked"


class PresenceSource(StrEnum):
    SCAN = "scan"
    MANUAL = "manual"


class PresenceOperationResult(StrEnum):
    """Final outcomes stored in base. ``uncertain`` is a client-only state (never stored)."""

    POSTED = "posted"
    ALREADY_PROCESSED = "already_processed"
    REJECTED = "rejected"


class PresenceAdminActionType(StrEnum):
    CAMPAIGN_CREATED = "campaign_created"
    CAMPAIGN_STATUS_CHANGED = "campaign_status_changed"
    REGISTRATION_SET = "registration_set"
    AGENT_ASSIGNMENT_SET = "agent_assignment_set"
    USER_TEST_FLAG_SET = "user_test_flag_set"


#: Allowed campaign transitions (ADR § 4). Anything else is refused.
PRESENCE_CAMPAIGN_TRANSITIONS: dict[str, frozenset[str]] = {
    PresenceCampaignStatus.DRAFT.value: frozenset(
        {PresenceCampaignStatus.OPEN.value, PresenceCampaignStatus.ARCHIVED.value}
    ),
    PresenceCampaignStatus.OPEN.value: frozenset({PresenceCampaignStatus.CLOSED.value}),
    PresenceCampaignStatus.CLOSED.value: frozenset({PresenceCampaignStatus.ARCHIVED.value}),
    PresenceCampaignStatus.ARCHIVED.value: frozenset(),
}

PRESENCE_CAMPAIGN_STATUSES: frozenset[str] = frozenset(s.value for s in PresenceCampaignStatus)
PRESENCE_REGISTRATION_STATUSES: frozenset[str] = frozenset(
    s.value for s in PresenceRegistrationStatus
)
PRESENCE_ASSIGNMENT_STATUSES: frozenset[str] = frozenset(s.value for s in PresenceAssignmentStatus)
PRESENCE_SOURCES: frozenset[str] = frozenset(s.value for s in PresenceSource)
PRESENCE_OPERATION_RESULTS: frozenset[str] = frozenset(s.value for s in PresenceOperationResult)

#: Staff permissions allowed to administer presence (B4), same guard as other admin ops.
PRESENCE_STAFF_PERMISSIONS: tuple[str, ...] = ("moderation.manage", "system.admin")

#: Minimum length of PRESENCE_TOKEN_PEPPER when the feature is enabled (ADR § 6).
PRESENCE_TOKEN_PEPPER_MIN_LENGTH = 32
#: Minimum length of RATE_LIMIT_KEY_PEPPER when the feature is enabled (P3-1 of 01B).
PRESENCE_RATE_LIMIT_KEY_PEPPER_MIN_LENGTH = 32
#: Domain prefix of the per-IP rate-limit identity, kept apart from every other use
#: of RATE_LIMIT_KEY_PEPPER (P3-1 of 01B).
PRESENCE_IP_RATE_LIMIT_DOMAIN = "presence-ip:"

PRESENCE_ADMIN_LIST_PAGE_SIZE_DEFAULT = 20
PRESENCE_ADMIN_LIST_PAGE_SIZE_MAX = 50

# --- Ephemeral participant session (ADR § 4 and § 6, CTO decisions D1-D4 of 01B) ---

#: Session lifetime, computed by PostgreSQL with ``clock_timestamp()`` (D4).
PRESENCE_SESSION_TTL_SECONDS = 60
#: Delay after which the client asks for a new session (the previous one stays valid).
PRESENCE_SESSION_REFRESH_AFTER_SECONDS = 30
#: Maximum live sessions per Passport, checked under the Passport row lock (D1).
PRESENCE_MAX_LIVE_SESSIONS_PER_PASSPORT = 3
#: Draws attempted when a digest collides with a stored one (probability ~ N / 2**40).
PRESENCE_SESSION_ISSUE_MAX_ATTEMPTS = 3

#: QR payload prefix. ``YNCP1`` (static Passport token) is a different, excluded scheme.
PRESENCE_QR_PREFIX = "YNCP2:"
#: Entropy of the QR token: ``secrets.token_urlsafe(32)`` -> 256 bits, 43 characters.
PRESENCE_QR_TOKEN_BYTES = 32
PRESENCE_QR_TOKEN_LENGTH = 43

#: Crockford Base32 alphabet (no I, L, O, U); 8 independent draws -> 40 bits.
PRESENCE_MANUAL_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
PRESENCE_MANUAL_CODE_LENGTH = 8
#: Inputs longer than this are rejected before any normalisation work.
PRESENCE_MANUAL_CODE_MAX_INPUT_LENGTH = 32

# --- Agent validation (ADR § 5, § 7 and § 8, CTO decisions E1-E12 and rule C5 of 01C) ---

#: Domain and version of the operation fingerprint HMAC (E5). Changing the canonical
#: content requires a new version, never a silent change of ``v1``.
PRESENCE_OPERATION_FINGERPRINT_DOMAIN = "operation-fingerprint:v1:"
#: ``action`` member of the canonical fingerprint content for a confirmation.
PRESENCE_CONFIRM_ACTION = "confirm"

#: Upper bound of an agent request body, read by the local parser (rule C5). A valid
#: confirmation body is about 150 bytes.
PRESENCE_AGENT_BODY_MAX_BYTES = 1024
#: Longest credential value accepted by the parser: a ``YNCP2:`` payload is 49
#: characters and a manual code input at most PRESENCE_MANUAL_CODE_MAX_INPUT_LENGTH.
PRESENCE_CREDENTIAL_VALUE_MAX_LENGTH = 64

#: Shared per-agent window for resolve, confirmations and operation reads (E11).
PRESENCE_AGENT_LIMIT_WINDOW_SECONDS = 3600
#: Window of the per-agent limit on manual credentials (E11).
PRESENCE_MANUAL_CREDENTIAL_LIMIT_WINDOW_SECONDS = 600

#: Masked Passport number shown to the agent (E6): prefix + last characters only.
PRESENCE_PASSPORT_MASK_PREFIX = "•••• "
PRESENCE_PASSPORT_MASK_VISIBLE_CHARS = 4


class PresenceErrorCode(StrEnum):
    """Stable error codes of the agent routes (PRD § 6)."""

    AGENT_NOT_ASSIGNED = "PRESENCE_AGENT_NOT_ASSIGNED"
    SELF_VALIDATION_FORBIDDEN = "PRESENCE_SELF_VALIDATION_FORBIDDEN"
    PASSPORT_NOT_ACTIVE = "PASSPORT_NOT_ACTIVE"
    CAMPAIGN_NOT_OPEN = "PRESENCE_CAMPAIGN_NOT_OPEN"
    OUTSIDE_WINDOW = "PRESENCE_OUTSIDE_WINDOW"
    NOT_REGISTERED = "PRESENCE_NOT_REGISTERED"
    REGISTRATION_CANCELLED = "PRESENCE_REGISTRATION_CANCELLED"
    CREDENTIAL_INVALID = "PRESENCE_CREDENTIAL_INVALID"
    CREDENTIAL_EXPIRED = "PRESENCE_CREDENTIAL_EXPIRED"
    CREDENTIAL_USED = "PRESENCE_CREDENTIAL_USED"
    IDEMPOTENCY_KEY_REUSED = "IDEMPOTENCY_KEY_REUSED"
    OPERATION_NOT_FOUND = "PRESENCE_OPERATION_NOT_FOUND"
    CONFIRMATION_BUSY = "PRESENCE_CONFIRMATION_BUSY"


#: HTTP status and user-facing message of every code (PRD § 6). A stored rejection is
#: replayed with the status and message derived from its ``reason_code``.
PRESENCE_ERROR_RESPONSES: dict[str, tuple[int, str]] = {
    PresenceErrorCode.AGENT_NOT_ASSIGNED: (
        403,
        "Vous n'êtes pas affecté à cette campagne.",
    ),
    PresenceErrorCode.SELF_VALIDATION_FORBIDDEN: (
        403,
        "Vous ne pouvez pas valider votre propre présence.",
    ),
    PresenceErrorCode.PASSPORT_NOT_ACTIVE: (
        403,
        "Le Passport de ce participant n'est pas actif.",
    ),
    PresenceErrorCode.CAMPAIGN_NOT_OPEN: (409, "Cette campagne n'est pas ouverte."),
    PresenceErrorCode.OUTSIDE_WINDOW: (
        409,
        "La validation n'est pas possible en dehors de la fenêtre de présence.",
    ),
    PresenceErrorCode.NOT_REGISTERED: (409, "Ce participant n'est pas inscrit."),
    PresenceErrorCode.REGISTRATION_CANCELLED: (
        409,
        "L'inscription de ce participant est annulée.",
    ),
    PresenceErrorCode.CREDENTIAL_INVALID: (422, "Identifiant de présence invalide."),
    PresenceErrorCode.CREDENTIAL_EXPIRED: (
        410,
        "Identifiant de présence expiré. Demandez un nouveau QR.",
    ),
    PresenceErrorCode.CREDENTIAL_USED: (409, "Identifiant de présence déjà utilisé."),
    PresenceErrorCode.IDEMPOTENCY_KEY_REUSED: (
        409,
        "Cet identifiant d'opération a déjà servi pour une autre demande.",
    ),
    PresenceErrorCode.OPERATION_NOT_FOUND: (404, "Opération introuvable."),
    # Retryable with the SAME client_operation_id: nothing was written (PRD § 6).
    PresenceErrorCode.CONFIRMATION_BUSY: (
        503,
        "Validation momentanément impossible. Réessayez dans un instant.",
    ),
}

#: Business refusals of a confirmation stored as a ``rejected`` operation (E3). Any
#: other refusal (authentication, assignment, rate limit, Redis, key reuse, malformed
#: body, unstable lock plan) leaves no operation row.
PRESENCE_PERSISTED_REJECTIONS: frozenset[str] = frozenset(
    {
        PresenceErrorCode.CAMPAIGN_NOT_OPEN,
        PresenceErrorCode.OUTSIDE_WINDOW,
        PresenceErrorCode.CREDENTIAL_INVALID,
        PresenceErrorCode.CREDENTIAL_EXPIRED,
        PresenceErrorCode.CREDENTIAL_USED,
        PresenceErrorCode.SELF_VALIDATION_FORBIDDEN,
        PresenceErrorCode.PASSPORT_NOT_ACTIVE,
        PresenceErrorCode.NOT_REGISTERED,
        PresenceErrorCode.REGISTRATION_CANCELLED,
    }
)
