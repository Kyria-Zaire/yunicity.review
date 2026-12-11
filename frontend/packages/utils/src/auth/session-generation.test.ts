/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — génération de session (courses C1–C5, REVUE-BUILD §11).
 *
 * Toute opération authentifiée capture la génération à son départ ; une opération périmée
 * échoue avec `SESSION_SUPERSEDED` sans modifier la session courante. Serveur simulé, comptes
 * et jetons fictifs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TokenStorage } from "../storage/token-storage";
import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { createAuthClient, type AuthClient, type AuthClientConfig } from "./auth-client";

const API = "https://api.test";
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

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const state = {
  cookie: "A" as Owner | null,
  counter: 0,
  expired: new Set<string>(),
  calls: [] as { method: string; path: string; token: string | null }[],
  gates: new Map<string, Promise<void>>(),
  meFails: false,
  logoutFails: false,
};

/** Porte d'attente qui, comme `fetch`, échoue si la requête est annulée. */
function untilGateOrAbort(gate: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return gate;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void gate.then(resolve);
  });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  state.calls.push({ method: (init.method ?? "GET").toUpperCase(), path, token });
  const gate = state.gates.get(path);
  if (gate) await untilGateOrAbort(gate, init.signal);

  if (path === "/auth/refresh") {
    if (!state.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    state.counter += 1;
    return json(200, { access_token: `tok-${state.cookie}-${state.counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/login" || path === "/auth/register") {
    const parsed: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const email: unknown = parsed && typeof parsed === "object" ? Reflect.get(parsed, "email") : null;
    const owner: Owner = email === "b@example.test" ? "B" : "A";
    state.cookie = owner;
    state.counter += 1;
    return json(200, {
      access_token: `tok-${owner}-${state.counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USERS[owner] },
    });
  }
  if (path === "/auth/logout") {
    if (state.logoutFails) return json(500, { detail: "indisponible" });
    state.cookie = null;
    return new Response(null, { status: 204 });
  }
  const owner = ownerOf(token);
  if (!owner || (token !== null && state.expired.has(token))) {
    return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  }
  if (path === "/auth/me") {
    if (state.meFails) return json(500, { detail: "indisponible" });
    return json(200, { id: USERS[owner] });
  }
  return json(200, { owner });
}

