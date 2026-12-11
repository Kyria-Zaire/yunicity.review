// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — câblage du fournisseur admin face à un refresh qui ne répond pas
 * (cadrage §4.2, §4.3, §4.5 ; décisions D1 et D4 du 11/12). Écrits AVANT correction, sur
 * `df838d37`, sans module ni option nouvelle. Serveur entièrement simulé, comptes fictifs.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage, routerReplace } = vi.hoisted(() => ({ reloadPage: vi.fn(), routerReplace: vi.fn() }));
vi.mock("./reload-page", () => ({ reloadPage }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: routerReplace, push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));

import { ProtectedRoute } from "@/components/protected-route";

import { AuthProvider, useAuth } from "./auth-provider";

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const DEADLINE_MS = 10_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const server = {
  counter: 0,
  refreshHangs: false,
  meHangs: false,
  calls: [] as { path: string; token: string | null }[],
};

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  server.calls.push({ path, token });
  if (path === "/auth/refresh") {
    if (server.refreshHangs) {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      });
    }
    server.counter += 1;
    return json(200, { access_token: `tok-A-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  const valid = token !== null && /^tok-A-\d+$/.test(token);
  if (!valid) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  if (path === "/auth/me") {
    if (server.meHangs) {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      });
    }
    return json(200, { id: USER_A, email: "a@example.test", roles: ["admin"] });
  }
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
function Probe() {
  auth = useAuth();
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

beforeEach(() => {
  Object.assign(server, { counter: 0, refreshHangs: false, meHangs: false });
  server.calls.length = 0;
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

describe("admin AuthProvider — refresh without answer (AUTH-REFRESH-TIMEOUT-01)", () => {
  it("P3 boot: at 10 s the safe screen is shown over fully masked content", async () => {
    server.refreshHangs = true;
    useDeadlineClock();
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    await advance(DEADLINE_MS);

    expect.soft(auth?.isLoading).toBe(false);
    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(masked()).toBe(true);
    expect.soft(reloadPage).not.toHaveBeenCalled();
  });

  it("P3b [guard] boot inside a protected page: the expiry never sends the staff member to /login as if signed out", async () => {
    server.refreshHangs = true;
    useDeadlineClock();
    render(
      <AuthProvider>
        <ProtectedRoute>
          <Probe />
        </ProtectedRoute>
      </AuthProvider>,
    );

    await advance(DEADLINE_MS);

    expect(routerReplace).not.toHaveBeenCalledWith("/login");
  });

  it("P3c [characterisation, pre-existing] a boot whose client is LOCKED (here: /auth/me without answer, the same lock D1-A will use) must not send the staff member to /login", async () => {
    server.meHangs = true;
    useDeadlineClock();
    render(
      <AuthProvider>
        <ProtectedRoute>
          <Probe />
        </ProtectedRoute>
      </AuthProvider>,
    );

    await advance(DEADLINE_MS);

    expect.soft(safeScreen()).not.toBeNull();
    expect.soft(routerReplace).not.toHaveBeenCalledWith("/login");
  });

  it("P5 bfcache: a restore whose refresh hangs keeps the mask, shows the safe screen and does NOT reload", async () => {
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("user").textContent).toBe(USER_A));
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
  });
});
