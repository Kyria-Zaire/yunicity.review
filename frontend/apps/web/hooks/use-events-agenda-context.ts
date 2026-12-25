"use client";

import type {
  CulturalPlaceListItem,
  LocalEvent,
  Neighborhood,
  PartnerOfferPublic,
  Tribe,
} from "@yunicity/types";
import { filterAgendaUpcomingEvents } from "@yunicity/utils";
import { useCallback, useEffect, useState } from "react";

import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useLatestLoad, useSessionAudience } from "@/lib/auth/session-policy";

export type EventsAgendaContextState = {
  city: string;
  loading: boolean;
  error: boolean;
  events: LocalEvent[];
  savedEvents: LocalEvent[];
  tribes: Tribe[];
  neighborhoods: Neighborhood[];
  culturalPlaces: CulturalPlaceListItem[];
  passportOffers: PartnerOfferPublic[];
  interests: string[];
  passportStampsCount: number;
  reload: () => void;
};

const DEFAULT_CITY = "Reims";

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — le chargement attend la fin du démarrage du fournisseur :
 * session confirmée → appels authentifiés (personnalisés) ; absence de session confirmée → voie
 * publique explicite pour les routes optionnelles (`/events`, `/tribes`) ; identité indéterminée →
 * erreur explicite. Une réponse d'un chargement dépassé (changement de compte, démontage) est ignorée.
 */
export function useEventsAgendaContext(city: string): EventsAgendaContextState {
  const api = useYunicityApi();
  const { audience, user } = useSessionAudience();
  const beginLoad = useLatestLoad();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [events, setEvents] = useState<LocalEvent[]>([]);
  const [savedEvents, setSavedEvents] = useState<LocalEvent[]>([]);
  const [tribes, setTribes] = useState<Tribe[]>([]);
  const [neighborhoods, setNeighborhoods] = useState<Neighborhood[]>([]);
  const [culturalPlaces, setCulturalPlaces] = useState<CulturalPlaceListItem[]>([]);
  const [passportOffers, setPassportOffers] = useState<PartnerOfferPublic[]>([]);
  const [interests, setInterests] = useState<string[]>([]);
  const [passportStampsCount, setPassportStampsCount] = useState(0);

  const load = useCallback(async () => {
    const isCurrent = beginLoad();
    const activeCity = city.trim() || user?.city?.trim() || DEFAULT_CITY;
    setError(false);
    setLoading(true);

    // Démarrage en cours : aucun appel ; le chargement reprendra quand l'état sera établi.
    if (audience === "wait" || (audience === "personalized" && user === null)) {
      return;
    }
    // Identité indéterminée : jamais traitée comme un visiteur, jamais un faux état vide.
    if (audience === "undetermined") {
      setEvents([]);
      setSavedEvents([]);
      setTribes([]);
      setError(true);
      setLoading(false);
      return;
    }
    const visitor = audience === "public";
    const signedIn = audience === "personalized" && user !== null;

    try {
      const requests: Promise<unknown>[] = [
        visitor
          ? api.events.listEventsPublic({ city: activeCity })
          : api.events.listEvents({ city: activeCity }),
        api.neighborhoods.listNeighborhoods({ city: activeCity, page_size: 12 }),
        api.listCulturalPlaces({ city: activeCity, featured: true, limit: 24 }),
        visitor
          ? api.tribes.listTribesPublic({ city: activeCity, page_size: 6 })
          : api.tribes.listTribes({ city: activeCity, page_size: 6 }),
        api.fetchPublicPartnerOffers({ city: activeCity, limit: 8 }),
      ];

      if (signedIn) {
        requests.push(api.events.listSavedEvents());
        requests.push(api.profile.getProfileMe());
      }

      const results = await Promise.allSettled(requests);
      if (!isCurrent()) {
        return;
      }
      const eventsRes = results[0];
      const hoodsRes = results[1];
      const cultureRes = results[2];
      const tribesRes = results[3];
      const offersRes = results[4];
      const savedRes = signedIn ? results[5] : undefined;
      const profileRes = signedIn ? results[6] : undefined;

      if (eventsRes?.status === "fulfilled") {
        const value = eventsRes.value as Awaited<ReturnType<typeof api.events.listEvents>>;
        setEvents(filterAgendaUpcomingEvents(value.items));
      } else {
        setEvents([]);
        setError(true);
      }

      if (hoodsRes?.status === "fulfilled") {
        const value = hoodsRes.value as Awaited<
          ReturnType<typeof api.neighborhoods.listNeighborhoods>
        >;
        setNeighborhoods(value.items);
      } else {
        setNeighborhoods([]);
      }

      if (cultureRes?.status === "fulfilled") {
        const value = cultureRes.value as Awaited<ReturnType<typeof api.listCulturalPlaces>>;
        setCulturalPlaces(value.items);
      } else {
        setCulturalPlaces([]);
      }

      if (tribesRes?.status === "fulfilled") {
        const value = tribesRes.value as Awaited<ReturnType<typeof api.tribes.listTribes>>;
        setTribes(value.items.filter((tribe) => !tribe.is_archived));
      } else {
        setTribes([]);
      }

      if (offersRes?.status === "fulfilled") {
        const value = offersRes.value as Awaited<ReturnType<typeof api.fetchPublicPartnerOffers>>;
        setPassportOffers(value.items);
      } else {
        setPassportOffers([]);
      }

      if (savedRes?.status === "fulfilled") {
        const value = savedRes.value as Awaited<ReturnType<typeof api.events.listSavedEvents>>;
        setSavedEvents(filterAgendaUpcomingEvents(value.items));
      } else {
        setSavedEvents([]);
      }

      if (profileRes?.status === "fulfilled") {
        const value = profileRes.value as Awaited<ReturnType<typeof api.profile.getProfileMe>>;
        setInterests(value.interests ?? []);
        const passport = await api.getPassportMeIfActive(value);
        if (!isCurrent()) {
          return;
        }
        setPassportStampsCount(passport?.stats.stamps_count ?? 0);
      } else {
        setInterests([]);
        setPassportStampsCount(0);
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
    city: city.trim() || user?.city?.trim() || DEFAULT_CITY,
    loading,
    error,
    events,
    savedEvents,
    tribes,
    neighborhoods,
    culturalPlaces,
    passportOffers,
    interests,
    passportStampsCount,
    reload: load,
  };
}
