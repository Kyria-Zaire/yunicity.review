"use client";

import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";

import { useAuth } from "@/lib/auth/auth-provider";

import { EventInterestStore } from "./event-interest-store";

const EventInterestContext = createContext<EventInterestStore | null>(null);

/**
 * Un registre d'intentions par session : la marque change à chaque connexion et déconnexion, y
 * compris pour le même compte. Aucune intention ne passe donc d'une session à l'autre.
 */
export function EventInterestProvider({ children }: { children: ReactNode }) {
  const { yunicityApi, user, sessionMarker } = useAuth();
  const userId = user?.id ?? null;
  const session = useMemo(
    () => ({
      marker: sessionMarker,
      store: userId === null ? null : new EventInterestStore(yunicityApi.events.openInterestSession()),
    }),
    [yunicityApi, userId, sessionMarker],
  );

  useEffect(() => {
    session.store?.open();
    return () => session.store?.close();
  }, [session]);

  return <EventInterestContext.Provider value={session.store}>{children}</EventInterestContext.Provider>;
}

/** `null` : aucun compte connecté. */
export function useEventInterestStore(): EventInterestStore | null {
  return useContext(EventInterestContext);
}