beforeEach(() => {
  Object.assign(state, { cookie: "A", counter: 0, meFails: false, logoutFails: false });
  state.expired.clear();
  state.calls.length = 0;
  state.gates.clear();
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeClient(extra: Partial<AuthClientConfig> = {}) {
  const storage = extra.storage ?? new MemoryTokenStorage();
  const onAccountChanged = vi.fn();
  const onSessionUnverified = vi.fn();
  const onSessionCleared = vi.fn();
  const client = createAuthClient({
    apiBaseUrl: API,
    platform: "web",
    storage,
    accountSwitchProtection: true,
    onAccountChanged,
    onSessionUnverified,
    onSessionCleared,
    ...extra,
  });
  return { client, storage, onAccountChanged, onSessionUnverified, onSessionCleared };
}

const callsTo = (path: string) => state.calls.filter((call) => call.path === path);
const flush = async (rounds = 50) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};
const untilCalled = async (path: string, count = 1) => {
  for (let i = 0; i < 1000 && callsTo(path).length < count; i += 1) await Promise.resolve();
  expect(callsTo(path).length).toBeGreaterThanOrEqual(count);
};

/** Onglet en A ; un 401 déclenche un refresh retenu par une porte. */
async function signedInAWithPendingRefresh() {
  const ctx = makeClient();
  await ctx.client.login({ email: "a@example.test", password: "fictif" });
  state.expired.add("tok-A-1");
  const gate = deferred();
  state.gates.set("/auth/refresh", gate.promise);
  const born = ctx.client.fetch(`${API}/api/v1/born-under-a`);
  const bornOutcome = born.then(
    () => "resolved",
    (error: unknown) => error,
  );
  await untilCalled("/auth/refresh");
  return { ...ctx, gate, bornOutcome };
}

describe("C1 — explicit login while an old refresh is pending", () => {
  for (const next of ["A", "B"] as const) {
    it(`login ${next}: the old refresh publishes nothing, locks nothing and its request is superseded`, async () => {
      const { client, storage, gate, bornOutcome, onAccountChanged, onSessionUnverified } =
        await signedInAWithPendingRefresh();
      state.gates.delete("/auth/refresh");
      const login = await client.login({ email: `${next.toLowerCase()}@example.test`, password: "fictif" });

      gate.release();
      await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
      await flush();

      expect(storage.getAccessToken()).toBe(login.access_token);
      expect(onAccountChanged).not.toHaveBeenCalled();
      expect(onSessionUnverified).not.toHaveBeenCalled();
      expect(callsTo("/born-under-a").map((call) => call.token)).toEqual(["tok-A-1"]);
      await expect((await client.fetch(`${API}/api/v1/after`)).json()).resolves.toEqual({ owner: next });
    });
  }

  it("login B: an old verification failure does not lock the new session", async () => {
    const { client, gate, bornOutcome, onSessionUnverified } = await signedInAWithPendingRefresh();
    state.gates.delete("/auth/refresh");
    await client.login({ email: "b@example.test", password: "fictif" });
    state.meFails = true;

    gate.release();
    await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    state.meFails = false;

    expect(onSessionUnverified).not.toHaveBeenCalled();
    await expect((await client.fetch(`${API}/api/v1/after`)).json()).resolves.toEqual({ owner: "B" });
  });
});

describe("C2 — logout while an old refresh is pending", () => {
  it("logout, then the old refresh succeeds: nothing is published, no reference is established", async () => {
    const { client, storage, gate, bornOutcome } = await signedInAWithPendingRefresh();
    await client.logout();
    state.cookie = "A";

    gate.release();
    await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    await flush();

    expect(storage.getAccessToken()).toBeNull();
    expect(client.hasVerifiedSession()).toBe(false);
  });

  it("an old refresh completing while /logout is still pending changes nothing", async () => {
    const { client, storage, gate, bornOutcome } = await signedInAWithPendingRefresh();
    const logoutGate = deferred();
    state.gates.set("/auth/logout", logoutGate.promise);
    const logout = client.logout();
    await untilCalled("/auth/logout");

    gate.release();
    await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    await flush();
    // L'ancien refresh n'a rien publié : le jeton reste celui de la connexion, jusqu'au clearSession.
    expect(storage.getAccessToken()).toBe("tok-A-1");

    const duringLogout = client.fetch(`${API}/api/v1/during-logout`).catch((error: unknown) => error);
    await expect(duringLogout).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    expect(callsTo("/during-logout")).toHaveLength(0);

    logoutGate.release();
    await logout;
    expect(storage.getAccessToken()).toBeNull();
  });
});

describe("C3 — late 401 or failure of the old session never clears the new one", () => {
  it("an old refresh refused after a new login does not clear the new session", async () => {
    const { client, storage, gate, bornOutcome, onSessionCleared } = await signedInAWithPendingRefresh();
    state.gates.delete("/auth/refresh");
    const login = await client.login({ email: "b@example.test", password: "fictif" });
    state.cookie = null;

    gate.release();
    await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });

    expect(onSessionCleared).not.toHaveBeenCalled();
    expect(storage.getAccessToken()).toBe(login.access_token);
  });

  it("a late 401 to a request born under A triggers no refresh and no clearSession under B", async () => {
    const { client, storage, onSessionCleared } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    const slow = deferred();
    state.gates.set("/slow", slow.promise);
    const born = client.fetch(`${API}/api/v1/slow`).catch((error: unknown) => error);
    await untilCalled("/slow");
    const login = await client.login({ email: "b@example.test", password: "fictif" });
    state.expired.add("tok-A-1");
    const refreshesBefore = callsTo("/auth/refresh").length;

    slow.release();
    await expect(born).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });

    expect(callsTo("/auth/refresh").length).toBe(refreshesBefore);
    expect(onSessionCleared).not.toHaveBeenCalled();
    expect(storage.getAccessToken()).toBe(login.access_token);
  });
});

describe("C4 — an old refresh ending during a newer refresh", () => {
  it("does not clear the newer in-flight refresh: requests keep waiting for it", async () => {
    const { client, gate, bornOutcome } = await signedInAWithPendingRefresh();
    state.gates.delete("/auth/refresh");
    await client.login({ email: "a@example.test", password: "fictif" });
    const newGate = deferred();
    state.gates.set("/auth/refresh", newGate.promise);
    // Jeton de la nouvelle connexion (tok-A-2) expiré : un NOUVEAU refresh démarre.
    state.expired.add("tok-A-2");
    const newer = client.fetch(`${API}/api/v1/newer`).catch((error: unknown) => error);
    await untilCalled("/auth/refresh", 2);

    gate.release();
    await expect(bornOutcome).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    const waiting = client.fetch(`${API}/api/v1/waiting`).catch((error: unknown) => error);
    await flush(100);
    expect(callsTo("/waiting")).toHaveLength(0);

    newGate.release();
    await newer;
    await waiting;
    expect(callsTo("/waiting").map((call) => ownerOf(call.token))).toEqual(["A"]);
  });
});

