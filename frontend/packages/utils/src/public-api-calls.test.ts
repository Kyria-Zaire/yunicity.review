/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — E1 : seuls les appels dont le CONTRAT SERVEUR confirme
 * l'absence d'authentification ET de personnalisation passent par la voie publique.
 * Preuve serveur (lecture AST des gestionnaires, 10/12) : paramètres de chemin / requête et
 * session de base seulement ; aucun utilisateur, aucune requête brute, aucun en-tête ni cookie.
 * Les routes à authentification optionnelle restent authentifiées (garde-fou ci-dessous).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthClient } from "./auth/auth-client";
import { MemoryTokenStorage } from "./storage/memory-token-storage";
import { createYunicityApi, type YunicityApi } from "./yunicity-api";

const API = "https://api.test";

interface Seen {
  path: string;
  authorization: string | null;
  credentials: RequestCredentials | undefined;
  cache: RequestCache | undefined;
}

const seen: Seen[] = [];

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  seen.push({
    path,
    authorization: new Headers(init.headers).get("Authorization"),
    credentials: init.credentials,
    cache: init.cache,
  });
  if (path === "/auth/login") {
    return new Response(
      JSON.stringify({ access_token: "tok-A-1", token_type: "bearer", expires_in: 900, user: { id: "u-a" } }),
      { status: 200 },
    );
  }
  return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
}

let api: YunicityApi;

