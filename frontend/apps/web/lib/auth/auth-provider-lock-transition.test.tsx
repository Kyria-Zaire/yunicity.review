// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — décision D10 du 11/12 : le verrou du fournisseur web suit les
 * transitions EXPLICITES du client (déconnexion terminée localement, connexion réussie), jamais
 * un simple `user === null`. Écrits AVANT la correction. Serveur entièrement simulé, comptes fictifs.
 *
 * L'ordre « données retirées → masque levé » est observé au moment exact où l'attribut de masque
 * est retiré : le texte du document ne doit plus contenir l'ancienne identité à cet instant.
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
  usePathname: () => "/passport",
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
  expired: new Set<string>(),
  refreshHangs: false,
  loginFails: false,
  registerMode: "session" as "session" | "pending" | "fails",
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
      user: { id: USER_B, email: "b@example.test" },
    });
  }
  if (path === "/auth/register") {
    if (server.registerMode === "fails") return json(409, { code: "EMAIL_TAKEN", detail: "refusé (fictif)" });
    if (server.registerMode === "pending") {
      return json(201, {
        message: "Vérifiez votre adresse (fictif)",
        user: { id: USER_B, email: "b@example.test" },
        verification_required: true,
      });
    }
    server.counter += 1;
    return json(201, {
      access_token: `tok-B-${server.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USER_B, email: "b@example.test" },
    });
  }
  if (path === "/auth/logout") return new Response(null, { status: 204 });
  const valid = token !== null && /^tok-[AB]-\d+$/.test(token) && !server.expired.has(token);
  if (!valid) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  if (path === "/auth/me") {
    return token.startsWith("tok-B-")
      ? json(200, { id: USER_B, email: "b@example.test" })
      : json(200, { id: USER_A, email: "a@example.test" });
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
const loginRedirects = () =>
  routerReplace.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/login"));
const callsTo = (path: string) => server.calls.filter((call) => call.path === path);
const installDeadlineClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const settle = (promise: Promise<unknown>) => {
  // Issue observée par les assertions sur l'état ; seule l'absence de rejet non géré compte ici.
  void promise.then(
    () => undefined,
    () => undefined,
  );
};

/** Ce que contient le document à l'instant exact où le masque est retiré. */
const unmaskSnapshots: { hasA: boolean; hasB: boolean }[] = [];

async function signedInAsA() {
  renderProtectedPage();
  await waitFor(() => expect(protectedContent()).not.toBeNull());
}

/** Onglet connecté en A, puis verrou `SESSION_UNVERIFIED` en session (refresh sans réponse). */
async function signedInThenLocked() {
  await signedInAsA();
  installDeadlineClock();
  server.expired.add("tok-A-1");
  server.refreshHangs = true;
  if (auth) settle(auth.refreshUser());
  await advance(DEADLINE_MS);
  expect(auth?.sessionBlocked).toBe(true);
  expect(masked()).toBe(true);
  expect(auth?.user?.id).toBe(USER_A);
  server.refreshHangs = false;
  unmaskSnapshots.length = 0;
}

beforeEach(() => {
  Object.assign(server, { counter: 0, refreshHangs: false, loginFails: false, registerMode: "session" });
  server.expired.clear();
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

describe("web provider — the lock follows explicit client transitions (D10)", () => {
  it("L1 lock → explicit logout: old data removed BEFORE the mask is lifted, safe screen gone, normal redirect to /login", async () => {
    await signedInThenLocked();

    await act(async () => {
      await auth?.logout();
    });
    await advance(0);

    expect.soft(auth?.user).toBeNull();
    expect.soft(auth?.sessionStatus).toBe("anonymous");
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(pageText()).not.toContain(USER_A);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: false }]);
    expect.soft(loginRedirects()).toEqual(["/login?next=%2Fpassport"]);
  });

  it("L2 lock → successful login: the new account is established before the unmask, only B afterwards", async () => {
    await signedInThenLocked();

    let ok: boolean | undefined;
    await act(async () => {
      ok = await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await advance(0);

    expect.soft(ok).toBe(true);
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(protectedContent()).not.toBeNull();
    expect.soft(pageText()).not.toContain(USER_A);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: true }]);
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });

  it("L3 lock → failed login: no automatic unlock, mask and safe screen kept, client still locked", async () => {
    await signedInThenLocked();
    server.loginFails = true;

    let ok: boolean | undefined;
    await act(async () => {
      ok = await auth?.login({ email: "b@example.test", password: "faux" });
    });
    await advance(0);

    expect.soft(ok).toBe(false);
    expect.soft(auth?.sessionBlocked).toBe(true);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(protectedContent()).toBeNull();
    expect.soft(unmaskSnapshots).toEqual([]);
    const meBefore = callsTo("/auth/me").length;
    await expect(auth?.refreshUser()).rejects.toMatchObject({ code: "SESSION_UNVERIFIED" });
    expect.soft(callsTo("/auth/me").length).toBe(meBefore);
  });

  it("L4 [guard] an old refresh ending after the logout: no new lock, no mask, normal redirect", async () => {
    await signedInAsA();
    installDeadlineClock();
    server.expired.add("tok-A-1");
    server.refreshHangs = true;
    if (auth) settle(auth.refreshUser());
    await advance(5_000);

    await act(async () => {
      await auth?.logout();
    });
    await advance(DEADLINE_MS + 30_000);

    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(auth?.user).toBeNull();
    expect.soft(loginRedirects()).toEqual(["/login?next=%2Fpassport"]);
  });

  it("L5 an old bfcache restore ending after the logout: no new lock, no reload, unmask only once the old data is gone", async () => {
    await signedInAsA();
    installDeadlineClock();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide"));
    });
    server.refreshHangs = true;
    act(() => {
      window.dispatchEvent(pageTransition("pageshow"));
    });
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

  it("L6 authenticated + sessionBlocked: the protected children are not rendered (the user still in context cannot bypass the lock)", async () => {
    await signedInThenLocked();

    expect.soft(auth?.sessionStatus).toBe("authenticated");
    expect.soft(protectedContent()).toBeNull();
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(routerReplace).not.toHaveBeenCalled();
  });

  const REGISTRATION = { email: "b@example.test", password: "fictif-123456", full_name: "B Fictif" };

  it("L7 lock → registration that adopts a session: the new account is established before the unmask, only B afterwards", async () => {
    await signedInThenLocked();

    let outcome: unknown;
    await act(async () => {
      outcome = await auth?.register(REGISTRATION);
    });
    await advance(0);

    expect.soft(outcome).toEqual({ status: "authenticated" });
    expect.soft(auth?.user?.id).toBe(USER_B);
    expect.soft(auth?.sessionBlocked).toBe(false);
    expect.soft(safeScreen()).toBeNull();
    expect.soft(masked()).toBe(false);
    expect.soft(protectedContent()).not.toBeNull();
    expect.soft(pageText()).not.toContain(USER_A);
    expect.soft(unmaskSnapshots).toEqual([{ hasA: false, hasB: true }]);
  });

  it("L8 [guard] lock → registration pending e-mail confirmation (no session): no unlock", async () => {
    await signedInThenLocked();
    server.registerMode = "pending";

    let outcome: unknown;
    await act(async () => {
      outcome = await auth?.register(REGISTRATION);
    });
    await advance(0);

    expect.soft(outcome).toEqual({ status: "verification_required" });
    expect.soft(auth?.sessionBlocked).toBe(true);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(protectedContent()).toBeNull();
    expect.soft(unmaskSnapshots).toEqual([]);
    await expect(auth?.refreshUser()).rejects.toMatchObject({ code: "SESSION_UNVERIFIED" });
  });

  it("L9 [guard] lock → failed registration: no unlock", async () => {
    await signedInThenLocked();
    server.registerMode = "fails";

    let outcome: unknown;
    await act(async () => {
      outcome = await auth?.register(REGISTRATION);
    });
    await advance(0);

    expect.soft(outcome).toEqual({ status: "failed" });
    expect.soft(auth?.sessionBlocked).toBe(true);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(protectedContent()).toBeNull();
    expect.soft(unmaskSnapshots).toEqual([]);
  });
});