describe("C5 — a request born under A never leaves under B", () => {
  it("a GET and a write retained by a pending refresh under A are never sent after login B", async () => {
    const { client, gate } = await signedInAWithPendingRefresh();
    const get = client.fetch(`${API}/api/v1/retained-get`).catch((error: unknown) => error);
    const write = client
      .fetch(`${API}/api/v1/retained-write`, { method: "POST", body: "{}" })
      .catch((error: unknown) => error);
    await flush();
    state.gates.delete("/auth/refresh");
    await client.login({ email: "b@example.test", password: "fictif" });

    gate.release();
    await expect(get).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    await expect(write).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    expect(callsTo("/retained-get")).toHaveLength(0);
    expect(callsTo("/retained-write")).toHaveLength(0);
  });

  it("a request retained by a bfcache suspension under A is never sent after login B", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    client.suspendForPageCache();
    const retained = client.fetch(`${API}/api/v1/retained-suspended`).catch((error: unknown) => error);
    await flush();

    await client.login({ email: "b@example.test", password: "fictif" });

    await expect(retained).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    expect(callsTo("/retained-suspended")).toHaveLength(0);
  });
});

describe("asynchronous TokenStorage writes", () => {
  class SlowStorage implements TokenStorage {
    private token: string | null = null;
    readonly releases: (() => void)[] = [];
    getAccessToken(): string | null {
      return this.token;
    }
    async setAccessToken(token: string | null): Promise<void> {
      await new Promise<void>((resolve) => this.releases.push(resolve));
      this.token = token;
    }
  }

  it("a stale write never lands after the write of a newer session", async () => {
    const storage = new SlowStorage();
    const { client } = makeClient({ storage });
    const loginA = client.login({ email: "a@example.test", password: "fictif" });
    for (let i = 0; i < 200 && storage.releases.length === 0; i += 1) await Promise.resolve();
    const loginB = client.login({ email: "b@example.test", password: "fictif" });
    for (let i = 0; i < 200 && callsTo("/auth/login").length < 2; i += 1) await Promise.resolve();
    await flush(100);

    // Libère les écritures en attente de la PLUS RÉCENTE à la plus ancienne : sans file
    // ordonnée, l'écriture périmée de A atterrirait après celle de B.
    for (let round = 0; round < 10; round += 1) {
      storage.releases.splice(0).reverse().forEach((release) => release());
      await flush(50);
    }
    await Promise.allSettled([loginA, loginB]);

    expect(ownerOf(storage.getAccessToken())).toBe("B");
  });
});

describe("bfcache — a stale restore never releases nor unmasks a newer suspension", () => {
  it("restore #1 finishing after a second suspension is superseded; requests stay retained", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    client.suspendForPageCache();
    const gate = deferred();
    state.gates.set("/auth/refresh", gate.promise);
    const restore1 = client.resumeAfterPageCache().catch((error: unknown) => error);
    await untilCalled("/auth/refresh");

    client.suspendForPageCache();
    const retained = client.fetch(`${API}/api/v1/after-second-hide`).catch((error: unknown) => error);
    gate.release();
    await expect(restore1).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    await flush(100);
    expect(callsTo("/after-second-hide")).toHaveLength(0);

    state.gates.delete("/auth/refresh");
    await expect(client.resumeAfterPageCache()).resolves.toBe("verified");
    await retained;
    expect(callsTo("/after-second-hide")).toHaveLength(1);
  });
});