beforeEach(async () => {
  seen.length = 0;
  vi.stubGlobal("fetch", fakeFetch);
  const client = createAuthClient({
    apiBaseUrl: API,
    platform: "web",
    storage: new MemoryTokenStorage(),
    accountSwitchProtection: true,
  });
  await client.login({ email: "a@example.test", password: "fictif" });
  api = createYunicityApi(client, API);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PUBLIC_CALLS: [string, string, () => Promise<unknown>][] = [
  ["GET /cultural-places", "/cultural-places", () => api.culturalPlaces.listPlaces({ city: "Reims" })],
  ["GET /cultural-places/stats", "/cultural-places/stats", () => api.culturalPlaces.getPlacesStats("Reims")],
  ["GET /cultural-places/{slug}", "/cultural-places/lieu-fictif", () => api.culturalPlaces.getPlace("lieu-fictif", "Reims")],
  ["GET /creator-content", "/creator-content", () => api.creatorPublic.listCreatorContent()],
  ["GET /creator-content/{id}", "/creator-content/c-1", () => api.creatorPublic.getCreatorContentDetail("c-1")],
  ["GET /public/creators", "/public/creators", () => api.creatorPublic.listCreators()],
  ["GET /public/creators/{id}", "/public/creators/cr-1", () => api.creatorPublic.getCreatorProfile("cr-1")],
  ["GET /neighborhoods", "/neighborhoods", () => api.neighborhoods.listNeighborhoods({ city: "Reims" })],
  ["GET /neighborhoods/{slug}", "/neighborhoods/q-1", () => api.neighborhoods.getNeighborhood("q-1", "Reims")],
  ["GET /neighborhoods/{slug}/context", "/neighborhoods/q-1/context", () => api.neighborhoods.getNeighborhoodContext("q-1", "Reims")],
  ["GET /partners", "/partners", () => api.partners.listPartners({ city: "Reims" })],
  ["GET /partners/{slug}", "/partners/p-1", () => api.partners.getPartner("p-1", "Reims")],
  ["GET /partners/{slug}/offers", "/partners/p-1/offers", () => api.partners.listPartnerOffers("p-1", "Reims")],
  ["GET /partners/{slug}/creator-content", "/partners/p-1/creator-content", () => api.partners.listPartnerCreatorContent("p-1")],
  ["GET /partners/{slug}/events", "/partners/p-1/events", () => api.partners.listPartnerEvents("p-1")],
  ["GET /subscriptions/plans", "/subscriptions/plans", () => api.subscriptions.listPlans()],
  ["GET /subscriptions/community-stats", "/subscriptions/community-stats", () => api.subscriptions.getCommunityStats()],
  ["GET /transit/nearby", "/transit/nearby", () => api.transit.getNearby({ lat: 49.25, lon: 4.03 })],
  ["GET /weather/current", "/weather/current", () => api.weather.getCurrentWeather({ city: "Reims" })],
];

describe("public API calls confirmed by the server contract (E1)", () => {
  for (const [label, path, call] of PUBLIC_CALLS) {
    it(`${label} goes through the explicit public path`, async () => {
      await call().catch(() => undefined);

      expect(seen.filter((entry) => entry.path === path)).toEqual([
        { path, authorization: null, credentials: "omit", cache: "no-store" },
      ]);
    });
  }

  it("an optional-auth route (GET /map/cultural-places) stays authenticated: no blanket switch", async () => {
    await api.culturalPlaces
      .listMapPlaces({ city: "Reims", lat_min: 49.2, lon_min: 3.98, lat_max: 49.3, lon_max: 4.1 })
      .catch(() => undefined);

    const call = seen.find((entry) => entry.path === "/map/cultural-places");
    expect(call?.authorization).toBe("Bearer tok-A-1");
  });
});

/**
 * Routes à authentification OPTIONNELLE (`GET /events`, `GET /tribes`) : variantes publiques
 * DISTINCTES, réservées à un visiteur confirmé par le fournisseur ; les méthodes historiques restent
 * authentifiées (pas de basculement global).
 */
const MAP_BOUNDS = { city: "Reims", lat_min: 49.2, lon_min: 3.98, lat_max: 49.3, lon_max: 4.1 };

describe("optional-auth routes: distinct explicit public variants for a confirmed visitor", () => {
  const VARIANTS: [string, string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["GET /events", "/events", () => api.events.listEventsPublic({ city: "Reims" }), () => api.events.listEvents({ city: "Reims" })],
    ["GET /tribes", "/tribes", () => api.tribes.listTribesPublic({ city: "Reims", page_size: 6 }), () => api.tribes.listTribes({ city: "Reims", page_size: 6 })],
    ["GET /events/{id}", "/events/evt-1", () => api.events.getEventPublic("evt-1"), () => api.events.getEvent("evt-1")],
    ["GET /map/events", "/map/events", () => api.listMapEventsPublic(MAP_BOUNDS), () => api.listMapEvents(MAP_BOUNDS)],
    ["GET /map/cultural-places", "/map/cultural-places", () => api.listMapCulturalPlacesPublic(MAP_BOUNDS), () => api.listMapCulturalPlaces(MAP_BOUNDS)],
  ];

  for (const [label, path, publicCall, authenticatedCall] of VARIANTS) {
    it(`${label}: the public variant sends no token, no cookie and uses no cache`, async () => {
      await publicCall();

      expect(seen.filter((entry) => entry.path === path)).toEqual([
        { path, authorization: null, credentials: "omit", cache: "no-store" },
      ]);
    });

    it(`${label}: the historical method stays authenticated`, async () => {
      await authenticatedCall();

      expect(seen.find((entry) => entry.path === path)?.authorization).toBe("Bearer tok-A-1");
    });
  }

  it("no other public call targets an optional-auth route (static check of the API sources)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const OPTIONAL = /getPublicJson<[^>]*>\(\s*[`"'](\/events|\/tribes|\/map\/|\/search|\/profile\/|\/users\/|\/organizations\/)/;
    const offenders = readdirSync(here)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => OPTIONAL.test(readFileSync(join(here, name), "utf8")))
      .sort();
    expect(offenders).toEqual([]);
    // Les deux variantes passent par leur constructeur de segment, partagé avec la méthode authentifiée.
    expect(readFileSync(join(here, "events-api.ts"), "utf8")).toContain("getPublicJson<LocalEventListResponse>(eventsListSegment(params))");
    expect(readFileSync(join(here, "tribes-api.ts"), "utf8")).toContain("getPublicJson<TribeListResponse>(tribesListSegment(params))");
    expect(readFileSync(join(here, "events-api.ts"), "utf8")).toContain("getPublicJson<LocalEvent>(eventDetailSegment(eventId), { signal })");
    expect(readFileSync(join(here, "map-events-api.ts"), "utf8")).toContain("getPublicJson<MapEventListResponse>(mapEventsSegment(params))");
    expect(readFileSync(join(here, "cultural-places-api.ts"), "utf8")).toContain("getPublicJson<MapCulturalPlaceListResponse>(mapCulturalPlacesSegment(params))");
    // Exactement cinq variantes publiques de routes optionnelles, pas une de plus.
    const variants = readdirSync(here)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .flatMap((name) => readFileSync(join(here, name), "utf8").match(/getPublicJson<[^>]+>\((eventsListSegment|eventDetailSegment|tribesListSegment|mapEventsSegment|mapCulturalPlacesSegment)\(/g) ?? []);
    expect(variants).toHaveLength(5);
  });
});
