/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — E1 : voie publique EXPLICITE du client (`fetchPublic`).
 * Aucun jeton, aucun refresh ni rejeu après 401, aucune lecture ni écriture du cache HTTP,
 * aucun cookie ; jamais retenue par la barrière ni par le verrou.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { createAuthClient } from "./auth-client";

const API = "https://api.test";
const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";

interface Seen {
  path: string;
  authorization: string | null;
  credentials: RequestCredentials | undefined;
  cache: RequestCache | undefined;
}

const seen: Seen[] = [];
let cookie: "A" | "B" | null = "A";
let counter = 0;
let publicStatus = 200;
let refreshGate: Promise<void> | null = null;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const authorization = new Headers(init.headers).get("Authorization");
  seen.push({ path, authorization, credentials: init.credentials, cache: init.cache });
  if (path === "/auth/login") {
    counter += 1;
    return json(200, { access_token: `tok-A-${counter}`, token_type: "bearer", expires_in: 900, user: { id: USER_A } });
  }
  if (path === "/auth/refresh") {
    if (refreshGate) await refreshGate;
    if (!cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    counter += 1;
    return json(200, { access_token: `tok-${cookie}-${counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/me") return json(200, { id: authorization?.includes("tok-B-") ? USER_B : USER_A });
  if (path.startsWith("/public-route")) {
    return publicStatus === 200 ? json(200, { ok: true }) : json(publicStatus, { code: "UNAUTHORIZED", detail: "x" });
  }
  if (authorization === "Bearer tok-A-1") return json(401, { code: "TOKEN_EXPIRED", detail: "x" });
  return json(200, {});
}

beforeEach(() => {
  seen.length = 0;
  cookie = "A";
  counter = 0;
  publicStatus = 200;
  refreshGate = null;
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signedInClient(protection: boolean) {
  const onSessionCleared = vi.fn();
  const client = createAuthClient({
    apiBaseUrl: API,
    platform: "web",
    storage: new MemoryTokenStorage(),
    accountSwitchProtection: protection,
    onSessionCleared,
  });
  await client.login({ email: "a@example.test", password: "fictif" });
  return { client, onSessionCleared };
}

const publicCalls = () => seen.filter((call) => call.path.startsWith("/public-route"));

describe("AuthClient.fetchPublic (E1)", () => {
  for (const protection of [true, false]) {
    it(`sends no token, no cookie and bypasses the HTTP cache (protection ${protection ? "on" : "off"})`, async () => {
      const { client } = await signedInClient(protection);

      await client.fetchPublic(`${API}/api/v1/public-route`, {
        headers: { Authorization: "Bearer injecte-par-l-appelant" },
      });

      expect(publicCalls()).toEqual([
        { path: "/public-route", authorization: null, credentials: "omit", cache: "no-store" },
      ]);
    });
  }

  it("never refreshes, replays nor clears the session after a 401", async () => {
    const { client, onSessionCleared } = await signedInClient(true);
    publicStatus = 401;

    await expect(client.fetchPublic(`${API}/api/v1/public-route`)).rejects.toMatchObject({ status: 401 });

    expect(publicCalls()).toHaveLength(1);
    expect(seen.filter((call) => call.path === "/auth/refresh")).toHaveLength(0);
    expect(onSessionCleared).not.toHaveBeenCalled();
    await expect(client.getAccessToken()).resolves.toBe("tok-A-1");
  });

  it("is never retained by a pending refresh", async () => {
    const { client } = await signedInClient(true);
    refreshGate = new Promise<void>(() => undefined);
    void client.fetch(`${API}/api/v1/private`).catch(() => undefined);
    for (let i = 0; i < 500 && !seen.some((call) => call.path === "/auth/refresh"); i += 1) await Promise.resolve();

    await expect(client.fetchPublic(`${API}/api/v1/public-route`)).resolves.toBeInstanceOf(Response);
  });

  it("still works once the client is locked after an account change", async () => {
    const { client } = await signedInClient(true);
    cookie = "B";
    await expect(client.refreshAccessToken()).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    await expect(client.fetchPublic(`${API}/api/v1/public-route`)).resolves.toBeInstanceOf(Response);
    expect(publicCalls()[0]?.authorization).toBeNull();
  });
});