describe("logout then sign-in: serialized on the client (option a)", () => {
  const signIns: Record<string, (client: AuthClient) => Promise<unknown>> = {
    login: (client) => client.login({ email: "b@example.test", password: "fictif" }),
    register: (client) => client.register({ email: "b@example.test", password: "fictif", full_name: "Compte B" }),
  };
  const signInCalls = () => state.calls.filter((call) => call.path === "/auth/login" || call.path === "/auth/register");

  for (const [label, signIn] of Object.entries(signIns)) {
    it(`${label} B requested during a pending logout sends nothing before the logout ends, then signs in normally`, async () => {
      const { client, storage, onSessionCleared } = makeClient();
      await client.login({ email: "a@example.test", password: "fictif" });
      const logoutGate = deferred();
      state.gates.set("/auth/logout", logoutGate.promise);
      const logout = client.logout();
      await untilCalled("/auth/logout");
      const before = signInCalls().length;

      const signedIn = signIn(client);
      await flush(200);
      expect(signInCalls()).toHaveLength(before);

      logoutGate.release();
      await logout;
      await signedIn;

      expect(signInCalls()).toHaveLength(before + 1);
      expect(onSessionCleared).toHaveBeenCalledTimes(1);
      expect(storage.getAccessToken()).toMatch(/^tok-B-/);
      // Même client : la réponse de /logout ne peut plus effacer le cookie posé par la connexion B.
      expect(state.cookie).toBe("B");
      await expect((await client.fetch(`${API}/api/v1/after`)).json()).resolves.toEqual({ owner: "B" });
    });
  }

  it("a refused logout ends explicitly: local session cleared, server state not asserted, sign-in proceeds", async () => {
    const { client, storage, onSessionCleared } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    state.logoutFails = true;
    const logoutGate = deferred();
    state.gates.set("/auth/logout", logoutGate.promise);
    const logout = client.logout().catch((error: unknown) => error);
    await untilCalled("/auth/logout");
    const loginB = client.login({ email: "b@example.test", password: "fictif" });

    logoutGate.release();

    await expect(logout).resolves.toMatchObject({
      code: "LOGOUT_UNCONFIRMED",
      message: expect.stringMatching(/n'a pas pu être confirmée/),
    });
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    await loginB;
    expect(storage.getAccessToken()).toMatch(/^tok-B-/);
  });

  it("a logout that never answers ends with the same explicit outcome at its deadline; sign-in is not blocked forever", async () => {
    const { client, storage } = makeClient({ logoutTimeoutMs: 30 });
    await client.login({ email: "a@example.test", password: "fictif" });
    state.gates.set("/auth/logout", new Promise<void>(() => undefined));
    const logout = client.logout().catch((error: unknown) => error);
    await untilCalled("/auth/logout");
    const loginB = client.login({ email: "b@example.test", password: "fictif" });

    await expect(logout).resolves.toMatchObject({ code: "LOGOUT_UNCONFIRMED" });
    await loginB;
    expect(storage.getAccessToken()).toMatch(/^tok-B-/);
  });

  it("option disabled: historical behaviour (no serialization, original logout error)", async () => {
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage() });
    await client.login({ email: "a@example.test", password: "fictif" });
    state.logoutFails = true;
    const logoutGate = deferred();
    state.gates.set("/auth/logout", logoutGate.promise);
    const logout = client.logout().catch((error: unknown) => error);
    await untilCalled("/auth/logout");
    const before = signInCalls().length;

    const loginB = client.login({ email: "b@example.test", password: "fictif" });
    await flush(200);
    expect(signInCalls()).toHaveLength(before + 1);

    logoutGate.release();
    const outcome = await logout;
    expect(outcome).toMatchObject({ status: 500 });
    expect(outcome).not.toMatchObject({ code: "LOGOUT_UNCONFIRMED" });
    await loginB;
  });
});

describe("a login already sent when the logout starts", () => {
  it("answered while /logout is pending: the late /logout response neither clears nor notifies B", async () => {
    const { client, storage, onSessionCleared } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    const loginGate = deferred();
    state.gates.set("/auth/login", loginGate.promise);
    const loginB = client.login({ email: "b@example.test", password: "fictif" });
    await untilCalled("/auth/login", 2);
    const logoutGate = deferred();
    state.gates.set("/auth/logout", logoutGate.promise);
    const logout = client.logout().catch((error: unknown) => error);
    await untilCalled("/auth/logout");
    loginGate.release();
    const login = await loginB;

    logoutGate.release();
    await expect(logout).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    await flush();

    expect(onSessionCleared).not.toHaveBeenCalled();
    expect(storage.getAccessToken()).toBe(login.access_token);
    expect(client.hasVerifiedSession()).toBe(true);
    await expect((await client.fetch(`${API}/api/v1/after`)).json()).resolves.toEqual({ owner: "B" });
    // Effet DÉJÀ ENGAGÉ côté serveur et cookie (hors client, documenté séparément) : la réponse
    // tardive de /logout efface le cookie de refresh, celui de B une fois la connexion faite.
    expect(state.cookie).toBeNull();
  });
});

