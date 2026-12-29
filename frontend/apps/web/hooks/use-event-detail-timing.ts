"use client";

import type { LocalEvent } from "@yunicity/types";
import {
  EVENT_DETAIL_DESKTOP_ENDED,
  EVENT_DETAIL_DESKTOP_STARTED,
  formatEventCountdownLabel,
  nextEventCountdownLabelChangeMs,
  resolveEventTimeStatus,
  type EventTimeStatus,
} from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { EventReads } from "@/hooks/use-event-reads";
import { useYunicityApi } from "@/hooks/use-yunicity-api";
import type { EventInterestRefusal } from "@/lib/events/event-interest-store";
import {
  estimateServerNowMs,
  readEventServerTiming,
  type EventServerTiming,
} from "@/lib/events/event-server-timing";

/** Statut temporel et vignette de la fiche, calculés au même instant (EVENTS-PAST-01). */
export type EventDetailTiming = {
  status: EventTimeStatus;
  countdownLabel: string | null;
};

/** Au-delà, `setTimeout` déborde (2^31 − 1 ms) : on revérifie au plus tard chaque jour. */
const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;

/**
 * Relectures automatiques pour une même fin : à la fin, puis trois reprises, puis plus rien.
 * La marge initiale évite d'interroger le serveur juste avant qu'il n'atteigne la fin.
 */
const END_CHECK_DELAYS_MS = [2_000, 5_000, 15_000, 60_000];
/** Sans réponse au-delà, la relecture est annulée et compte comme un échec. */
const END_CHECK_TIMEOUT_MS = 10_000;

type State = {
  event: LocalEvent | null;
  refusal: EventInterestRefusal | null;
  /** Dernière annonce du serveur ; `null` : API antérieure, règle locale. */
  server: EventServerTiming | null;
  ended: boolean;
  nowMs: number;
  /** Relectures déjà faites pour cette fin. */
  checks: number;
  /** Retour au premier plan depuis le départ de la dernière relecture : une de plus est permise. */
  resumed: boolean;
};

const nowOf = (server: EventServerTiming | null) => (server ? estimateServerNowMs(server) : Date.now());

function initialState(event: LocalEvent | null, refusal: EventInterestRefusal | null): State {
  const server = readEventServerTiming(event);
  return { event, refusal, server, ended: server?.status === "ended", nowMs: nowOf(server), checks: 0, resumed: false };
}

/** `detail` : réponse de la relecture ; `null` si elle a échoué. */
function afterCheck(state: State, detail: LocalEvent | null): State {
  const server = readEventServerTiming(detail);
  if (!server) return { ...state, checks: state.checks + 1 };
  // Seule une nouvelle fin, encore à venir, rouvre le droit aux relectures.
  const postponed = server.endMs !== state.server?.endMs && server.endMs > server.serverMs;
  return {
    ...state,
    server,
    ended: server.status === "ended",
    nowMs: nowOf(server),
    checks: postponed ? 0 : state.checks + 1,
  };
}

/**
 * Tient statut et vignette à jour tant que la fiche reste ouverte :
 * - avant le début, le compte à rebours est rafraîchi à chaque changement de minute ;
 * - ensuite, un minuteur vise le prochain franchissement (début, puis fin effective) ;
 * - le délai est borné à 24 h (événements lointains) ;
 * - au retour sur l'onglet (`visibilitychange`, `resume`, `pageshow`, `focus`), tout est recalculé :
 *   un minuteur gelé ou retardé en arrière-plan ne laisse pas un statut périmé.
 *
 * Le serveur fait autorité sur la fin (EVENTS-PAST-SERVER-01) : à l'échéance qu'il a annoncée, la
 * fiche le relit et ne passe à « terminé » que s'il le dit, ou s'il refuse un ajout pour cette raison
 * (`endRefusal`). La plus récente de ces réponses l'emporte. Les relectures sont comptées
 * (`END_CHECK_DELAYS_MS`) ; ensuite, une seule par retour au premier plan. Une relecture n'est jamais
 * simultanée à une autre lecture de la fiche (`reads`) ; un retour survenu pendant elle est honoré après.
 */
