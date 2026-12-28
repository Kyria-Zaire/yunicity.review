"use client";

import type {
  CulturalPlaceListItem,
  LocalEvent,
  Neighborhood,
  PartnerOfferPublic,
  Tribe,
} from "@yunicity/types";
import {
  filterAgendaUpcomingEvents,
  isAuthError,
  isEventCancelledError,
  pickNearbyCulturalPlaces,
  pickRelatedEvents,
  resolveEventNeighborhoodContext,
} from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { EventReads } from "@/hooks/use-event-reads";
import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useLatestLoad, useSessionAudience } from "@/lib/auth/session-policy";

export type EventDetailContextState = {
  loading: boolean;
  error: boolean;
  isCancelled: boolean;
  isNotFound: boolean;
  event: LocalEvent | null;
  city: string;
  relatedEvents: LocalEvent[];
  nearbyPlaces: CulturalPlaceListItem[];
  neighborhoods: Neighborhood[];
  neighborhoodContext: ReturnType<typeof resolveEventNeighborhoodContext>;
  tribes: Tribe[];
  passportOffers: PartnerOfferPublic[];
  savedEvents: LocalEvent[];
  culturalPlaces: CulturalPlaceListItem[];
  syncPlanningAfterInterest: (interested: boolean, eventSnapshot: LocalEvent) => Promise<void>;
  reload: () => void;
};

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — politique de session commune (`session-policy.ts`) pour
 * `GET /events/{id}`, `/events` et `/tribes` (routes optionnelles) ; extras personnels réservés à
 * une session confirmée ; réponse périmée ignorée, et sa requête rompue (`reads`).
 */
