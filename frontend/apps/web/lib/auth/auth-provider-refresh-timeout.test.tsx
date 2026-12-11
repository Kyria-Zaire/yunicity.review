// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — câblage du fournisseur web face à un refresh qui ne répond pas
 * (cadrage §4.1, §4.3, §4.5 ; décisions D1 et D4 du 11/12). Écrits AVANT correction, sur
 * `df838d37`, sans module ni option nouvelle. Serveur entièrement simulé, comptes fictifs.
 * P6–P10 (décision D9 du 11/12) : `ProtectedRoute` web, écrits avant sa correction.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage, routerReplace } = vi.hoisted(() => ({ reloadPage: vi.fn(), routerReplace: vi.fn() }));
vi.mock("./reload-page", () => ({ reloadPage }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: routerReplace, push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => "/passport",
}));

import { ProtectedRoute } from "@/components/protected-route";

import { AuthProvider, useAuth, type SessionStatus } from "./auth-provider";

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const DEADLINE_MS = 10_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const server = {
  counter: 0,
  expired: new Set<string>(),
  refreshHangs: false,
  /** Statut d'erreur rendu par `/auth/refresh` (401 = refus serveur, 503 = indisponible). */
  refreshStatus: null as number | null,
  calls: [] as { path: string; token: string | null }[],
};

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  server.calls.push({ path, token });
  if (path === "/auth/refresh") {
    if (server.refreshHangs) {
      // Comme un vrai `fetch` : seule l'annulation y met fin.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      });
    }
    if (server.refreshStatus !== null) {
      const code = server.refreshStatus === 401 ? "REFRESH_TOKEN_INVALID" : "SERVICE_UNAVAILABLE";
      return json(server.refreshStatus, { code, detail: "fictif" });
    }
    server.counter += 1;
    return json(200, { access_token: `tok-A-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  const valid = token !== null && /^tok-A-\d+$/.test(token) && !server.expired.has(token);
  if (!valid) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  if (path === "/auth/me") return json(200, { id: USER_A, email: "a@example.test" });
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
const statuses: SessionStatus[] = [];
function Probe() {
  auth = useAuth();
  statuses.push(auth.sessionStatus);
  return <p data-testid="user">{auth.user?.id ?? "aucun"}</p>;
}

function pageTransition(type: "pagehide" | "pageshow"): Event {
  return Object.assign(new Event(type), { persisted: true });
}

const masked = () => document.documentElement.hasAttribute("data-session-masked");
const safeScreen = () => screen.queryByRole("alertdialog", { name: "Session à vérifier" });
const useDeadlineClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

function renderProvider() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
}

async function renderSignedInAsA() {
  renderProvider();
  await waitFor(() => expect(screen.getByTestId("user").textContent).toBe(USER_A));
}

function renderProtectedPage() {
  render(
    <AuthProvider>
      <Probe />
      <ProtectedRoute>
        <p data-testid="protected">contenu protégé</p>
      </ProtectedRoute>
    </AuthProvider>,
  );
}

const protectedContent = () => screen.queryByTestId("protected");
const loginRedirects = () =>
  routerReplace.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/login"));
const refreshCalls = () => server.calls.filter((call) => call.path === "/auth/refresh");

beforeEach(() => {
  Object.assign(server, { counter: 0, refreshHangs: false, refreshStatus: null });
  server.expired.clear();
  server.calls.length = 0;
  statuses.length = 0;
  reloadPage.mockReset();
  routerReplace.mockReset();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute("data-session-masked");
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("web AuthProvider — refresh without answer (AUTH-REFRESH-TIMEOUT-01)", () => {
  it("P1 boot: at 10 s the session is 'unknown' (never 'anonymous'), loading ends and the safe screen is shown", async () => {
    server.refreshHangs = true;
    useDeadlineClock();
    renderProvider();

    await advance(DEADLINE_MS);

    expect.soft(auth?.sessionStatus).toBe("unknown");
    expect.soft(auth?.isLoading).toBe(false);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(statuses).not.toContain("anonymous");
    expect.soft(reloadPage).not.toHaveBeenCalled();
  });

  it("P2 during a session: a business 401 whose refresh hangs ends on the safe screen at 10 s, never as a visitor", async () => {
    await renderSignedInAsA();
    useDeadlineClock();
    server.expired.add("tok-A-1");
    server.refreshHangs = true;
    let outcome: "pending" | "fulfilled" | "rejected" = "pending";
    void auth?.refreshUser().then(
      () => {
        outcome = "fulfilled";
      },
      () => {
        outcome = "rejected";
      },
    );

    await advance(DEADLINE_MS);

    expect.soft(outcome).toBe("rejected");
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(statuses).not.toContain("anonymous");
    expect.soft(reloadPage).not.toHaveBeenCalled();
  });

  it("P4 bfcache: a restore whose refresh hangs keeps the mask, shows the safe screen and does NOT reload", async () => {
    await renderSignedInAsA();
    useDeadlineClock();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide"));
    });
    server.refreshHangs = true;
    act(() => {
      window.dispatchEvent(pageTransition("pageshow"));
    });

    await advance(DEADLINE_MS);

    expect.soft(masked()).toBe(true);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(reloadPage).not.toHaveBeenCalled();
    expect.soft(statuses).not.toContain("anonymous");
    expect.soft(server.calls.filter((call) => call.path === "/auth/refresh")).toHaveLength(2);
  });
});

describe("web ProtectedRoute — undetermined session stays on the protected URL (D9)", () => {
  it("P6 boot: when the refresh expires, no redirect to /login (even 30 s later), safe screen, no content, no replay; « Recharger » reloads the current URL", async () => {
    server.refreshHangs = true;
    useDeadlineClock();
    renderProtectedPage();

    await advance(DEADLINE_MS);
    await advance(30_000);

    expect.soft(auth?.sessionStatus).toBe("unknown");
    expect.soft(loginRedirects()).toEqual([]);
    expect.soft(routerReplace).not.toHaveBeenCalled();
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(protectedContent()).toBeNull();
    expect.soft(refreshCalls()).toHaveLength(1);
    expect.soft(server.calls.filter((call) => call.path !== "/auth/refresh")).toEqual([]);

    const reload = screen.queryByRole("button", { name: "Recharger" });
    expect(reload).not.toBeNull();
    if (reload) {
      fireEvent.click(reload);
    }
    // `reloadPage` = `window.location.reload()` : l'URL courante, restée protégée.
    expect.soft(reloadPage).toHaveBeenCalledTimes(1);
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });

  it("P7 pending: while the refresh is in flight, the route waits (no redirect, no safe screen, no content)", async () => {
    server.refreshHangs = true;
    useDeadlineClock();
    renderProtectedPage();

    await advance(DEADLINE_MS - 1);

    expect.soft(auth?.sessionStatus).toBe("pending");
    expect.soft(routerReplace).not.toHaveBeenCalled();
    expect.soft(safeScreen()).toBeNull();
    expect.soft(protectedContent()).toBeNull();
  });

  it("P8 confirmed visitor: a refresh refused by the server still redirects to /login with the return path", async () => {
    server.refreshStatus = 401;
    renderProtectedPage();

    await waitFor(() => expect(loginRedirects()).toHaveLength(1));

    expect.soft(auth?.sessionStatus).toBe("anonymous");
    expect.soft(loginRedirects()).toEqual(["/login?next=%2Fpassport"]);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(protectedContent()).toBeNull();
  });

  it("P9 undetermined without lock (boot 503): no redirect, the safe screen is shown, no content", async () => {
    server.refreshStatus = 503;
    renderProtectedPage();

    await waitFor(() => expect(auth?.sessionStatus).toBe("unknown"));
    await waitFor(() => expect(safeScreen()).not.toBeNull());

    expect.soft(routerReplace).not.toHaveBeenCalled();
    expect.soft(protectedContent()).toBeNull();
  });

  it("P10 authenticated: the protected page is displayed, without redirect or safe screen", async () => {
    renderProtectedPage();

    await waitFor(() => expect(protectedContent()).not.toBeNull());

    expect.soft(auth?.sessionStatus).toBe("authenticated");
    expect.soft(routerReplace).not.toHaveBeenCalled();
    expect.soft(safeScreen()).toBeNull();
  });
});
