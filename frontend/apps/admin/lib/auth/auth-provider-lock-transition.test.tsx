// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — décision D10 du 11/12 : le verrou du fournisseur admin suit les
 * transitions EXPLICITES du client (déconnexion terminée localement, connexion réussie), jamais
 * un simple `user === null`. Écrits AVANT la correction. Serveur entièrement simulé, comptes fictifs.
 * Verrou en session obtenu par une restauration bfcache dont le refresh ne répond pas.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Next renvoie une instance de routeur STABLE (AppRouterContext) : le mock fait de même, sinon
// chaque rendu relancerait les effets dépendant du routeur.
const { reloadPage, routerReplace, router } = vi.hoisted(() => {
  const replace = vi.fn();
  return {
    reloadPage: vi.fn(),
    routerReplace: replace,
    router: { replace, push: vi.fn(), refresh: vi.fn(), back: vi.fn() },
  };
});
vi.mock("./reload-page", () => ({ reloadPage }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

import { ProtectedRoute } from "@/components/protected-route";

import { AuthProvider, useAuth } from "./auth-provider";

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const DEADLINE_MS = 10_000;
const MASK = "data-session-masked";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function hangUntilAborted(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), {
      once: true,
    });
  });
}

const server = {
  counter: 0,
  refreshHangs: false,
  loginFails: false,
  calls: [] as { method: string; path: string; token: string | null }[],
};

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  server.calls.push({ method: (init.method ?? "GET").toUpperCase(), path, token });
  if (path === "/auth/refresh") {
    if (server.refreshHangs) return hangUntilAborted(init.signal);
    server.counter += 1;
    return json(200, { access_token: `tok-A-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/login") {
    if (server.loginFails) return json(401, { code: "INVALID_CREDENTIALS", detail: "refusé (fictif)" });
    server.counter += 1;
    return json(200, {
      access_token: `tok-B-${server.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USER_B, email: "b@example.test", roles: ["admin"] },
    });
  }
  if (path === "/auth/logout") return new Response(null, { status: 204 });
  const valid = token !== null && /^tok-[AB]-\d+$/.test(token);
  if (!valid) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  if (path === "/auth/me") {
    return token.startsWith("tok-B-")
      ? json(200, { id: USER_B, email: "b@example.test", roles: ["admin"] })
      : json(200, { id: USER_A, email: "a@example.test", roles: ["admin"] });
  }
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
function Probe() {
  auth = useAuth();
  return <p data-testid="user">{auth.user?.id ?? "aucun"}</p>;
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

function pageTransition(type: "pagehide" | "pageshow"): Event {
  return Object.assign(new Event(type), { persisted: true });
}

const masked = () => document.documentElement.hasAttribute(MASK);
const safeScreen = () => screen.queryByRole("alertdialog", { name: "Session à vérifier" });
const protectedContent = () => screen.queryByTestId("protected");
const pageText = () => document.body.textContent ?? "";
const callsTo = (path: string) => server.calls.filter((call) => call.path === path);
const installDeadlineClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

/** Ce que contient le document à l'instant exact où le masque est retiré. */
const unmaskSnapshots: { hasA: boolean; hasB: boolean }[] = [];

async function signedInAsA() {
  renderProtectedPage();
  await waitFor(() => expect(protectedContent()).not.toBeNull());
}

/** Restauration bfcache commencée, refresh sans réponse (le masque est posé dès le `pagehide`). */
function restoreWithHangingRefresh() {
  act(() => {
    window.dispatchEvent(pageTransition("pagehide"));
  });
  server.refreshHangs = true;
  act(() => {
    window.dispatchEvent(pageTransition("pageshow"));
  });
}

/** Onglet connecté en A, puis verrou `SESSION_UNVERIFIED` en session. */
async function signedInThenLocked() {
  await signedInAsA();
  installDeadlineClock();
  restoreWithHangingRefresh();
  await advance(DEADLINE_MS);
  expect(auth?.sessionBlocked).toBe(true);
  expect(masked()).toBe(true);
  expect(auth?.user?.id).toBe(USER_A);
  server.refreshHangs = false;
  unmaskSnapshots.length = 0;
}

beforeEach(() => {
  Object.assign(server, { counter: 0, refreshHangs: false, loginFails: false });
  server.calls.length = 0;
  reloadPage.mockReset();
  routerReplace.mockReset();
  window.sessionStorage.clear();
  const root = document.documentElement;
  root.removeAttribute(MASK);
  unmaskSnapshots.length = 0;
  const removeAttribute = root.removeAttribute.bind(root);
  vi.spyOn(root, "removeAttribute").mockImplementation((name: string) => {
    if (name === MASK && root.hasAttribute(MASK)) {
      unmaskSnapshots.push({ hasA: pageText().includes(USER_A), hasB: pageText().includes(USER_B) });
    }
    removeAttribute(name);
  });
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("admin provider — the lock follows explicit client transitions (D10)", () => {
  it("A1 lock → explicit logout: old data removed BEFORE the mask is lifted, safe screen gone, normal redirect to /login", async () => {
    await signedInThenLocked();

    await act(async () => {
      await auth?.logout();
    });
    await advance(0);

    expect.soft(auth?.user).toBeNull();
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(pageText()).not.toContain(USER_A);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: false }]);
    expect.soft(routerReplace).toHaveBeenCalledWith("/login");
  });

  it("A2 lock → successful login: the new account is established before the unmask, only B afterwards", async () => {
    await signedInThenLocked();

    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await advance(0);

    expect.soft(auth?.error).toBeNull();
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(protectedContent()).not.toBeNull();
    expect.soft(pageText()).not.toContain(USER_A);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: true }]);
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });

  it("A3 lock → failed login: no automatic unlock, mask and safe screen kept", async () => {
    await signedInThenLocked();
    server.loginFails = true;

    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "faux" });
    });
    await advance(0);

    expect.soft(auth?.error).not.toBeNull();
    expect.soft(auth?.sessionBlocked).toBe(true);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(protectedContent()).toBeNull();
    expect.soft(unmaskSnapshots).toEqual([]);
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });

  it("A4 [guard] an old boot refresh ending after a login: no new lock, no mask, only B", async () => {
    server.refreshHangs = true;
    installDeadlineClock();
    renderProtectedPage();
    await advance(5_000);

    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await advance(DEADLINE_MS + 30_000);

    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(protectedContent()).not.toBeNull();
  });

  it("A5 an old bfcache restore ending after the logout: no new lock, no reload, unmask only once the old data is gone", async () => {
    await signedInAsA();
    installDeadlineClock();
    restoreWithHangingRefresh();
    await advance(5_000);
    expect(masked()).toBe(true);
    unmaskSnapshots.length = 0;
    const meBefore = callsTo("/auth/me").length;

    await act(async () => {
      await auth?.logout();
    });
    await advance(DEADLINE_MS + 30_000);

    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(reloadPage).not.toHaveBeenCalled();
    expect.soft(auth?.user).toBeNull();
    expect.soft(callsTo("/auth/me").length).toBe(meBefore);
    expect.soft(masked()).toBe(false);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: false }]);
  });

  it("A6 [guard] authenticated + sessionBlocked: the protected children are not rendered", async () => {
    await signedInThenLocked();

    expect.soft(protectedContent()).toBeNull();
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });
});
