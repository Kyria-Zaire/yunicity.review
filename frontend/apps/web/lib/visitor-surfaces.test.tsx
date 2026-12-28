// @vitest-environment jsdom
/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — régressions visiteurs PROUVÉES en production locale contre
 * `58394a71` (matrice du 10/12) : `/neighborhoods` (et `/neighborhoods/explore`), `/events/[id]`,
 * couches de `/map` (`/map/events`, `/map/cultural-places`). Politique de session commune :
 * pending → attente ; authenticated → appels personnalisés ; anonymous confirmé → voie publique
 * explicite ; unknown → état indéterminé, jamais invité. Réponse périmée ignorée après changement
 * de compte. Vrai fournisseur, vrai client, serveur simulé, comptes fictifs.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage } = vi.hoisted(() => ({ reloadPage: vi.fn() }));
vi.mock("@/lib/auth/reload-page", () => ({ reloadPage }));

import { useEventDetailContext } from "@/hooks/use-event-detail-context";
import { useEventReads } from "@/hooks/use-event-reads";
import { useMapCulturalPlaces } from "@/hooks/use-map-cultural-places";
import { useMapEvents } from "@/hooks/use-map-events";
import { useNeighborhoodsPortalContext } from "@/hooks/use-neighborhoods-portal-context";
import { AuthProvider, useAuth } from "@/lib/auth/auth-provider";

const USERS = {
  A: "aaaaaaaa-0000-4000-8000-00000000000a",
  B: "bbbbbbbb-0000-4000-8000-00000000000b",
} as const;
type Owner = keyof typeof USERS;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function ownerOf(token: string | null): Owner | null {
  const match = /^tok-([AB])-\d+$/.exec(token ?? "");
  if (match?.[1] === "A") return "A";
  if (match?.[1] === "B") return "B";
  return null;
}

const tag = (owner: Owner | null) => owner ?? "public";
const event = (id: string) => ({ id, title: id, city: "Reims", starts_at: "2099-01-01T18:00:00Z", ends_at: null, is_cancelled: false });