export function useEventDetailContext(eventId: string, reads: EventReads): EventDetailContextState {
  const api = useYunicityApi();
  const { audience, user } = useSessionAudience();
  const beginLoad = useLatestLoad();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [isCancelled, setIsCancelled] = useState(false);
  const [isNotFound, setIsNotFound] = useState(false);
  const [event, setEvent] = useState<LocalEvent | null>(null);
  const [cityEvents, setCityEvents] = useState<LocalEvent[]>([]);
  const [savedEvents, setSavedEvents] = useState<LocalEvent[]>([]);
  const [neighborhoods, setNeighborhoods] = useState<Neighborhood[]>([]);
  const [culturalPlaces, setCulturalPlaces] = useState<CulturalPlaceListItem[]>([]);
  const [tribes, setTribes] = useState<Tribe[]>([]);
  const [passportOffers, setPassportOffers] = useState<PartnerOfferPublic[]>([]);

  const load = useCallback(async () => {
    const isCurrent = beginLoad();
    // Autre fiche ou autre session : aucune lecture antérieure ne doit continuer, même s'il faut attendre.
    reads.stop();
    setLoading(true);
    setError(false);
    setIsCancelled(false);
    setIsNotFound(false);
    if (audience === "wait" || (audience === "personalized" && user === null)) {
      return;
    }
    if (audience === "undetermined") {
      setEvent(null);
      setError(true);
      setLoading(false);
      return;
    }
    const visitor = audience === "public";
    const read = reads.start();

    try {
      const detail = visitor
        ? await api.events.getEventPublic(eventId, read.signal)
        : await api.events.getEvent(eventId, read.signal);
      reads.stop(read);
      if (!isCurrent()) {
        return;
      }
      setEvent(detail);
      const activeCity = detail.city.trim() || user?.city?.trim() || "Reims";

      const requests: [
        Promise<unknown>,
        Promise<unknown>,
        Promise<unknown>,
        Promise<unknown>,
        Promise<unknown>,
        Promise<unknown>?,
      ] = [
        visitor
          ? api.events.listEventsPublic({ city: activeCity })
          : api.events.listEvents({ city: activeCity }),
        api.neighborhoods.listNeighborhoods({ city: activeCity, page_size: 12 }),
        api.listCulturalPlaces({ city: activeCity, featured: true, limit: 16 }),
        visitor
          ? api.tribes.listTribesPublic({ city: activeCity, page_size: 6 })
          : api.tribes.listTribes({ city: activeCity, page_size: 6 }),
        api.fetchPublicPartnerOffers({ city: activeCity, limit: 8 }),
      ];

      if (!visitor && user) {
        requests.push(api.events.listSavedEvents());
      }

      const results = await Promise.allSettled(requests);
      if (!isCurrent()) {
        return;
      }
      const [eventsRes, hoodsRes, cultureRes, tribesRes, offersRes, savedRes] = results;

      if (eventsRes.status === "fulfilled") {
        const value = eventsRes.value as Awaited<ReturnType<typeof api.events.listEvents>>;
        setCityEvents(filterAgendaUpcomingEvents(value.items));
      } else {
        setCityEvents([]);
      }

      if (hoodsRes.status === "fulfilled") {
        const value = hoodsRes.value as Awaited<
          ReturnType<typeof api.neighborhoods.listNeighborhoods>
        >;
        setNeighborhoods(value.items);
      } else {
        setNeighborhoods([]);
      }

      if (cultureRes.status === "fulfilled") {
        const value = cultureRes.value as Awaited<ReturnType<typeof api.listCulturalPlaces>>;
        setCulturalPlaces(value.items);
      } else {
        setCulturalPlaces([]);
      }

      if (tribesRes.status === "fulfilled") {
        const value = tribesRes.value as Awaited<ReturnType<typeof api.tribes.listTribes>>;
        setTribes(value.items.filter((tribe) => !tribe.is_archived));
      } else {
        setTribes([]);
      }

      if (offersRes.status === "fulfilled") {
        const value = offersRes.value as Awaited<ReturnType<typeof api.fetchPublicPartnerOffers>>;
        setPassportOffers(value.items.slice(0, 4));
      } else {
        setPassportOffers([]);
      }

      if (savedRes?.status === "fulfilled") {
        const value = savedRes.value as Awaited<ReturnType<typeof api.events.listSavedEvents>>;
        setSavedEvents(filterAgendaUpcomingEvents(value.items));
      } else {
        setSavedEvents([]);
      }
    } catch (err) {
      if (!isCurrent()) {
        return;
      }
      setEvent(null);
      if (isEventCancelledError(err)) {
        setIsCancelled(true);
        setIsNotFound(false);
        setError(false);
      } else if (isAuthError(err) && err.status === 404) {
        setIsCancelled(false);
        setIsNotFound(true);
        setError(false);
      } else {
        setIsCancelled(false);
        setIsNotFound(false);
        setError(true);
      }
    } finally {
      reads.stop(read);
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [api, audience, beginLoad, eventId, reads, user]);

  useEffect(() => {
    void load();
  }, [load]);

  const city = event?.city?.trim() || user?.city?.trim() || "Reims";

  const relatedEvents = useMemo(
    () => (event ? pickRelatedEvents(event, cityEvents) : []),
    [cityEvents, event],
  );

  const nearbyPlaces = useMemo(
    () => (event ? pickNearbyCulturalPlaces(event, culturalPlaces) : []),
    [culturalPlaces, event],
  );

  const neighborhoodContext = useMemo(
    () => (event ? resolveEventNeighborhoodContext(event, neighborhoods) : null),
    [event, neighborhoods],
  );

  const syncPlanningAfterInterest = useCallback(
    async (interested: boolean, eventSnapshot: LocalEvent) => {
      if (!user) {
        return;
      }

      setSavedEvents((prev) => {
        if (!interested) {
          return prev.filter((item) => item.id !== eventSnapshot.id);
        }
        const saved = { ...eventSnapshot, interested_by_me: true };
        if (prev.some((item) => item.id === eventSnapshot.id)) {
          return prev.map((item) => (item.id === eventSnapshot.id ? saved : item));
        }
        return filterAgendaUpcomingEvents([saved, ...prev]);
      });

      try {
        const value = await api.events.listSavedEvents();
        setSavedEvents(filterAgendaUpcomingEvents(value.items));
      } catch {
        /* conserve la mise à jour optimiste */
      }
    },
    [api.events, user],
  );

  return {
    loading,
    error,
    isCancelled,
    isNotFound,
    event,
    city,
    relatedEvents,
    nearbyPlaces,
    neighborhoods,
    neighborhoodContext,
    tribes,
    passportOffers,
    savedEvents,
    culturalPlaces,
    syncPlanningAfterInterest,
    reload: load,
  };
}
