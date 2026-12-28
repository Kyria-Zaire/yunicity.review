/**
 * AUTH-REFRESH-TIMEOUT-01 — contrat du délai du refresh protégé (cadrage §2, décisions D1–D6
 * du 11/12). Écrits AVANT correction, sur `df838d37` : ils n'utilisent que l'API publique
 * existante (aucun module nouveau, aucune option nouvelle) pour reproduire le défaut par le
 * COMPORTEMENT.
 *
 * Serveur entièrement simulé : jetons `tok-A-<n>`, comptes fictifs. Un refresh qui « pend »
 * respecte le signal d'annulation comme un vrai `fetch` (sauf mention contraire).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { createAuthClient, type AuthClientConfig } from "./auth-client";
import { isServerRefreshRefusal } from "./auth-errors";
import { attachPageCacheGuard } from "./session-guard-browser";

const API = "https://api.test";
const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const DEADLINE_MS = 10_000;

type RefreshMode =
  | { kind: "ok" }
  /** Aucune réponse ; un signal annulé rejette, comme un vrai `fetch`. */
  | { kind: "hang" }
  /** En-têtes reçus aussitôt, corps qui ne se termine jamais (annulation → erreur de flux). */
  | { kind: "hang-body" }
  /** Réponse valide après `afterMs` ; `honourAbort: false` simule une réponse qui arrive malgré tout. */
  | { kind: "late"; afterMs: number; honourAbort: boolean }
  /** 2xx au corps brut arbitraire. */
  | { kind: "raw"; body: string };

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

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function createFakeApi() {
  const state = {
    loggedIn: true,
    counter: 0,
    expired: new Set<string>(),
    calls: [] as Call[],
    refreshSignals: [] as (AbortSignal | null)[],
    refresh: { kind: "ok" } as RefreshMode,
    meDelayMs: 0,
  };

  const issue = (): string => {
    state.counter += 1;
    return `tok-A-${state.counter}`;
  };

  const refreshAnswer = () => json(200, { access_token: issue(), token_type: "bearer", expires_in: 900 });

  function refreshResponse(signal: AbortSignal | null): Promise<Response> | Response {
    const mode = state.refresh;
    switch (mode.kind) {
      case "ok":
        return state.loggedIn ? refreshAnswer() : json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
      case "hang":
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        });
      case "hang-body": {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(abortError()), { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }
      case "late":
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(refreshAnswer()), mode.afterMs);
          if (mode.honourAbort) {
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(abortError());
              },
              { once: true },
            );
          }
        });
      case "raw":
        return new Response(mode.body, { status: 200, headers: { "content-type": "application/json" } });
    }
  }

  async function fetchImpl(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const auth = new Headers(init.headers).get("Authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
    const method = (init.method ?? "GET").toUpperCase();
    state.calls.push({ method, path, token });

    if (path === "/auth/refresh") {
      state.refreshSignals.push(init.signal ?? null);
      return refreshResponse(init.signal ?? null);
    }
    if (path === "/auth/login") {
      state.loggedIn = true;
      return json(200, {
        access_token: issue(),
        token_type: "bearer",
        expires_in: 900,
        user: { id: USER_A, email: "a@example.test" },
      });
    }
    const valid = token !== null && /^tok-A-\d+$/.test(token) && !state.expired.has(token);
    if (!valid) {
      return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
    }
    if (path === "/auth/me") {
      const answer = () => json(200, { id: USER_A, email: "a@example.test" });
      if (state.meDelayMs > 0) {
        return new Promise((resolve) => setTimeout(() => resolve(answer()), state.meDelayMs));
      }
      return answer();
    }
    return json(200, { ok: true });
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

/** Onglet connecté (`tok-A-1`), jeton d'accès expiré côté serveur, refresh dans le mode voulu. */
async function signedInWithExpiredToken(refresh: RefreshMode, extra: Partial<AuthClientConfig> = {}) {
  const ctx = makeClient(extra);
  await ctx.client.login({ email: "a@example.test", password: "fictif" });
  api.state.expired.add("tok-A-1");
  api.state.refresh = refresh;
  vi.useFakeTimers();
  return ctx;
}

type Settled<T> = { state: "pending" | "fulfilled" | "rejected"; value?: T; error?: unknown };

/** Observe une promesse sans l'attendre : un test rouge rapporte « pending » au lieu d'expirer. */
function track<T>(promise: Promise<T>): Settled<T> {
  const settled: Settled<T> = { state: "pending" };
  promise.then(
    (value) => {
      settled.state = "fulfilled";
      settled.value = value;
    },
    (error: unknown) => {
      settled.state = "rejected";
      settled.error = error;
    },
  );
  return settled;
}

const callsTo = (path: string) => api.state.calls.filter((call) => call.path === path);
const untilCalled = async (path: string, count = 1) => {
  for (let i = 0; i < 500 && callsTo(path).length < count; i += 1) await Promise.resolve();
  expect(callsTo(path).length).toBeGreaterThanOrEqual(count);
};
const unverified = { code: "SESSION_UNVERIFIED" };

describe("AUTH-REFRESH-TIMEOUT-01 — single 10 s deadline on the protected refresh (C1)", () => {
  it("T1 a refresh that never answers fails at 10 000 ms, not before, with SESSION_UNVERIFIED", async () => {
    const { client, onSessionUnverified } = await signedInWithExpiredToken({ kind: "hang" });
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(call.state).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    expect.soft(call.state).toBe("rejected");
    expect.soft(call.error).toMatchObject(unverified);
    expect.soft(onSessionUnverified).toHaveBeenCalledTimes(1);
  });

  it("T2 headers received but a body that never ends: one deadline from the send releases ALL callers", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang-body" });
    const calls = [1, 2, 3].map(() => track(client.fetch(`${API}/api/v1/feed`)));
    await untilCalled("/feed", 3);
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    for (const call of calls) {
      expect.soft(call.state).toBe("rejected");
      expect.soft(call.error).toMatchObject(unverified);
    }
    expect.soft(callsTo("/auth/refresh")).toHaveLength(1);
    // Seuls les trois envois initiaux (401) : aucun rejeu métier.
    expect.soft(callsTo("/feed")).toHaveLength(3);
  });

  it("T14 the refresh request is actually cancelled at the deadline (local abort only)", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang" });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    const signal = api.state.refreshSignals[0] ?? null;
    expect.soft(signal).not.toBeNull();
    expect.soft(signal?.aborted).toBe(true);
  });

  it("T16 the refresh deadline is independent from verificationTimeoutMs (2 s here): still pending at 2 s, failed at 10 s", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang" }, { verificationTimeoutMs: 2_000 });
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(2_000);
    expect(call.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 2_000);
    expect.soft(call.state).toBe("rejected");
    expect.soft(call.error).toMatchObject(unverified);
  });

  it("T4 [guard] refresh answering at 9 s and /auth/me at 9 s succeed: the two deadlines are distinct (C2)", async () => {
    const { client, onSessionUnverified } = await signedInWithExpiredToken({
      kind: "late",
      afterMs: 9_000,
      honourAbort: true,
    });
    api.state.meDelayMs = 9_000;
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(18_000);
    expect(call.state).toBe("fulfilled");
    expect(onSessionUnverified).not.toHaveBeenCalled();
    expect(callsTo("/feed")).toHaveLength(2);
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — invalid 2xx refresh body (D3)", () => {
  const invalidBodies: Array<[string, string]> = [
    ["access_token missing", JSON.stringify({ token_type: "bearer" })],
    ["access_token empty", JSON.stringify({ access_token: "", token_type: "bearer" })],
    ["access_token blank", JSON.stringify({ access_token: "   ", token_type: "bearer" })],
    ["access_token a number", JSON.stringify({ access_token: 123, token_type: "bearer" })],
    ["access_token null", JSON.stringify({ access_token: null, token_type: "bearer" })],
    ["refresh_token of the wrong type", JSON.stringify({ access_token: "tok-A-99", refresh_token: 42 })],
    ["refresh_token empty", JSON.stringify({ access_token: "tok-A-99", refresh_token: "" })],
    ["refresh_token blank", JSON.stringify({ access_token: "tok-A-99", refresh_token: "   " })],
    ["body not JSON", "<html>proxy</html>"],
  ];

  for (const [label, body] of invalidBodies) {
    it(`T3 ${label}: immediate failure, same protection as an expiry, and NO /auth/me`, async () => {
      const { client, storage, onSessionUnverified, onSessionCleared } = await signedInWithExpiredToken({
        kind: "raw",
        body,
      });
      const meBefore = callsTo("/auth/me").length;
      const call = track(client.fetch(`${API}/api/v1/feed`));
      await untilCalled("/auth/refresh");
      await vi.advanceTimersByTimeAsync(0);

      expect.soft(call.state).toBe("rejected");
      expect.soft(call.error).toMatchObject(unverified);
      expect.soft(callsTo("/auth/me").length - meBefore).toBe(0);
      expect.soft(onSessionUnverified).toHaveBeenCalledTimes(1);
      expect.soft(onSessionUnverified).toHaveBeenCalledWith({ reason: "refresh-invalid-response" });
      expect.soft(onSessionCleared).not.toHaveBeenCalled();
      expect.soft(await storage.getAccessToken()).toBeNull();
    });
  }

  it("T3 [guard] refresh_token null (web: the server sends null) is accepted like an absent one", async () => {
    const { client, storage, onSessionUnverified } = await signedInWithExpiredToken({
      kind: "raw",
      body: JSON.stringify({ access_token: "tok-A-99", token_type: "bearer", expires_in: 900, refresh_token: null }),
    });
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(0);

    expect(call.state).toBe("fulfilled");
    expect(onSessionUnverified).not.toHaveBeenCalled();
    expect(await storage.getAccessToken()).toBe("tok-A-99");
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — structured cause passed to onSessionUnverified (D8)", () => {
  it("T18a an expiry reports reason 'refresh-timeout'", async () => {
    const { client, onSessionUnverified } = await signedInWithExpiredToken({ kind: "hang" });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(onSessionUnverified).toHaveBeenCalledTimes(1);
    expect(onSessionUnverified).toHaveBeenCalledWith({ reason: "refresh-timeout" });
  });

  it("T18b a failed identity verification reports reason 'verification-failed'", async () => {
    const { client, onSessionUnverified } = await signedInWithExpiredToken({ kind: "ok" });
    api.state.meDelayMs = 60_000;
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/me");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(onSessionUnverified).toHaveBeenCalledTimes(1);
    expect(onSessionUnverified).toHaveBeenCalledWith({ reason: "verification-failed" });
  });

  it("T18c the cause carries only the reason: no token, body or identifier", async () => {
    const { client, onSessionUnverified } = await signedInWithExpiredToken({
      kind: "raw",
      body: JSON.stringify({ access_token: 123, user_id: "aaaaaaaa-0000-4000-8000-00000000000a" }),
    });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(0);

    const cause: unknown = onSessionUnverified.mock.calls[0]?.[0];
    expect(cause).toEqual({ reason: "refresh-invalid-response" });
    expect(JSON.stringify(cause)).not.toMatch(/tok-|aaaaaaaa|123/);
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — expiry outcome: indeterminate, never a visitor (C3, C4, D1)", () => {
  it("T11 an expiry is not a server refusal: no clearSession, no 'refused', access token cleared", async () => {
    const { client, storage, onSessionCleared, onSessionUnverified } = await signedInWithExpiredToken({
      kind: "hang",
    });
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect.soft(call.state).toBe("rejected");
    expect.soft(isServerRefreshRefusal(call.error)).toBe(false);
    expect.soft(onSessionCleared).not.toHaveBeenCalled();
    expect.soft(onSessionUnverified).toHaveBeenCalledTimes(1);
    expect.soft(await storage.getAccessToken()).toBeNull();
  });

  it("T6 requests issued WHILE the refresh hangs are released with the explicit error and never sent", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang" });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    const held = [track(client.fetch(`${API}/api/v1/notifications`)), track(client.fetch(`${API}/api/v1/tribes`))];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsTo("/notifications")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1_000);
    for (const call of held) {
      expect.soft(call.state).toBe("rejected");
      expect.soft(call.error).toMatchObject(unverified);
    }
    expect.soft(callsTo("/notifications")).toHaveLength(0);
    expect.soft(callsTo("/tribes")).toHaveLength(0);
  });

  it("T10 after the lock, polling for 60 s triggers NO new refresh and every poll fails without the network", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang" });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    const polls: Settled<Response>[] = [];
    for (let tick = 0; tick < 5; tick += 1) {
      polls.push(track(client.fetch(`${API}/api/v1/tribes/t1/posts`)));
      await vi.advanceTimersByTimeAsync(12_000);
    }

    expect.soft(callsTo("/auth/refresh")).toHaveLength(1);
    expect.soft(callsTo("/tribes/t1/posts")).toHaveLength(0);
    for (const poll of polls) {
      expect.soft(poll.state).toBe("rejected");
      expect.soft(poll.error).toMatchObject(unverified);
    }
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — late answers and newer sessions (C5, C6)", () => {
  it("T7 a valid answer arriving at 12 s, after the expiry, publishes nothing and calls nothing", async () => {
    const { client, storage, onSessionUnverified, onAccountChanged } = await signedInWithExpiredToken({
      kind: "late",
      afterMs: 12_000,
      honourAbort: false,
    });
    const meBefore = callsTo("/auth/me").length;
    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect.soft(call.state).toBe("rejected");

    await vi.advanceTimersByTimeAsync(3_000);
    expect.soft(await storage.getAccessToken()).toBeNull();
    expect.soft(callsTo("/auth/me").length - meBefore).toBe(0);
    expect.soft(callsTo("/feed")).toHaveLength(1);
    expect.soft(onSessionUnverified).toHaveBeenCalledTimes(1);
    expect.soft(onAccountChanged).not.toHaveBeenCalled();
  });

  it("T8 a login at 11 s then the late refresh answer at 12 s: the new session's token and state are untouched", async () => {
    const { client, storage, onSessionUnverified } = await signedInWithExpiredToken({
      kind: "late",
      afterMs: 12_000,
      honourAbort: false,
    });
    track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(11_000);

    await client.login({ email: "a@example.test", password: "fictif" });
    const loginToken = await storage.getAccessToken();
    await vi.advanceTimersByTimeAsync(2_000);

    expect.soft(await storage.getAccessToken()).toBe(loginToken);
    const after = track(client.fetch(`${API}/api/v1/notifications`));
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(after.state).toBe("fulfilled");
    expect.soft(callsTo("/notifications").map((c) => c.token)).toEqual([loginToken]);
    // Seule l'expiration (avant la connexion) a pu notifier ; rien après.
    expect.soft(onSessionUnverified.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("T9 a login at 5 s during a hanging refresh: at 10 s no lock, no notification, the old caller ends as superseded", async () => {
    const { client, storage, onSessionUnverified } = await signedInWithExpiredToken({ kind: "hang" });
    const old = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(5_000);

    await client.login({ email: "a@example.test", password: "fictif" });
    const loginToken = await storage.getAccessToken();
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect.soft(onSessionUnverified).not.toHaveBeenCalled();
    expect.soft(await storage.getAccessToken()).toBe(loginToken);
    expect.soft(old.state).toBe("rejected");
    expect.soft(old.error).toMatchObject({ code: "SESSION_SUPERSEDED" });
    const after = track(client.fetch(`${API}/api/v1/notifications`));
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(after.state).toBe("fulfilled");
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — bfcache restore (D4) and video replay", () => {
  function pageEvent(type: "pagehide" | "pageshow"): Event {
    return Object.assign(new Event(type), { persisted: true });
  }

  function guardedPage(client: ReturnType<typeof makeClient>["client"]) {
    let masked = false;
    const target = new EventTarget();
    const onVerified = vi.fn(async () => undefined);
    const onNoSession = vi.fn();
    const onRestoreFailed = vi.fn();
    attachPageCacheGuard({
      target,
      root: {
        setAttribute: (_name: string, _value: string) => {
          masked = true;
        },
        removeAttribute: (_name: string) => {
          masked = false;
        },
      },
      client,
      onVerified,
      onNoSession,
      onRestoreFailed,
    });
    return { target, isMasked: () => masked, onVerified, onNoSession, onRestoreFailed };
  }

  it("T12 a restore whose refresh hangs: safe screen at 10 s, mask kept, no reload path, held requests unsent", async () => {
    const ctx = makeClient();
    await ctx.client.login({ email: "a@example.test", password: "fictif" });
    const page = guardedPage(ctx.client);
    page.target.dispatchEvent(pageEvent("pagehide"));
    const held = track(ctx.client.fetch(`${API}/api/v1/notifications`));
    api.state.refresh = { kind: "hang" };
    vi.useFakeTimers();

    page.target.dispatchEvent(pageEvent("pageshow"));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect.soft(ctx.onSessionUnverified).toHaveBeenCalledTimes(1);
    expect.soft(page.onRestoreFailed).not.toHaveBeenCalled();
    expect.soft(page.onVerified).not.toHaveBeenCalled();
    expect.soft(page.isMasked()).toBe(true);
    expect.soft(held.state).toBe("rejected");
    expect.soft(held.error).toMatchObject(unverified);
    expect.soft(callsTo("/notifications")).toHaveLength(0);
  });

  it("T13 a refresh started before pagehide: the restore joins it, the deadline counts from the original send, no second refresh", async () => {
    const ctx = await signedInWithExpiredToken({ kind: "hang" });
    const page = guardedPage(ctx.client);
    const first = track(ctx.client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(3_000);
    page.target.dispatchEvent(pageEvent("pagehide"));
    await vi.advanceTimersByTimeAsync(1_000);
    page.target.dispatchEvent(pageEvent("pageshow"));
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 4_000);

    expect.soft(first.state).toBe("rejected");
    expect.soft(ctx.onSessionUnverified).toHaveBeenCalledTimes(1);
    expect.soft(page.onRestoreFailed).not.toHaveBeenCalled();
    expect.soft(page.isMasked()).toBe(true);
    expect.soft(callsTo("/auth/refresh")).toHaveLength(1);
  });

  it("T17 bindSession().replay with a hanging refresh fails at 10 s and never sends the PUT", async () => {
    const { client } = await signedInWithExpiredToken({ kind: "hang" });
    const binding = client.bindSession();
    const puts: (string | null)[] = [];
    const replay = track(
      binding.replay(async (token) => {
        puts.push(token);
        return new Response(null, { status: 200 });
      }),
    );
    await untilCalled("/auth/refresh");

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect.soft(replay.state).toBe("rejected");
    expect.soft(replay.error).toMatchObject(unverified);
    expect.soft(puts).toHaveLength(0);
  });
});

describe("AUTH-REFRESH-TIMEOUT-01 — mobile keeps the historical behaviour (C9)", () => {
  it("T15 [guard] protection disabled: a hanging refresh is still pending after 60 s, no lock, no callback", async () => {
    const storage = new MemoryTokenStorage();
    const onSessionCleared = vi.fn();
    const client = createAuthClient({ apiBaseUrl: API, platform: "mobile", storage, onSessionCleared });
    await client.login({ email: "a@example.test", password: "fictif" });
    api.state.expired.add("tok-A-1");
    api.state.refresh = { kind: "hang" };
    vi.useFakeTimers();

    const call = track(client.fetch(`${API}/api/v1/feed`));
    await untilCalled("/auth/refresh");
    await vi.advanceTimersByTimeAsync(60_000);

    expect(call.state).toBe("pending");
    expect(onSessionCleared).not.toHaveBeenCalled();
    expect(api.state.refreshSignals[0] ?? null).toBeNull();
  });
});