const server = {
  cookie: "B" as Owner | null,
  refreshNetworkError: false,
  /** Tout jeton d'accès est refusé (401) : simule l'expiration de la session en cours. */
  rejectTokens: false,
  counter: 0,
  gates: new Map<string, Promise<void>>(),
  calls: [] as { path: string; authorization: string | null; credentials: RequestCredentials | undefined }[],
};

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  const authorization = new Headers(init.headers).get("Authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null;
  server.calls.push({ path, authorization, credentials: init.credentials });
  const owner = ownerOf(token);
  const gate = server.gates.get(`${path}:${owner ?? "-"}`);
  if (gate) await gate;

  if (path === "/auth/refresh") {
    if (server.refreshNetworkError) throw new TypeError("Failed to fetch");
    if (!server.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    server.counter += 1;
    return json(200, { access_token: `tok-${server.cookie}-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/login") {
    const parsed: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const email: unknown = parsed && typeof parsed === "object" ? Reflect.get(parsed, "email") : null;
    const who: Owner = email === "b@example.test" ? "B" : "A";
    server.cookie = who;
    server.counter += 1;
    return json(200, {
      access_token: `tok-${who}-${server.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USERS[who], email: `${who.toLowerCase()}@example.test`, city: "Reims" },
    });
  }
  if (owner && server.rejectTokens) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  // Routes à authentification OPTIONNELLE : vue publique sans jeton, personnalisée avec.
  if (path === "/events/evt-1") return json(200, event(`evt-1-${tag(owner)}`));
  if (path === "/events") return json(200, { items: [event(`evt-${tag(owner)}`)], total: 1 });
  if (path === "/tribes") return json(200, { items: [{ id: `tribe-${tag(owner)}`, is_archived: false }], total: 1 });
  if (path === "/map/events") return json(200, { events: [{ id: `map-${tag(owner)}` }], truncated: false });
  if (path === "/map/cultural-places") return json(200, { places: [{ id: `lieu-${tag(owner)}` }] });
  if (["/neighborhoods", "/cultural-places", "/partner-offers"].includes(path)) return json(200, { items: [], total: 0 });
  if (!owner) return json(401, { code: "UNAUTHORIZED", detail: "authentification requise" });
  if (path === "/auth/me") return json(200, { id: USERS[owner], email: `${owner.toLowerCase()}@example.test`, city: "Reims" });
  if (path === "/events/me/saved") return json(200, { items: [event(`saved-${owner}`)], total: 1 });
  return json(200, { items: [] });
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

let auth: ReturnType<typeof useAuth> | null = null;
type Shown = { error: unknown; value: unknown };

function NeighborhoodsProbe() {
  auth = useAuth();
  const state = useNeighborhoodsPortalContext("Reims");
  return <pre data-testid="state">{JSON.stringify({ error: state.error, value: state.events.map((item) => item.id) })}</pre>;
}
function EventDetailProbe() {
  auth = useAuth();
  const state = useEventDetailContext("evt-1", useEventReads());
  return <pre data-testid="state">{JSON.stringify({ error: state.error, value: state.event ? [state.event.title] : [] })}</pre>;
}
function MapEventsProbe() {
  auth = useAuth();
  const state = useMapEvents("Reims");
  return <pre data-testid="state">{JSON.stringify({ error: state.error, value: state.events.map((item) => item.id) })}</pre>;
}
function MapPlacesProbe() {
  auth = useAuth();
  const state = useMapCulturalPlaces("Reims");
  const error: unknown = Reflect.get(state, "error");
  return <pre data-testid="state">{JSON.stringify({ error: error ?? null, value: state.places.map((item) => item.id) })}</pre>;
}

const shown = (): Shown => JSON.parse(screen.getByTestId("state").textContent ?? "{}") as Shown;
const callsTo = (path: string) => server.calls.filter((call) => call.path === path);

function mount(Probe: () => ReactElement) {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
}

beforeEach(() => {
  Object.assign(server, { cookie: "B", refreshNetworkError: false, rejectTokens: false, counter: 0 });
  server.gates.clear();
  server.calls.length = 0;
  reloadPage.mockReset();
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.unstubAllGlobals();
});

const SURFACES = [
  { name: "/neighborhoods (useNeighborhoodsPortalContext)", Probe: NeighborhoodsProbe, path: "/events", value: (o: string) => [`evt-${o}`] },
  { name: "/events/[id] (useEventDetailContext)", Probe: EventDetailProbe, path: "/events/evt-1", value: (o: string) => [`evt-1-${o}`] },
  { name: "/map events layer (useMapEvents)", Probe: MapEventsProbe, path: "/map/events", value: (o: string) => [`map-${o}`] },
  { name: "/map places layer (useMapCulturalPlaces)", Probe: MapPlacesProbe, path: "/map/cultural-places", value: (o: string) => [`lieu-${o}`] },
] as const;

describe.each(SURFACES)("$name", ({ Probe, path, value }) => {
  it("confirmed visitor (initial refresh refused): public content through the explicit public path", async () => {
    server.cookie = null;
    mount(Probe);

    await waitFor(() => expect(shown().value).toEqual(value("public")));
    expect(shown().error).toBeFalsy();
    expect(callsTo(path).length).toBeGreaterThan(0);
    expect(callsTo(path).every((call) => call.authorization === null && call.credentials === "omit")).toBe(true);
  });

  it("signed-in session: personalised, authenticated path only", async () => {
    mount(Probe);

    await waitFor(() => expect(shown().value).toEqual(value("B")));
    expect(callsTo(path).every((call) => call.authorization?.startsWith("Bearer tok-B-"))).toBe(true);
  });

  it("undetermined start (network error on the initial refresh): explicit undetermined state, never a visitor", async () => {
    server.refreshNetworkError = true;
    mount(Probe);

    await waitFor(() => expect(auth?.isLoading).toBe(false));
    await waitFor(() => expect(shown().error).toBeTruthy());
    expect(shown().value).toEqual([]);
    expect(callsTo(path).filter((call) => call.credentials === "omit")).toHaveLength(0);
  });

  it("undetermined start stays undetermined after a failed authenticated call clears the local session", async () => {
    server.refreshNetworkError = true;
    mount(Probe);
    await waitFor(() => expect(auth?.isLoading).toBe(false));

    // Appel authentifié : 401 → refresh en erreur réseau → effacement LOCAL de la session. Le
    // serveur n'a rien confirmé : l'identité reste indéterminée, jamais « visiteur ».
    await act(async () => {
      await auth?.refreshUser().catch(() => undefined);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(auth?.sessionStatus).toBe("unknown");
    expect(shown().error).toBeTruthy();
    expect(callsTo(path).filter((call) => call.credentials === "omit")).toHaveLength(0);
  });

  it("signed-in session, business 401 then refresh fails on the network: undetermined, no public switch", async () => {
    mount(Probe);
    await waitFor(() => expect(shown().value).toEqual(value("B")));
    server.rejectTokens = true;
    server.refreshNetworkError = true;
    const since = server.calls.length;

    // Requête métier authentifiée : 401 → refresh en erreur réseau → effacement LOCAL de la session.
    await act(async () => {
      await auth?.refreshUser().catch(() => undefined);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(auth?.sessionStatus).toBe("unknown");
    await waitFor(() => expect(shown().error).toBeTruthy());
    expect(server.calls.slice(since).filter((call) => call.path === path && call.credentials === "omit")).toHaveLength(0);
  });

  it("signed-in session, business 401 then refresh REFUSED by the server: confirmed absence, public path", async () => {
    mount(Probe);
    await waitFor(() => expect(shown().value).toEqual(value("B")));
    server.rejectTokens = true;
    server.cookie = null;

    await act(async () => {
      await auth?.refreshUser().catch(() => undefined);
    });

    expect(auth?.sessionStatus).toBe("anonymous");
    await waitFor(() => expect(shown().value).toEqual(value("public")));
    expect(callsTo(path).some((call) => call.authorization === null && call.credentials === "omit")).toBe(true);
  });

  it("account change while a load is pending: the old session's late response is ignored", async () => {
    server.cookie = "A";
    const gateA = deferred();
    server.gates.set(`${path}:A`, gateA.promise);
    mount(Probe);
    await waitFor(() => expect(callsTo(path).some((call) => call.authorization?.startsWith("Bearer tok-A-"))).toBe(true));

    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await waitFor(() => expect(shown().value).toEqual(value("B")));

    await act(async () => {
      gateA.release();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(shown().value).toEqual(value("B"));
  });
});
