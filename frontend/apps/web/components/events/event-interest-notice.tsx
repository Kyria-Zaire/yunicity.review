"use client";

import { useDeadlineClock } from "@/hooks/use-deadline-clock";
import type { EventInterest } from "@/hooks/use-event-interest";
import {
  EVENT_INTEREST_CHANGE_MIND,
  EVENT_INTEREST_CHECK,
  EVENT_INTEREST_CHECKING,
  EVENT_INTEREST_NEXT_ATTEMPT,
  EVENT_INTEREST_NEXT_CHECK,
  EVENT_INTEREST_RETRY,
  EVENT_INTEREST_WAIT_OVER,
  eventInterestDeadlines,
  eventInterestMessage,
  formatEventInterestWait,
} from "@/lib/events/event-interest-labels";

const ACTION =
  "min-h-11 rounded-lg px-2 text-xs font-semibold text-yunicity-primary underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-yunicity-primary aria-disabled:cursor-wait aria-disabled:opacity-50";

function Wait({ label, until, now }: { label: string; until: number; now: number }) {
  return (
    <>
      {" "}
      {label}{" "}
      {/* Décompte muet pour les lecteurs d'écran : il est lu avec l'avis, pas à chaque seconde. */}
      <span role="timer" aria-live="off">
        {formatEventInterestWait(until - now)}
      </span>
      .
    </>
  );
}

/** Suite de l'avis après un `429` : attente restante. À l'échéance, rien n'est envoyé. */
export function EventInterestWaits({ interest }: { interest: EventInterest }) {
  const { attempt, check } = eventInterestDeadlines(interest);
  const now = useDeadlineClock(attempt, check);
  return (
    <>
      {attempt !== null && attempt > now ? <Wait label={EVENT_INTEREST_NEXT_ATTEMPT} until={attempt} now={now} /> : null}
      {check !== null && check > now ? <Wait label={EVENT_INTEREST_NEXT_CHECK} until={check} now={now} /> : null}
      {interest.status === "not-saved" && attempt !== null && attempt <= now ? ` ${EVENT_INTEREST_WAIT_OVER}` : null}
    </>
  );
}

/**
 * Issue d'une demande qui n'est pas simplement confirmée. « Vérifier l'état » lit ; « Réessayer »
 * renvoie la même demande ; seul un geste déclenche l'un ou l'autre.
 *
 * `canAdd` : faux sur un événement terminé (EVENTS-PAST-01). L'ajout n'y est plus proposé ni
 * relancé : un ajout incertain peut seulement être vérifié (EVENTS-PAST-SERVER-01).
 */
export function EventInterestNotice({
  interest,
  canAdd = true,
}: {
  interest: EventInterest;
  canAdd?: boolean;
}) {
  const { attempt, check } = eventInterestDeadlines(interest);
  const now = useDeadlineClock(attempt, check);
  const message = eventInterestMessage(interest);
  if (!message) return null;
  const unconfirmed = interest.status === "unknown";
  const attemptSuspended = attempt !== null && attempt > now;
  const checkSuspended = check !== null && check > now;

  return (
    <div className="space-y-0.5 text-left" data-event-interest-notice={interest.status}>
      <p role="alert" className="text-xs font-medium leading-relaxed text-neutral-700">
        {message}
        <EventInterestWaits interest={interest} />
      </p>
      {unconfirmed || interest.status === "to-check" ? (
        <div className="-mx-2 flex flex-wrap items-center gap-x-1">
          <button type="button" onClick={checkSuspended ? undefined : interest.check} aria-disabled={interest.checking || checkSuspended} className={ACTION}>
            {interest.checking ? EVENT_INTEREST_CHECKING : EVENT_INTEREST_CHECK}
          </button>
          {unconfirmed && (canAdd || interest.wanted !== true) ? (
            <button type="button" onClick={attemptSuspended ? undefined : interest.retry} aria-disabled={attemptSuspended} className={ACTION}>
              {EVENT_INTEREST_RETRY}
            </button>
          ) : null}
          {unconfirmed && canAdd ? (
            <button type="button" onClick={attemptSuspended ? undefined : interest.changeMind} aria-disabled={attemptSuspended} className={ACTION}>
              {EVENT_INTEREST_CHANGE_MIND}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
