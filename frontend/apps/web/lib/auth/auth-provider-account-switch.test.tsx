// @vitest-environment jsdom
/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — comportement du CÂBLAGE du fournisseur web (le client et le
 * module navigateur ont leurs propres tests) : masque, verrou, démasquage autorisé, écran sûr,
 * notification et rechargement uniques, message D-B3. Serveur entièrement simulé, comptes fictifs.
 */
import { decideAccountSwitchReload } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { reloadPage } = vi.hoisted(() => ({ reloadPage: vi.fn() }));
vi.mock("./reload-page", () => ({ reloadPage }));

import { AuthProvider, useAuth } from "./auth-provider";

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

const server = {
  cookie: "A" as Owner | null,
  counter: 0,
  expired: new Set<string>(),
  refreshNetworkError: false,
  meFailsForNewTokens: false,
  logoutFails: false,
  calls: [] as { path: string; token: string | null }[],
  gates: new Map<string, Promise<void>>(),
};

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  server.calls.push({ path, token });
  const gate = server.gates.get(path);
  if (gate) await gate;
  if (path === "/auth/login") {
    const parsed: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const email: unknown = parsed && typeof parsed === "object" ? Reflect.get(parsed, "email") : null;
    const owner: Owner = email === "b@example.test" ? "B" : "A";
    server.cookie = owner;
    server.counter += 1;
    return json(200, {
      access_token: `tok-${owner}-${server.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USERS[owner], email: `${owner.toLowerCase()}@example.test` },
    });
  }
  if (path === "/auth/logout") {
    if (server.logoutFails) return json(500, { detail: "indisponible" });
    // Comme le serveur réel : révoque le refresh envoyé et efface le cookie de refresh.
    server.cookie = null;
    return new Response(null, { status: 204 });
  }
  if (path === "/auth/refresh") {
    if (server.refreshNetworkError) throw new TypeError("Failed to fetch");
    if (!server.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    server.counter += 1;
    return json(200, { access_token: `tok-${server.cookie}-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  const owner = ownerOf(token);
  if (!owner || (token !== null && server.expired.has(token))) {
    return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  }
  if (path === "/auth/me") {
    if (server.meFailsForNewTokens && token !== "tok-A-1") return json(500, { detail: "indisponible" });
    return json(200, { id: USERS[owner], email: `${owner.toLowerCase()}@example.test` });
  }
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
function Probe() {
  auth = useAuth();
  return <p data-testid="user">{auth.user?.id ?? "aucun"}</p>;
}

function pageTransition(type: "pagehide" | "pageshow", persisted: boolean): Event {
  return Object.assign(new Event(type), { persisted });
}

const masked = () => document.documentElement.hasAttribute("data-session-masked");
const meCallsWith = (prefix: string) =>
  server.calls.filter((call) => call.path === "/auth/me" && (call.token ?? "").startsWith(prefix));

async function renderSignedInAsA() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("user").textContent).toBe(USERS.A));
}

beforeEach(() => {
  Object.assign(server, {
    cookie: "A",
    counter: 0,
    refreshNetworkError: false,
    meFailsForNewTokens: false,
    logoutFails: false,
  });
  server.expired.clear();
  server.calls.length = 0;
  server.gates.clear();
  reloadPage.mockReset();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute("data-session-masked");
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.unstubAllGlobals();
});

describe("web AuthProvider — back/forward cache (D-B6)", () => {
  it("masks before the page enters the cache and unmasks only after the same account is confirmed", async () => {
    await renderSignedInAsA();

    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });
    expect(masked()).toBe(true);

    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });
    await waitFor(() => expect(masked()).toBe(false));
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("keeps the mask and reloads exactly once when the restore finds another account", async () => {
    await renderSignedInAsA();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });
    server.cookie = "B";

    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });

    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(masked()).toBe(true);
  });

  it("holds a page request issued during the suspension and never sends it under the other account", async () => {
    await renderSignedInAsA();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });
    const before = meCallsWith("tok-A-").length;
    const pending = auth?.refreshUser().catch((error: unknown) => error);
    await act(async () => {
      await Promise.resolve();
    });
    expect(meCallsWith("tok-A-").length).toBe(before);

    server.cookie = "B";
    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });

    await expect(pending).resolves.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(meCallsWith("tok-A-").length).toBe(before);
    expect(server.calls.filter((call) => call.path === "/auth/me" && call.token?.startsWith("tok-B-"))).toHaveLength(1);
  });

  it("reloads (masked) when a verified session's refresh is refused on restore", async () => {
    await renderSignedInAsA();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });
    server.cookie = null;

    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });

    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(masked()).toBe(true);
  });
});

