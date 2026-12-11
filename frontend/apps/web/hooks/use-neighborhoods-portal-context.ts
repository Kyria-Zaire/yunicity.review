"use client";

import type {
  CulturalPlaceListItem,
  LocalEvent,
  Neighborhood,
  PartnerOfferPublic,
  Tribe,
} from "@yunicity/types";
import { filterAgendaUpcomingEvents, keepOfficialSectors } from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useLatestLoad, useSessionAudience } from "@/lib/auth/session-policy";

export type NeighborhoodsPortalContextState = {
  city: string;
  loading: boolean;
  error: boolean;
  neighborhoods: Neighborhood[];
  events: LocalEvent[];
  culturalPlaces: CulturalPlaceListItem[];
  tribes: Tribe[];
  passportOffers: PartnerOfferPublic[];
  reload: () => void;
};

const DEFAULT_CITY = "Reims";
/** 12 secteurs + 3 fusionnés encore actifs en QA (15 lignes) avant `keepOfficialSectors`. */
const NEIGHBORHOOD_PORTAL_PAGE_SIZE = 24;

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — politique de session commune (`session-policy.ts`) pour les
 * routes optionnelles `/events` et `/tribes` ; les autres appels (quartiers, lieux, offres) sont
 * publics par contrat et inchangés.
 */
export function useNeighborhoodsPortalContext(initialCity?: string): NeighborhoodsPortalContextState {
  const api = useYunicityApi();
  const { audience, user } = useSessionAudience();
  const beginLoad = useLatestLoad();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [neighborhoods, setNeighborhoods] = useState<Neighborhood[]>([]);
  const [events, setEvents] = useState<LocalEvent[]>([]);
  const [culturalPlaces, setCulturalPlaces] = useState<CulturalPlaceListItem[]>([]);
  const [tribes, setTribes] = useState<Tribe[]>([]);
  const [passportOffers, setPassportOffers] = useState<PartnerOfferPublic[]>([]);

  const city = useMemo(
    () => initialCity?.trim() || user?.city?.trim() || DEFAULT_CITY,
    [initialCity, user?.city],
  );

  const load = useCallback(async () => {
    const isCurrent = beginLoad();
    setLoading(true);
    setError(false);
    if (audience === "wait" || (audience === "personalized" && user === null)) {
      return;
    }
    if (audience === "undetermined") {
      setEvents([]);
      setTribes([]);
      setError(true);
      setLoading(false);
      return;
    }
    const visitor = audience === "public";
    try {
      const results = await Promise.allSettled([
        api.neighborhoods.listNeighborhoods({ city, page_size: NEIGHBORHOOD_PORTAL_PAGE_SIZE }),
        visitor ? api.events.listEventsPublic({ city }) : api.events.listEvents({ city }),
        api.listCulturalPlaces({ city, limit: 48 }),
        visitor
          ? api.tribes.listTribesPublic({ city, page_size: 8 })
          : api.tribes.listTribes({ city, page_size: 8 }),
        api.fetchPublicPartnerOffers({ city, limit: 8 }),
      ]);
      if (!isCurrent()) {
        return;
      }

      const [hoodsRes, eventsRes, placesRes, tribesRes, offersRes] = results;

      if (hoodsRes.status === "fulfilled") {
        // Ni plus ni moins que les 12 secteurs officiels : un environnement dont la base n'a
        // pas rejoué le seed catalog renvoie encore les 3 quartiers fusionnés comme actifs.
        setNeighborhoods(keepOfficialSectors(hoodsRes.value.items));
      } else {
        setNeighborhoods([]);
      }

      if (eventsRes.status === "fulfilled") {
        setEvents(filterAgendaUpcomingEvents(eventsRes.value.items));
      } else {
        setEvents([]);
      }

      if (placesRes.status === "fulfilled") {
        setCulturalPlaces(placesRes.value.items);
      } else {
        setCulturalPlaces([]);
      }

      if (tribesRes.status === "fulfilled") {
        setTribes(tribesRes.value.items.filter((tribe) => !tribe.is_archived));
      } else {
        setTribes([]);
      }

      if (offersRes.status === "fulfilled") {
        setPassportOffers(offersRes.value.items.slice(0, 4));
      } else {
        setPassportOffers([]);
      }
    } catch {
      if (isCurrent()) {
        setError(true);
      }
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [api, audience, beginLoad, city, user]);

  useEffect(() => {
    void load();
  }, [load]);

  return {
    city,
    loading,
    error,
    neighborhoods,
    events,
    culturalPlaces,
    tribes,
    passportOffers,
    reload: load,
  };
}

