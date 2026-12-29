// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — R13 (GO du 11/12, option A) : marque de session du fournisseur web.
 * Écrits AVANT la correction. Serveur entièrement simulé, compte fictif unique (B).
 *
 * - stable pendant `refreshUser` et une restauration bfcache du même compte ;
 * - distincte après déconnexion puis reconnexion au même compte ;
 * - sans collision avec un cache de module qui survit au remontage du fournisseur.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage, router } = vi.hoisted(() => ({
  reloadPage: vi.fn(),
  router: { replace: vi.fn(), push: vi.fn(), refresh: vi.fn(), back: vi.fn() },
}));
vi.mock("./reload-page", () => ({ reloadPage }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/feed",
}));

import { AuthProvider, useAuth } from "./auth-provider";

const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const server = { counter: 0, calls: [] as string[] };

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  server.calls.push(path);
  if (path === "/auth/refresh" || path === "/auth/login") {
    server.counter += 1;
    return json(200, {
      access_token: `tok-B-${server.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USER_B, email: "bruno.fictif@example.test" },
    });
  }
  if (path === "/auth/logout") return new Response(null, { status: 204 });
  if (path === "/auth/me") return json(200, { id: USER_B, email: "bruno.fictif@example.test" });
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
const seenMarkers: unknown[] = [];
function Probe() {
  auth = useAuth();
  seenMarkers.push(auth.sessionMarker);
  return null;
}

function renderProvider() {
  return render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
}

async function signedInAsB() {
  const view = renderProvider();
  await waitFor(() => expect(auth?.user?.id).toBe(USER_B));
  return view;
}

function pageTransition(type: "pagehide" | "pageshow"): Event {
  return Object.assign(new Event(type), { persisted: true });
}

const callsTo = (path: string) => server.calls.filter((call) => call === path);

beforeEach(() => {
  server.counter = 0;
  server.calls.length = 0;
  seenMarkers.length = 0;
  reloadPage.mockReset();
  document.documentElement.removeAttribute("data-session-masked");
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.unstubAllGlobals();
});

describe("web AuthProvider — session marker (R13)", () => {
  it("M1 refreshUser keeps the marker (new user object, same session)", async () => {
    await signedInAsB();
    const marker = auth?.sessionMarker;
    const userBefore = auth?.user;

    await act(async () => {
      await auth?.refreshUser();
    });

    expect.soft(typeof marker).toBe("symbol");
    expect.soft(auth?.user).not.toBe(userBefore);
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionMarker).toBe(marker);
  });

  it("M2 a bfcache restore of the same account keeps the marker", async () => {
    await signedInAsB();
    const marker = auth?.sessionMarker;
    const meBefore = callsTo("/auth/me").length;

    act(() => {
      window.dispatchEvent(pageTransition("pagehide"));
    });
    act(() => {
      window.dispatchEvent(pageTransition("pageshow"));
    });
    await waitFor(() => expect(callsTo("/auth/me").length).toBeGreaterThan(meBefore + 1));
    await waitFor(() => expect(document.documentElement.hasAttribute("data-session-masked")).toBe(false));

    expect.soft(typeof marker).toBe("symbol");
    expect.soft(reloadPage).not.toHaveBeenCalled();
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionMarker).toBe(marker);
  });

  it("M3 logout then sign-in again to the same account: a distinct marker at each step", async () => {
    await signedInAsB();
    const first = auth?.sessionMarker;

    await act(async () => {
      await auth?.logout();
    });
    const loggedOut = auth?.sessionMarker;
    await act(async () => {
      await auth?.login({ email: "bruno.fictif@example.test", password: "fictif" });
    });
    const second = auth?.sessionMarker;

    expect.soft(typeof first).toBe("symbol");
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(loggedOut).not.toBe(first);
    expect.soft(second).not.toBe(first);
    expect.soft(second).not.toBe(loggedOut);
  });

  it("M4 a remounted provider never reuses a marker from a previous mount", async () => {
    const view = await signedInAsB();
    const fromFirstMount = new Set(seenMarkers);
    view.unmount();
    seenMarkers.length = 0;

    await signedInAsB();

    expect.soft(fromFirstMount.size).toBeGreaterThan(0);
    expect.soft([...fromFirstMount].every((marker) => typeof marker === "symbol")).toBe(true);
    expect.soft(seenMarkers.filter((marker) => fromFirstMount.has(marker))).toEqual([]);
  });
});
