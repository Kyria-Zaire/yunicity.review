"use client";

import type { MapCulturalPlaceItem } from "@yunicity/types";
import { resolveCityLoadBbox } from "@yunicity/utils";
import { useCallback, useEffect, useRef, useState } from "react";

import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useSessionAudience } from "@/lib/auth/session-policy";

const MAP_CULTURAL_LIMIT = 50;

// T5 — chargement UNIQUE : tous les lieux de la ville (toutes catégories) en une requête au
// montage, bbox ville borné sous le garde-fou serveur. Le filtrage culture/nature se fait côté
// client (filterPlacesByPortalFilters), donc plus de re-fetch réseau ni au pan ni au changement
// de filtre catégorie.
// AUTH-REFRESH-ACCOUNT-SWITCH-01 — politique de session commune (`session-policy.ts`) pour
// `GET /map/cultural-places` (route optionnelle). `error` ne signale QUE l'identité indéterminée :
// un échec de chargement reste silencieux, comme avant ce lot.
export function useMapCulturalPlaces(city: string) {
  const api = useYunicityApi();
  const { audience, user } = useSessionAudience();
  const [places, setPlaces] = useState<MapCulturalPlaceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const fetchPlaces = useCallback(async () => {
    const trimmedCity = city.trim();
    if (!trimmedCity) return;

    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    if (audience === "wait" || (audience === "personalized" && user === null)) {
      return;
    }
    if (audience === "undetermined") {
      setPlaces([]);
      setError("session_undetermined");
      setLoading(false);
      return;
    }
    const params = { ...resolveCityLoadBbox(trimmedCity), city: trimmedCity, limit: MAP_CULTURAL_LIMIT };
    try {
      const response =
        audience === "public"
          ? await api.listMapCulturalPlacesPublic(params)
          : await api.listMapCulturalPlaces(params);
      if (requestId !== requestIdRef.current) return;
      setPlaces(response.places);
    } catch {
      if (requestId !== requestIdRef.current) return;
      setPlaces([]);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [api, audience, city, user]);

  useEffect(() => {
    void fetchPlaces();
  }, [fetchPlaces]);

  return { places, loading, error };
}