export function useEventDetailTiming(
  event: LocalEvent | null,
  endRefusal: EventInterestRefusal | null,
  reads: EventReads,
): EventDetailTiming {
  const { events } = useYunicityApi();
  /** Relecture en cours ; toute réponse à une autre est ignorée. */
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState(() => initialState(event, endRefusal));
  if (state.event !== event) {
    // Nouvelle lecture, de cette fiche ou d'une autre : elle prime sur tout refus antérieur.
    setState(initialState(event, endRefusal));
  } else if (state.refusal !== endRefusal) {
    setState({ ...state, refusal: endRefusal, ended: state.ended || endRefusal !== null });
  }
  const { server, nowMs, checks, resumed } = state;
  const startsAt = event?.starts_at ?? null;
  const endsAt = server ? new Date(server.endMs).toISOString() : (event?.ends_at ?? null);

  const elapsed = startsAt ? resolveEventTimeStatus(startsAt, endsAt, new Date(nowMs)) : "unknown";
  const ended = state.ended || (!server && elapsed === "ended");
  /** Échéance passée, sans confirmation du serveur. */
  const toConfirm = elapsed === "ended" && !ended;

  const refresh = useCallback(() => setState((current) => ({ ...current, nowMs: nowOf(current.server) })), []);

  useEffect(() => {
    if (!startsAt) return undefined;
    const next = nextEventCountdownLabelChangeMs(startsAt, endsAt, new Date(nowMs));
    if (next === null) return undefined;
    const delay = Math.min(Math.max(next - nowOf(server), 0), MAX_TIMER_DELAY_MS);
    const timer = window.setTimeout(refresh, delay);
    return () => window.clearTimeout(timer);
  }, [endsAt, nowMs, refresh, server, startsAt]);

  useEffect(() => {
    if (!startsAt) return undefined;
    const onForeground = () =>
      setState((current) => ({ ...current, nowMs: nowOf(current.server), resumed: true }));
    const onVisibility = () => {
      if (document.visibilityState === "visible") onForeground();
    };
    document.addEventListener("visibilitychange", onVisibility);
    // `resume` : sortie de gel d'une page (Page Lifecycle API, Chromium).
    document.addEventListener("resume", onForeground);
    window.addEventListener("pageshow", onForeground);
    window.addEventListener("focus", onForeground);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("resume", onForeground);
      window.removeEventListener("pageshow", onForeground);
      window.removeEventListener("focus", onForeground);
    };
  }, [startsAt]);

  // Une autre lecture, le démontage ou un nouveau refus rend caduque la relecture en cours : elle est annulée.
  const cancelCheck = useCallback(() => {
    if (pending.current) reads.stop(pending.current);
    pending.current = null;
  }, [reads]);
  useEffect(() => cancelCheck, [cancelCheck, event]);
  useEffect(() => {
    if (endRefusal) cancelCheck();
  }, [cancelCheck, endRefusal]);

  const checkEnd = useCallback(() => {
    if (!event || reads.busy) return;
    const check = reads.start();
    pending.current = check;
    setState((current) => (current.resumed ? { ...current, resumed: false } : current));
    const conclude = (detail: LocalEvent | null) => {
      window.clearTimeout(expiry);
      if (pending.current !== check) return;
      pending.current = null;
      reads.stop(check);
      setState((current) => (current.event === event ? afterCheck(current, detail) : current));
    };
    const expiry = window.setTimeout(() => conclude(null), END_CHECK_TIMEOUT_MS);
    // Lecture publique : le statut ne dépend pas du compte, la session n'est pas sollicitée.
    events.getEventPublic(event.id, check.signal).then(conclude, () => conclude(null));
  }, [event, events, reads]);

  const checkDelay = resumed ? END_CHECK_DELAYS_MS[0] : END_CHECK_DELAYS_MS[checks];
  useEffect(() => {
    if (!toConfirm || checkDelay === undefined) return undefined;
    const timer = window.setTimeout(checkEnd, checkDelay);
    return () => window.clearTimeout(timer);
  }, [checkDelay, checkEnd, checks, toConfirm]);

  return useMemo(() => {
    if (!startsAt) return { status: "unknown", countdownLabel: null };
    if (ended) return { status: "ended", countdownLabel: EVENT_DETAIL_DESKTOP_ENDED };
    if (toConfirm) return { status: "ongoing", countdownLabel: EVENT_DETAIL_DESKTOP_STARTED };
    return { status: elapsed, countdownLabel: formatEventCountdownLabel(startsAt, endsAt, new Date(nowMs)) };
  }, [elapsed, ended, endsAt, nowMs, startsAt, toConfirm]);
}
