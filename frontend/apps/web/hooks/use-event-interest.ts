"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  INITIAL_VIEW,
  NO_LIMITS,
  type EventInterestLimits,
  type EventInterestStore,
  type EventInterestView,
} from "@/lib/events/event-interest-store";

const SIGN_IN_REQUIRED: EventInterestView = {
  ...INITIAL_VIEW,
  status: "not-saved",
  failure: { status: 401, code: "SIGN_IN_REQUIRED" },
};

export type EventInterestSource = {
  eventId: string | null;
  /** État porté par la page (fiche, liste), sans révision. */
  interested: boolean;
  interestCount?: number;
  /** Donnée du serveur dont vient cet état : un nouvel objet le rend plus récent que le registre. */
  origin: unknown;
};

export type EventInterest = Pick<
  EventInterestView,
  "status" | "wanted" | "checking" | "checked" | "failure"
> & {
  interested: boolean;
  interestCount: number;
  busy: boolean;
  /** Attentes demandées par le serveur pour tout le compte. */
  limits: EventInterestLimits;
  /** Demande un état précis ; jamais une inversion. */
  choose: (wanted: boolean) => void;
  retry: () => void;
  check: () => void;
  changeMind: () => void;
};

/** Intérêt pour un événement, commun à toutes les surfaces. `onSettled` : le serveur a tranché. */
export function useEventInterest(
  store: EventInterestStore | null,
  { eventId, interested, interestCount = 0, origin }: EventInterestSource,
  onSettled?: (interested: boolean, interestCount: number) => void,
): EventInterest {
  const subscribe = useCallback(
    (listener: () => void) => (store && eventId ? store.subscribe(eventId, listener) : () => undefined),
    [store, eventId],
  );
  const read = () => (store && eventId ? store.view(eventId) : INITIAL_VIEW);
  const storeView = useSyncExternalStore(subscribe, read, read);
  const readLimits = () => store?.limits() ?? NO_LIMITS;
  const limits = useSyncExternalStore(subscribe, readLimits, readLimits);

  const [refusedVisitor, setRefusedVisitor] = useState(false);
  const view = store === null && refusedVisitor ? SIGN_IN_REQUIRED : storeView;

  const [baseline, setBaseline] = useState(() => ({ store, eventId, origin, at: store?.clock() ?? 0 }));
  if (baseline.store !== store || baseline.eventId !== eventId || baseline.origin !== origin) {
    setBaseline({ store, eventId, origin, at: store?.clock() ?? 0 });
  }
  const observed = view.observedAt > baseline.at ? view.observed : null;
  const shown = observed ?? { interested, interestCount };

  const reported = useRef({ store, eventId, settled: view.settled });
  const latestOnSettled = useRef(onSettled);
  useEffect(() => {
    latestOnSettled.current = onSettled;
  });
  useEffect(() => {
    const previous = reported.current;
    reported.current = { store, eventId, settled: view.settled };
    if (previous.store !== store || previous.eventId !== eventId || previous.settled === view.settled) return;
    if (view.observed) latestOnSettled.current?.(view.observed.interested, view.observed.interestCount);
  }, [store, eventId, view.settled, view.observed]);

  const fromObserved = observed !== null;
  const { wanted } = view;
  const actions = useMemo(() => {
    const choose = (next: boolean) => {
      if (!eventId) return;
      if (store) store.choose(eventId, next, { fromObserved });
      else setRefusedVisitor(true);
    };
    return {
      choose,
      retry: () => (eventId ? store?.retry(eventId) : undefined),
      check: () => (eventId ? store?.check(eventId) : undefined),
      changeMind: () => (wanted === null ? undefined : choose(!wanted)),
    };
  }, [store, eventId, fromObserved, wanted]);

  return {
    interested: shown.interested,
    interestCount: shown.interestCount,
    busy: view.status === "pending",
    status: view.status,
    wanted,
    checking: view.checking,
    checked: view.checked,
    failure: view.failure,
    limits,
    ...actions,
  };
}
