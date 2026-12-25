// @vitest-environment jsdom
/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — parcours visiteurs de `/sortir` (`useEventsAgendaContext`) et de
 * `/tribes` (`useTribesPortalContext`) : le chargement attend la fin du démarrage du fournisseur ;
 * session confirmée → chemin authentifié ; absence confirmée → voie publique explicite (sans jeton
 * ni cookie) ; démarrage indéterminé → erreur explicite, jamais un faux état vide ; réponse d'une
 * session remplacée ignorée. Vrai fournisseur, vrai client, serveur simulé, comptes fictifs.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage } = vi.hoisted(() => ({ reloadPage: vi.fn() }));
vi.mock("@/lib/auth/reload-page", () => ({ reloadPage }));

import { AuthProvider, useAuth } from "@/lib/auth/auth-provider";

import { useEventsAgendaContext } from "@/hooks/use-events-agenda-context";
import { useTribesPortalContext } from "@/hooks/use-tribes-portal-context";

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

const event = (id: string) => ({ id, title: id, starts_at: "2099-01-01T18:00:00Z", ends_at: null, is_cancelled: false });
const tribe = (id: string) => ({ id, name: id, slug: id, is_archived: false });

const server = {
  cookie: "B" as Owner | null,
  refreshNetworkError: false,
  failEvents: false,
  failTribes: false,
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
  // Routes optionnelles : vue publique sans jeton, vue personnalisée avec un jeton valide.
  if (path === "/events") {
    if (server.failEvents) return json(500, { detail: "indisponible" });
    return json(200, { items: [event(owner ? `evt-${owner}` : "evt-public")], total: 1 });
  }
  if (path === "/tribes") {
    if (server.failTribes) return json(500, { detail: "indisponible" });
    return json(200, { items: [tribe(owner ? `tribe-${owner}` : "tribe-public")], total: 1 });
  }
  if (["/neighborhoods", "/cultural-places", "/partner-offers"].includes(path)) {
    return json(200, { items: [], total: 0 });
  }
  if (!owner) return json(401, { code: "UNAUTHORIZED", detail: "authentification requise" });
  if (path === "/auth/me") return json(200, { id: USERS[owner], email: `${owner.toLowerCase()}@example.test`, city: "Reims" });
  if (path === "/events/me/saved") return json(200, { items: [event(`saved-${owner}`)], total: 1 });
  if (path === "/profile/me") return json(200, { interests: [`interet-${owner}`], has_active_passport: false });
  if (path === "/tribe-invitations/me") return json(200, { items: [{ id: `invitation-${owner}` }] });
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

function AgendaProbe() {
  auth = useAuth();
  const state = useEventsAgendaContext("Reims");
  return (
    <pre data-testid="state">
      {JSON.stringify({
        loading: state.loading,
        error: state.error,
        events: state.events.map((item) => item.id),
        saved: state.savedEvents.map((item) => item.id),
        tribes: state.tribes.map((item) => item.id),
        interests: state.interests,
      })}
    </pre>
  );
}

function TribesProbe() {
  auth = useAuth();
  const state = useTribesPortalContext("Reims");
  return (
    <pre data-testid="state">
      {JSON.stringify({
        loading: state.loading,
        error: state.error,
        tribes: state.tribes.map((item) => item.id),
        events: state.events.map((item) => item.id),
        invitations: state.invitations.map((item) => item.id),
      })}
    </pre>
  );
}

type Shown = { loading: boolean; error: boolean; [key: string]: unknown };
const shown = (): Shown => JSON.parse(screen.getByTestId("state").textContent ?? "{}") as Shown;
const callsTo = (path: string) => server.calls.filter((call) => call.path === path);

async function renderAndSettle(Probe: () => ReactElement) {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
  await waitFor(() => expect(auth?.isLoading).toBe(false));
  await waitFor(() => expect(shown().loading).toBe(false));
}

beforeEach(() => {
  Object.assign(server, { cookie: "B", refreshNetworkError: false, failEvents: false, failTribes: false, counter: 0 });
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

const PORTALS = [
  { name: "/sortir (useEventsAgendaContext)", Probe: AgendaProbe, primary: "events", primaryPath: "/events" },
  { name: "/tribes (useTribesPortalContext)", Probe: TribesProbe, primary: "tribes", primaryPath: "/tribes" },
] as const;

describe.each(PORTALS)("$name", ({ Probe, primary, primaryPath }) => {
  it("initial refresh refused (confirmed visitor): public content is loaded through the explicit public path", async () => {
    server.cookie = null;

    await renderAndSettle(Probe);

    expect(shown().error).toBe(false);
    expect(shown()[primary]).toEqual([`${primary === "events" ? "evt" : "tribe"}-public`]);
    for (const path of ["/events", "/tribes"]) {
      expect(callsTo(path).length).toBeGreaterThan(0);
      expect(callsTo(path).every((call) => call.authorization === null && call.credentials === "omit")).toBe(true);
    }
  });

  it("signed-in session: the authenticated, personalised path is kept (no public call)", async () => {
    await renderAndSettle(Probe);

    expect(shown().error).toBe(false);
    expect(shown()[primary]).toEqual([`${primary === "events" ? "evt" : "tribe"}-B`]);
    expect(callsTo(primaryPath).length).toBeGreaterThan(0);
    expect(callsTo(primaryPath).every((call) => call.authorization?.startsWith("Bearer tok-B-"))).toBe(true);
  });

  it("loading error for a visitor: explicit error, never a false empty state", async () => {
    server.cookie = null;
    if (primary === "events") server.failEvents = true;
    else server.failTribes = true;

    await renderAndSettle(Probe);

    expect(shown().error).toBe(true);
  });

  it("undetermined start (network error on the initial refresh): not treated as a visitor, explicit error", async () => {
    server.refreshNetworkError = true;

    await renderAndSettle(Probe);

    expect(shown().error).toBe(true);
    expect(callsTo(primaryPath).filter((call) => call.credentials === "omit")).toHaveLength(0);
  });

  it("account change while a load is pending: the old session's late response is ignored", async () => {
    server.cookie = "A";
    const gateA = deferred();
    server.gates.set(`${primaryPath}:A`, gateA.promise);
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(callsTo(primaryPath).some((call) => ownerOf(call.authorization?.slice(7) ?? null) === "A")).toBe(true));

    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await waitFor(() => expect(shown()[primary]).toEqual([`${primary === "events" ? "evt" : "tribe"}-B`]));

    await act(async () => {
      gateA.release();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(shown()[primary]).toEqual([`${primary === "events" ? "evt" : "tribe"}-B`]);
  });
});

describe("/sortir — personalised extras stay reserved to a confirmed session", () => {
  it("a visitor never requests saved events nor the private profile", async () => {
    server.cookie = null;

    await renderAndSettle(AgendaProbe);

    expect(callsTo("/events/me/saved")).toHaveLength(0);
    expect(callsTo("/profile/me")).toHaveLength(0);
  });
});