describe("login B with a delayed token publication", () => {
  interface HeldWrite {
    token: string | null;
    release: () => void;
    fail: () => void;
  }

  class HeldStorage implements TokenStorage {
    private token: string | null = null;
    hold = false;
    readonly pending: HeldWrite[] = [];
    getAccessToken(): string | null {
      return this.token;
    }
    async setAccessToken(token: string | null): Promise<void> {
      if (this.hold) {
        await new Promise<void>((resolve, reject) => {
          this.pending.push({ token, release: resolve, fail: () => reject(new Error("stockage indisponible")) });
        });
      }
      this.token = token;
    }
  }

  async function signedInAThenHeld() {
    const storage = new HeldStorage();
    const ctx = makeClient({ storage });
    await ctx.client.login({ email: "a@example.test", password: "fictif" });
    storage.hold = true;
    return { ...ctx, storage };
  }

  const untilHeld = async (storage: HeldStorage, count: number) => {
    for (let i = 0; i < 1000 && storage.pending.length < count; i += 1) await Promise.resolve();
    expect(storage.pending.length).toBeGreaterThanOrEqual(count);
  };
  const sentWithTokenOf = (owner: Owner, sinceIndex: number) =>
    state.calls.slice(sinceIndex).filter((call) => !call.path.startsWith("/auth/") && ownerOf(call.token) === owner);

  it("no authenticated call leaves with A's token while B's token is being published", async () => {
    const { client, storage } = await signedInAThenHeld();
    const since = state.calls.length;
    const loginB = client.login({ email: "b@example.test", password: "fictif" });
    await untilHeld(storage, 1);

    const during = client.fetch(`${API}/api/v1/during-publication`).catch((error: unknown) => error);
    await flush(100);
    expect(callsTo("/during-publication")).toHaveLength(0);

    storage.pending[0]?.release();
    await loginB;
    await during;
    expect(callsTo("/during-publication").map((call) => ownerOf(call.token))).toEqual(["B"]);
    expect(sentWithTokenOf("A", since)).toHaveLength(0);
  });

  it("waits behind an older write still occupying the queue, then sends under B only", async () => {
    const { client, storage } = await signedInAThenHeld();
    state.expired.add("tok-A-1");
    const old = client.fetch(`${API}/api/v1/old`).catch((error: unknown) => error);
    // Écriture du refresh de A (tok-A-2) déjà commencée et retenue : la file est occupée.
    await untilHeld(storage, 1);
    const since = state.calls.length;
    const loginB = client.login({ email: "b@example.test", password: "fictif" });
    await untilCalled("/auth/login", 2);
    await flush(100);

    const during = client.fetch(`${API}/api/v1/during-queue`).catch((error: unknown) => error);
    await flush(100);
    expect(callsTo("/during-queue")).toHaveLength(0);

    storage.pending[0]?.release();
    await untilHeld(storage, 2);
    await flush(100);
    expect(callsTo("/during-queue")).toHaveLength(0);

    storage.pending[1]?.release();
    await loginB;
    await during;
    await expect(old).resolves.toMatchObject({ code: "SESSION_SUPERSEDED" });
    expect(callsTo("/during-queue").map((call) => ownerOf(call.token))).toEqual(["B"]);
    expect(sentWithTokenOf("A", since)).toHaveLength(0);
  });

  it("a failed publication never releases the barrier: nothing leaves with A's token, then or later", async () => {
    const { client, storage } = await signedInAThenHeld();
    const since = state.calls.length;
    const loginB = client.login({ email: "b@example.test", password: "fictif" }).catch((error: unknown) => error);
    await untilHeld(storage, 1);
    const during = client.fetch(`${API}/api/v1/during-failure`).catch((error: unknown) => error);
    await flush(100);
    expect(callsTo("/during-failure")).toHaveLength(0);

    storage.pending[0]?.fail();
    await expect(loginB).resolves.toBeInstanceOf(Error);
    await expect(during).resolves.toMatchObject({ code: "UNAUTHORIZED" });
    const later = await client.fetch(`${API}/api/v1/after-failure`).catch((error: unknown) => error);

    expect(later).toMatchObject({ code: "UNAUTHORIZED" });
    expect(callsTo("/during-failure")).toHaveLength(0);
    expect(callsTo("/after-failure")).toHaveLength(0);
    expect(sentWithTokenOf("A", since)).toHaveLength(0);
  });
});

describe("option disabled: no generation behaviour", () => {
  it("keeps the historical refresh-and-replay, without SESSION_SUPERSEDED", async () => {
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage() });
    await client.login({ email: "a@example.test", password: "fictif" });
    state.cookie = "B";
    state.expired.add("tok-A-1");

    const response = await client.fetch(`${API}/api/v1/profile/me`);

    expect(await response.json()).toEqual({ owner: "B" });
    expect(callsTo("/auth/me")).toHaveLength(0);
  });
});
