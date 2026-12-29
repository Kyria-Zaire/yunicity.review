/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — contrat client (cadrage §8).
 *
 * Serveur entièrement simulé : jetons `tok-<A|B>-<n>`, cookie de refresh partagé par les
 * onglets (`api.state.cookie`). Aucun compte réel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { createAuthClient, type AuthClientConfig } from "./auth-client";

const API = "https://api.test";
const USERS = {
  A: "aaaaaaaa-0000-4000-8000-00000000000a",
  B: "bbbbbbbb-0000-4000-8000-00000000000b",
} as const;
type Owner = keyof typeof USERS;

interface Call {
  method: string;
  path: string;
  token: string | null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function ownerOf(token: string | null): Owner | null {
  const match = /^tok-([AB])-\d+$/.exec(token ?? "");
  if (match?.[1] === "A") return "A";
  if (match?.[1] === "B") return "B";
  return null;
}

function emailOwner(body: BodyInit | null | undefined): Owner {
  const parsed: unknown = typeof body === "string" ? JSON.parse(body) : null;
  const email: unknown = parsed && typeof parsed === "object" ? Reflect.get(parsed, "email") : null;
  return email === "b@example.test" ? "B" : "A";
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function createFakeApi() {
  const state = {
    cookie: "A" as Owner | null,
    counter: 0,
    expired: new Set<string>(),
    calls: [] as Call[],
    meOverride: null as null | ((token: string) => Promise<Response> | Response),
    refreshGate: null as null | Promise<void>,
    /** Réponse du refresh hors du chemin nominal (E2 : réseau, réponse illisible, 5xx). */
    refreshFailure: null as null | "network" | "invalid-body" | "server-error",
  };

  const issue = (owner: Owner): string => {
    state.counter += 1;
    return `tok-${owner}-${state.counter}`;
  };

  async function fetchImpl(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const auth = new Headers(init.headers).get("Authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
    const method = (init.method ?? "GET").toUpperCase();
    state.calls.push({ method, path, token });

    if (path === "/auth/refresh") {
      if (state.refreshGate) await state.refreshGate;
      if (state.refreshFailure === "network") throw new TypeError("Failed to fetch");
      if (state.refreshFailure === "invalid-body") return new Response("<html>proxy</html>", { status: 200 });
      if (state.refreshFailure === "server-error") return json(503, { detail: "indisponible" });
      if (!state.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
      return json(200, { access_token: issue(state.cookie), token_type: "bearer", expires_in: 900 });
    }
    if (path === "/auth/login") {
      const owner = emailOwner(init.body);
      state.cookie = owner;
      return json(200, {
        access_token: issue(owner),
        token_type: "bearer",
        expires_in: 900,
        user: { id: USERS[owner], email: `${owner.toLowerCase()}@example.test` },
      });
    }
    if (path === "/auth/logout") {
      state.cookie = null;
      return new Response(null, { status: 204 });
    }
    if (path === "/auth/forgot-password") return json(200, { message: "ok" });
    if (path === "/public") return json(200, { owner: ownerOf(token) });

    const owner = ownerOf(token);
    if (!owner || (token !== null && state.expired.has(token))) {
      return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
    }
    if (path === "/auth/me") {
      if (state.meOverride && token) return state.meOverride(token);
      return json(200, { id: USERS[owner], email: `${owner.toLowerCase()}@example.test` });
    }
    return json(200, { owner });
  }

  return { state, fetchImpl };
}

let api: ReturnType<typeof createFakeApi>;

beforeEach(() => {
  api = createFakeApi();
  vi.stubGlobal("fetch", api.fetchImpl);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeClient(extra: Partial<AuthClientConfig> = {}) {
  const storage = new MemoryTokenStorage();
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

/** Onglet connecté en A, puis l'autre onglet passe le cookie partagé à B. */
async function tabOfASwitchedToB(extra: Partial<AuthClientConfig> = {}) {
  const ctx = makeClient(extra);
  await ctx.client.login({ email: "a@example.test", password: "fictif" });
  api.state.cookie = "B";
  api.state.expired.add("tok-A-1");
  return ctx;
}

const callsTo = (path: string) => api.state.calls.filter((call) => call.path === path);
const sentWithOwner = (owner: Owner) => api.state.calls.filter((call) => ownerOf(call.token) === owner);
const flush = async (rounds = 50) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};
/** Attend qu'un appel au chemin donné ait réellement été émis (sans minuterie). */
const untilCalled = async (path: string) => {
  for (let i = 0; i < 500 && callsTo(path).length === 0; i += 1) await Promise.resolve();
  expect(callsTo(path).length).toBeGreaterThan(0);
};

describe("default: protection disabled", () => {
  it("keeps the existing refresh-and-replay behaviour when the option is absent", async () => {
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage() });
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.cookie = "B";
    api.state.expired.add("tok-A-1");

    const response = await client.fetch(`${API}/api/v1/profile/me`);

    expect(await response.json()).toEqual({ owner: "B" });
    expect(callsTo("/auth/me")).toHaveLength(0);
  });
});

describe("account switch protection — refresh then verification", () => {
  it("T1 replays once with the verified token when /auth/me confirms the same account", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");

    const response = await client.fetch(`${API}/api/v1/profile/me`);

    expect(await response.json()).toEqual({ owner: "A" });
    expect(callsTo("/auth/refresh")).toHaveLength(1);
    expect(callsTo("/auth/me")).toEqual([{ method: "GET", path: "/auth/me", token: "tok-A-2" }]);
    expect(callsTo("/profile/me").map((call) => call.token)).toEqual(["tok-A-1", "tok-A-2"]);
  });

  it("T2 never replays nor publishes the new token when the refresh belongs to another account", async () => {
    const { client, storage, onAccountChanged, onSessionCleared } = await tabOfASwitchedToB();

    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    expect(sentWithOwner("B").map((call) => call.path)).toEqual(["/auth/me"]);
    expect(storage.getAccessToken()).toBeNull();
    expect(onAccountChanged).toHaveBeenCalledTimes(1);
    expect(onAccountChanged).toHaveBeenCalledWith({ previousUserId: USERS.A, nextUserId: USERS.B });
    expect(onSessionCleared).not.toHaveBeenCalled();
  });

  it("T2b never replays a write (POST, DELETE) under another account", async () => {
    const { client } = await tabOfASwitchedToB();

    await expect(
      client.fetch(`${API}/api/v1/posts`, { method: "POST", body: JSON.stringify({ text: "x" }) }),
    ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await expect(client.fetch(`${API}/api/v1/posts/1`, { method: "DELETE" })).rejects.toMatchObject({
      code: "ACCOUNT_CHANGED",
    });

    const writes = api.state.calls.filter((call) => call.method === "POST" || call.method === "DELETE");
    expect(writes.filter((call) => !call.path.startsWith("/auth/"))).toEqual([
      { method: "POST", path: "/posts", token: "tok-A-1" },
    ]);
  });

  it("T3 three concurrent 401s trigger one refresh, one /auth/me, three failures and one notification", async () => {
    const { client, onAccountChanged } = await tabOfASwitchedToB();

    const results = await Promise.allSettled([
      client.fetch(`${API}/api/v1/a`),
      client.fetch(`${API}/api/v1/b`),
      client.fetch(`${API}/api/v1/c`),
    ]);

    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(callsTo("/auth/refresh")).toHaveLength(1);
    expect(callsTo("/auth/me")).toHaveLength(1);
    expect(onAccountChanged).toHaveBeenCalledTimes(1);
  });

  it("T4 a 401 from /auth/me fails the verification without any second refresh", async () => {
    const { client, onSessionUnverified } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    api.state.meOverride = () => json(401, { code: "TOKEN_EXPIRED", detail: "x" });

    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "SESSION_UNVERIFIED" });

    expect(callsTo("/auth/refresh")).toHaveLength(1);
    expect(callsTo("/auth/me")).toHaveLength(1);
    expect(onSessionUnverified).toHaveBeenCalledTimes(1);
  });
});

describe("account switch protection — single 10 s deadline (D-B7)", () => {
  async function verificationWith(meOverride: (token: string) => Promise<Response> | Response) {
    const ctx = makeClient();
    await ctx.client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    api.state.meOverride = meOverride;
    vi.useFakeTimers();
    return ctx;
  }

  it("T5a headers arriving after 10 s fail the verification", async () => {
    const { client } = await verificationWith(
      () => new Promise((resolve) => setTimeout(() => resolve(json(200, { id: USERS.A })), 15_000)),
    );
    const outcome = expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({
      code: "SESSION_UNVERIFIED",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
  });

  it("T5b headers on time but a body that never ends fail the verification at 10 s", async () => {
    const { client, onSessionUnverified } = await verificationWith(
      () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }),
    );
    const outcome = expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({
      code: "SESSION_UNVERIFIED",
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(onSessionUnverified).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(onSessionUnverified).toHaveBeenCalledTimes(1);
  });

  it("T5c an unreadable body or a body without identifier fails the verification", async () => {
    const { client } = await verificationWith(() => new Response("pas du JSON", { status: 200 }));
    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "SESSION_UNVERIFIED" });

    api = createFakeApi();
    vi.stubGlobal("fetch", api.fetchImpl);
    const second = await verificationWith(() => json(200, { email: "a@example.test" }));
    await expect(second.client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({
      code: "SESSION_UNVERIFIED",
    });
  });

  it("T5d a valid answer arriving after the deadline is ignored and the client stays locked", async () => {
    const { client } = await verificationWith(
      () => new Promise((resolve) => setTimeout(() => resolve(json(200, { id: USERS.A })), 10_001)),
    );
    const outcome = expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({
      code: "SESSION_UNVERIFIED",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await outcome;
    await vi.advanceTimersByTimeAsync(5);

    const before = api.state.calls.length;
    await expect(client.fetch(`${API}/api/v1/feed`)).rejects.toMatchObject({ code: "SESSION_UNVERIFIED" });
    expect(api.state.calls.length).toBe(before);
  });
});

describe("account switch protection — barrier and lock", () => {
  it("T6 a request started during the refresh waits, then leaves with the verified token", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    const gate = deferred();
    api.state.refreshGate = gate.promise;

    const first = client.fetch(`${API}/api/v1/first`);
    await untilCalled("/auth/refresh");
    const second = client.fetch(`${API}/api/v1/second`);
    await flush();
    expect(callsTo("/second")).toHaveLength(0);

    gate.release();
    await Promise.all([first, second]);
    expect(callsTo("/second").map((call) => call.token)).toEqual(["tok-A-2"]);
  });

  it("T6b a request started during the refresh fails without being sent when the account changed", async () => {
    const { client } = await tabOfASwitchedToB();
    const gate = deferred();
    api.state.refreshGate = gate.promise;

    const first = client.fetch(`${API}/api/v1/first`);
    const firstOutcome = expect(first).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await untilCalled("/auth/refresh");
    const second = client.fetch(`${API}/api/v1/second`, { method: "POST", body: "{}" });
    const secondOutcome = expect(second).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    gate.release();
    await firstOutcome;
    await secondOutcome;
    expect(callsTo("/second")).toHaveLength(0);
  });

  it("T7 a locked client sends no authenticated request but lets skipAuth calls through", async () => {
    const { client } = await tabOfASwitchedToB();
    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    const before = api.state.calls.length;

    await expect(client.fetch(`${API}/api/v1/feed`)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await expect(client.getAccessToken()).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await expect(client.refreshAccessToken()).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(api.state.calls.length).toBe(before);

    await expect(client.forgotPassword({ email: "a@example.test" })).resolves.toEqual({ message: "ok" });
  });

  it("T16 a refresh that never answers holds authenticated requests without sending them", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    api.state.refreshGate = new Promise<void>(() => undefined);

    void client.fetch(`${API}/api/v1/first`).catch(() => undefined);
    await untilCalled("/auth/refresh");
    void client.fetch(`${API}/api/v1/second`).catch(() => undefined);
    void client.getAccessToken().catch(() => undefined);
    await flush(50);

    expect(callsTo("/second")).toHaveLength(0);
    expect(callsTo("/auth/me")).toHaveLength(0);
    await expect(client.forgotPassword({ email: "a@example.test" })).resolves.toEqual({ message: "ok" });
  });

  it("a refused refresh keeps the existing behaviour: session cleared, no verification", async () => {
    const { client, onSessionCleared, onAccountChanged } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.cookie = null;
    api.state.expired.add("tok-A-1");

    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    expect(onAccountChanged).not.toHaveBeenCalled();
    expect(callsTo("/auth/me")).toHaveLength(0);
  });

  it("E1 an authenticated request retained during a refused refresh fails without being sent", async () => {
    const { client } = makeClient();
    api.state.cookie = null;
    const gate = deferred();
    api.state.refreshGate = gate.promise;

    const bootstrap = client.refreshAccessToken();
    const bootstrapOutcome = expect(bootstrap).rejects.toMatchObject({ code: "INVALID_REFRESH_TOKEN" });
    await untilCalled("/auth/refresh");
    const retained = client.fetch(`${API}/api/v1/public`);
    const retainedOutcome = expect(retained).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await flush();
    expect(callsTo("/public")).toHaveLength(0);

    gate.release();
    await bootstrapOutcome;
    await retainedOutcome;
    // Aucun basculement automatique d'un appel authentifié vers un appel anonyme.
    expect(callsTo("/public")).toHaveLength(0);
  });

  it("E1 an explicitly public skipAuth call is never retained by a pending refresh", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    api.state.refreshGate = new Promise<void>(() => undefined);
    void client.fetch(`${API}/api/v1/first`).catch(() => undefined);
    await untilCalled("/auth/refresh");

    await expect(client.forgotPassword({ email: "a@example.test" })).resolves.toEqual({ message: "ok" });
  });
});

describe("account switch protection — identity reference (K3, T14)", () => {
  it("T14 the first verification establishes the reference without any notification", async () => {
    const { client, onAccountChanged } = makeClient();

    await expect(client.refreshAccessToken()).resolves.toBe("tok-A-1");
    expect(onAccountChanged).not.toHaveBeenCalled();
    expect(callsTo("/auth/me")).toHaveLength(1);

    api.state.cookie = "B";
    api.state.expired.add("tok-A-1");
    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(onAccountChanged).toHaveBeenCalledWith({ previousUserId: USERS.A, nextUserId: USERS.B });
  });

  it("T14b an explicit login replaces the reference without ACCOUNT_CHANGED", async () => {
    const { client, onAccountChanged } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    await client.login({ email: "b@example.test", password: "fictif" });
    api.state.expired.add("tok-B-2");

    const response = await client.fetch(`${API}/api/v1/profile/me`);

    expect(await response.json()).toEqual({ owner: "B" });
    expect(onAccountChanged).not.toHaveBeenCalled();
  });

  it("T14c an explicit login after a lock unlocks the client for the new account", async () => {
    const { client } = await tabOfASwitchedToB();
    await expect(client.fetch(`${API}/api/v1/profile/me`)).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    await client.login({ email: "b@example.test", password: "fictif" });

    await expect((await client.fetch(`${API}/api/v1/profile/me`)).json()).resolves.toEqual({ owner: "B" });
  });

  it("T14d logout clears the reference: the next session is established without a false alarm", async () => {
    const { client, onAccountChanged } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    await client.logout();
    api.state.cookie = "B";

    await expect(client.refreshAccessToken()).resolves.toMatch(/^tok-B-/);
    expect(onAccountChanged).not.toHaveBeenCalled();
  });
});

describe("account switch protection — back/forward cache (R1 bfcache)", () => {
  it("T15 a request started while the page cache is suspended waits for the restore verification", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });

    client.suspendForPageCache();
    const pending = client.fetch(`${API}/api/v1/notifications`);
    await flush();
    expect(callsTo("/notifications")).toHaveLength(0);

    await client.resumeAfterPageCache();
    await pending;
    expect(callsTo("/notifications").map((call) => call.token)).toEqual(["tok-A-2"]);
  });

  it("a restore that finds another account locks the client and fails retained requests unsent", async () => {
    const { client, onAccountChanged } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    client.suspendForPageCache();
    const pending = client.fetch(`${API}/api/v1/notifications`);
    const pendingOutcome = expect(pending).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    api.state.cookie = "B";

    await expect(client.resumeAfterPageCache()).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await pendingOutcome;
    expect(callsTo("/notifications")).toHaveLength(0);
    expect(onAccountChanged).toHaveBeenCalledTimes(1);
  });

  it("E2 a visitor confirmed without session by the server: 'no-session', retained requests fail unsent (E1)", async () => {
    const { client } = makeClient();
    api.state.cookie = null;
    client.suspendForPageCache();
    const retained = client.fetch(`${API}/api/v1/public`);
    const retainedOutcome = expect(retained).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    await expect(client.resumeAfterPageCache()).resolves.toBe("no-session");
    await retainedOutcome;
    expect(callsTo("/public")).toHaveLength(0);

    // Après la restauration, une NOUVELLE requête du visiteur part normalement, sans jeton.
    await expect((await client.fetch(`${API}/api/v1/public`)).json()).resolves.toEqual({ owner: null });
  });

  it("E2 a visitor whose bootstrap refresh already failed still gets a real server answer on restore", async () => {
    const { client } = makeClient();
    api.state.cookie = null;
    await expect(client.refreshAccessToken()).rejects.toMatchObject({ code: "INVALID_REFRESH_TOKEN" });
    client.suspendForPageCache();

    await expect(client.resumeAfterPageCache()).resolves.toBe("no-session");
    expect(callsTo("/auth/refresh")).toHaveLength(2);
  });

  for (const failure of ["network", "invalid-body", "server-error"] as const) {
    it(`E2 a visitor's restore with ${failure} confirms nothing: rejected, retained requests stay unsent`, async () => {
      const { client } = makeClient();
      api.state.cookie = null;
      client.suspendForPageCache();
      void client.fetch(`${API}/api/v1/public`).catch(() => undefined);
      api.state.refreshFailure = failure;

      await expect(client.resumeAfterPageCache()).rejects.toBeDefined();
      await flush();
      expect(callsTo("/public")).toHaveLength(0);
    });
  }

  it("a restore whose refresh is refused keeps retained requests unsent", async () => {
    const { client } = makeClient();
    await client.login({ email: "a@example.test", password: "fictif" });
    client.suspendForPageCache();
    void client.fetch(`${API}/api/v1/notifications`).catch(() => undefined);
    api.state.cookie = null;

    await expect(client.resumeAfterPageCache()).rejects.toMatchObject({ code: "INVALID_REFRESH_TOKEN" });
    await flush(50);
    expect(callsTo("/notifications")).toHaveLength(0);
  });
});
