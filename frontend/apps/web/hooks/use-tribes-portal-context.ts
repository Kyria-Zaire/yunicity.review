"use client";

import type {
  CulturalPlaceListItem,
  LocalEvent,
  Neighborhood,
  PartnerOfferPublic,
  Tribe,
  TribeInvitationPending,
} from "@yunicity/types";
import { filterAgendaUpcomingEvents } from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useLatestLoad, useSessionAudience } from "@/lib/auth/session-policy";

export type TribesPortalContextState = {
  city: string;
  loading: boolean;
  error: boolean;
  tribes: Tribe[];
  events: LocalEvent[];
  neighborhoods: Neighborhood[];
  culturalPlaces: CulturalPlaceListItem[];
  offers: PartnerOfferPublic[];
  invitations: TribeInvitationPending[];
  reload: () => void;
};

const DEFAULT_CITY = "Reims";

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — le chargement attend la fin du démarrage du fournisseur :
 * session confirmée → appels authentifiés (personnalisés) ; absence de session confirmée → voie
 * publique explicite pour les routes optionnelles (`/tribes`, `/events`) ; identité indéterminée →
 * erreur explicite. Un échec du chargement des tribus est une ERREUR, jamais une liste vide. Une
 * réponse d'un chargement dépassé (changement de compte, démontage) est ignorée.
 */
export function useTribesPortalContext(initialCity?: string): TribesPortalContextState {
  const api = useYunicityApi();
  const { audience, user } = useSessionAudience();
  const beginLoad = useLatestLoad();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [tribes, setTribes] = useState<Tribe[]>([]);
  const [events, setEvents] = useState<LocalEvent[]>([]);
  const [neighborhoods, setNeighborhoods] = useState<Neighborhood[]>([]);
  const [culturalPlaces, setCulturalPlaces] = useState<CulturalPlaceListItem[]>([]);
  const [offers, setOffers] = useState<PartnerOfferPublic[]>([]);
  const [invitations, setInvitations] = useState<TribeInvitationPending[]>([]);

  const city = useMemo(
    () => initialCity?.trim() || user?.city?.trim() || DEFAULT_CITY,
    [initialCity, user?.city],
  );

  const load = useCallback(async () => {
    const isCurrent = beginLoad();
    setLoading(true);
    setError(false);

    // Démarrage en cours : aucun appel ; le chargement reprendra quand l'état sera établi.
    if (audience === "wait" || (audience === "personalized" && user === null)) {
      return;
    }
    // Identité indéterminée : jamais traitée comme un visiteur, jamais un faux état vide.
    if (audience === "undetermined") {
      setTribes([]);
      setEvents([]);
      setInvitations([]);
      setError(true);
      setLoading(false);
      return;
    }
    const visitor = audience === "public";
    const signedIn = audience === "personalized" && user !== null;

    try {
      const [tribesRes, eventsRes, hoodsRes, placesRes, offersRes, invitationsRes] =
        await Promise.allSettled([
          visitor
            ? api.tribes.listTribesPublic({ city, page_size: 24 })
            : api.tribes.listTribes({ city, page_size: 24 }),
          visitor ? api.events.listEventsPublic({ city }) : api.events.listEvents({ city }),
          api.neighborhoods.listNeighborhoods({ city, page_size: 20 }),
          api.listCulturalPlaces({ city, limit: 20 }),
          api.fetchPublicPartnerOffers({ city, limit: 8 }),
          signedIn ? api.tribes.listMyTribeInvitations() : Promise.resolve({ items: [] }),
        ]);
      if (!isCurrent()) {
        return;
      }

      if (tribesRes.status === "fulfilled") {
        setTribes(tribesRes.value.items.filter((tribe) => !tribe.is_archived));
      } else {
        setTribes([]);
        setError(true);
      }
      setEvents(eventsRes.status === "fulfilled" ? filterAgendaUpcomingEvents(eventsRes.value.items) : []);
      setNeighborhoods(
        hoodsRes.status === "fulfilled" ? hoodsRes.value.items.filter((hood) => hood.is_active) : [],
      );
      setCulturalPlaces(placesRes.status === "fulfilled" ? placesRes.value.items : []);
      setOffers(offersRes.status === "fulfilled" ? offersRes.value.items.slice(0, 4) : []);
      setInvitations(
        invitationsRes.status === "fulfilled" ? invitationsRes.value.items : [],
      );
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
    tribes,
    events,
    neighborhoods,
    culturalPlaces,
    offers,
    invitations,
    reload: load,
  };
}

