"""Candidate write barrier on ``event_interests`` (PRD-EVENT-INTEREST-01, P3 option A).

A trigger refuses every write made outside the ``PUT``/``DELETE`` commands, including the
``POST`` of an instance that knows nothing about the new protocol. Nothing installs it
automatically: see ``alembic/held/``.

- Commands set a marker limited to their transaction. It is a convention, not a secret:
  the barrier stops old code and accidents, not a privileged or malicious account.
- A deletion without the marker is accepted only if the account or the event no longer
  exists: that is a cascade.
- A refusal RAISES. Skipping the row would let an interest outlive its parents.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import Connection, text
from sqlalchemy.exc import DBAPIError

#: Class ``YI`` is not used by PostgreSQL.
REFUSED_SQLSTATE = "YI001"

#: Longest wait for transactions that already wrote. PROVISIONAL: the real value belongs
#: to the measured rehearsal (P4).
INSTALL_LOCK_TIMEOUT_MS = 5_000

AUTHORIZE_WRITES_SQL = "SELECT set_config('yunicity.interest_writer', 'command_v1', true)"

_TABLE = "public.event_interests"
_TRIGGER = "trg_event_interests_write_barrier"
_FUNCTION = "public.yunicity_event_interests_write_barrier"

_FUNCTION_BODY = f"""
BEGIN
  IF current_setting('yunicity.interest_writer', true) = 'command_v1' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND NOT (
    EXISTS (SELECT 1 FROM public.users WHERE id = OLD.user_id)
    AND EXISTS (SELECT 1 FROM public.local_events WHERE id = OLD.event_id)
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'event_interests: write refused outside the interest commands'
    USING ERRCODE = '{REFUSED_SQLSTATE}';
END
"""

_CREATE_FUNCTION = f"""
CREATE FUNCTION {_FUNCTION}() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $barrier${_FUNCTION_BODY}$barrier$
"""

_CREATE_TRIGGER = f"""
CREATE TRIGGER {_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE ON {_TABLE}
FOR EACH ROW EXECUTE FUNCTION {_FUNCTION}()
"""

#: ``tgtype`` of BEFORE (2) + ROW (1) + INSERT (4) + DELETE (8) + UPDATE (16).
_EXPECTED_TYPE = 31

_READ_STATE = text(
    """
    SELECT
      t.tgenabled IN ('O', 'A')
        AND t.tgtype = :expected_type
        AND t.tgqual IS NULL
        AND t.tgattr = ''::int2vector AS active,
      p.oid = to_regproc(:function) AND p.prosrc = :body AS expected_function
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = to_regclass(:table) AND t.tgname = :trigger
    """
)


@dataclass(frozen=True)
class BarrierState:
    """What the catalogue says. It cannot show that an account bypasses triggers
    (``session_replication_role``) nor that older transactions have ended."""

    trigger_present: bool
    trigger_active: bool
    function_expected: bool

    @property
    def is_effective(self) -> bool:
        return self.trigger_present and self.trigger_active and self.function_expected


def install_barrier(connection: Connection) -> None:
    """Runs in the caller's transaction. ``CREATE TRIGGER`` waits for the transactions
    that already wrote; those that only read are refused at their first write."""
    connection.execute(text(f"SET LOCAL lock_timeout = {int(INSTALL_LOCK_TIMEOUT_MS)}"))
    connection.execute(text(_CREATE_FUNCTION))
    connection.execute(text(_CREATE_TRIGGER))


def uninstall_barrier(connection: Connection) -> None:
    """Interests and revisions are untouched, but a ``POST`` left open can write again."""
    connection.execute(text(f"SET LOCAL lock_timeout = {int(INSTALL_LOCK_TIMEOUT_MS)}"))
    connection.execute(text(f"DROP TRIGGER IF EXISTS {_TRIGGER} ON {_TABLE}"))
    connection.execute(text(f"DROP FUNCTION IF EXISTS {_FUNCTION}()"))


def read_barrier_state(connection: Connection) -> BarrierState:
    row = connection.execute(
        _READ_STATE,
        {
            "expected_type": _EXPECTED_TYPE,
            "function": _FUNCTION,
            "body": _FUNCTION_BODY,
            "table": _TABLE,
            "trigger": _TRIGGER,
        },
    ).one_or_none()
    if row is None:
        return BarrierState(False, False, False)
    return BarrierState(True, bool(row.active), bool(row.expected_function))


def is_barrier_refusal(error: DBAPIError) -> bool:
    return getattr(error.orig, "sqlstate", None) == REFUSED_SQLSTATE