describe("web AuthProvider — visitor on restore (E2, accepted under condition)", () => {
  async function renderVisitor() {
    server.cookie = null;
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(server.calls.some((call) => call.path === "/auth/refresh")).toBe(true));
    await waitFor(() => expect(screen.getByTestId("user").textContent).toBe("aucun"));
  }

  it("unmasks without reloading when the server explicitly confirms there is no session", async () => {
    await renderVisitor();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });

    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });

    await waitFor(() => expect(masked()).toBe(false));
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("keeps the mask when the restore refresh fails on the network (no confirmation)", async () => {
    await renderVisitor();
    act(() => {
      window.dispatchEvent(pageTransition("pagehide", true));
    });
    server.refreshNetworkError = true;

    act(() => {
      window.dispatchEvent(pageTransition("pageshow", true));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(masked()).toBe(true);
    expect(await screen.findByRole("alertdialog", { name: "Session à vérifier" })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });
});

describe("web AuthProvider — a stale operation never undoes a newer session", () => {
  const shownUser = () => screen.getByTestId("user").textContent;

  it("a boot refresh made stale by an explicit login does not sign the new user out", async () => {
    const bootGate = deferred();
    server.gates.set("/auth/refresh", bootGate.promise);
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    await waitFor(() => expect(server.calls.some((call) => call.path === "/auth/refresh")).toBe(true));
    server.gates.delete("/auth/refresh");
    await act(async () => {
      await auth?.login({ email: "b@example.test", password: "fictif" });
    });
    expect(shownUser()).toBe(USERS.B);

    await act(async () => {
      bootGate.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(shownUser()).toBe(USERS.B);
    expect(auth?.isLoading).toBe(false);
  });

  it("a login requested during a pending logout is sent only after it, and B's session is kept", async () => {
    await renderSignedInAsA();
    const logoutGate = deferred();
    server.gates.set("/auth/logout", logoutGate.promise);
    let logout: Promise<void> | undefined;
    let login: Promise<boolean> | undefined;
    act(() => {
      logout = auth?.logout();
    });
    await waitFor(() => expect(server.calls.some((call) => call.path === "/auth/logout")).toBe(true));
    act(() => {
      login = auth?.login({ email: "b@example.test", password: "fictif" });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(server.calls.filter((call) => call.path === "/auth/login")).toHaveLength(0);

    await act(async () => {
      logoutGate.release();
      await logout;
      await login;
    });

    expect(shownUser()).toBe(USERS.B);
    expect(server.cookie).toBe("B");
    await act(async () => {
      await auth?.refreshUser();
    });
    expect(meCallsWith("tok-B-").length).toBeGreaterThan(0);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("a failed logout ends explicitly: signed out locally, unconfirmed server state shown, no rejection", async () => {
    await renderSignedInAsA();
    server.logoutFails = true;

    await act(async () => {
      await auth?.logout();
    });

    expect(shownUser()).toBe("aucun");
    expect(auth?.error).toMatch(/n'a pas pu être confirmée/);
  });
});

describe("web AuthProvider — lock, safe screen, single notification", () => {
  it("shows the safe screen, keeps the page masked and never reloads when verification fails", async () => {
    await renderSignedInAsA();
    server.expired.add("tok-A-1");
    server.meFailsForNewTokens = true;

    await act(async () => {
      await auth?.refreshUser().catch(() => undefined);
    });

    const dialog = await screen.findByRole("alertdialog", { name: "Session à vérifier" });
    expect(dialog.closest("[data-session-guard-overlay]")?.parentElement).toBe(document.body);
    expect(masked()).toBe(true);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reloads exactly once for three concurrent 401s that reveal another account", async () => {
    await renderSignedInAsA();
    server.expired.add("tok-A-1");
    server.cookie = "B";

    await act(async () => {
      await Promise.allSettled([auth?.refreshUser(), auth?.refreshUser(), auth?.refreshUser()]);
    });

    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(masked()).toBe(true);
  });

  it("does not reload again for the same transition within 30 s: safe screen instead", async () => {
    await renderSignedInAsA();
    decideAccountSwitchReload(() => window.sessionStorage, { previousUserId: USERS.A, nextUserId: USERS.B }, Date.now());
    server.expired.add("tok-A-1");
    server.cookie = "B";

    await act(async () => {
      await auth?.refreshUser().catch(() => undefined);
    });

    expect(reloadPage).not.toHaveBeenCalled();
    expect(await screen.findByRole("alertdialog", { name: "Session à vérifier" })).toBeTruthy();
  });

  it("shows the D-B3 notice once after the reload and lets the user dismiss it", async () => {
    decideAccountSwitchReload(() => window.sessionStorage, { previousUserId: USERS.A, nextUserId: USERS.B }, Date.now());
    server.cookie = "B";
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("Le compte connecté a changé. La page a été actualisée.");
    fireEvent.click(screen.getByRole("button", { name: "Fermer" }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(window.sessionStorage.getItem("yunicity.auth.account-switch.notice")).toBeNull();
  });
});
