/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — cause transmise à `onSessionCleared` par le client protégé :
 * une perte LOCALE (refresh en erreur réseau) n'est jamais présentée comme une absence de session
 * confirmée. Écrit après le correctif (les rouges préalables sont ceux du fournisseur web,
 * `apps/web/lib/visitor-surfaces.test.tsx`). Serveur simulé, jetons fictifs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { createAuthClient } from "./auth-client";

const API = "https://api.test";
const server = { refresh: "ok" as "ok" | "refused" | "network", rejectTokens: false, counter: 0 };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const authorization = new Headers(init.headers).get("Authorization");
  if (path === "/auth/login") {
    server.counter += 1;
    return json(200, { access_token: `tok-A-${server.counter}`, token_type: "bearer", expires_in: 900, user: { id: "u-a" } });
  }
  if (path === "/auth/refresh") {
    if (server.refresh === "network") throw new TypeError("Failed to fetch");
    if (server.refresh === "refused") return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    server.counter += 1;
    return json(200, { access_token: `tok-A-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/logout") return new Response(null, { status: 204 });
  if (path === "/auth/me") return json(200, { id: "u-a" });
  if (!authorization || server.rejectTokens) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  return json(200, {});
}

beforeEach(() => {
  Object.assign(server, { refresh: "ok", rejectTokens: false, counter: 0 });
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signedIn(protection = true) {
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

describe("protected client: clear reason passed to onSessionCleared", () => {
  it("business 401 then refresh fails on the network → unconfirmed (local loss only)", async () => {
    const { client, onSessionCleared } = await signedIn();
    server.rejectTokens = true;
    server.refresh = "network";

    await expect(client.fetch(`${API}/api/v1/target`)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(onSessionCleared).toHaveBeenCalledTimes(1);
    expect(onSessionCleared).toHaveBeenCalledWith("unconfirmed");
  });

  it("business 401 then refresh refused by the server → refused (confirmed absence)", async () => {
    const { client, onSessionCleared } = await signedIn();
    server.rejectTokens = true;
    server.refresh = "refused";

    await expect(client.fetch(`${API}/api/v1/target`)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(onSessionCleared).toHaveBeenCalledWith("refused");
  });

  it("401 on the single replay with a freshly verified token → refused", async () => {
    const { client, onSessionCleared } = await signedIn();
    server.rejectTokens = true;

    await expect(client.fetch(`${API}/api/v1/target`)).rejects.toMatchObject({ status: 401 });

    expect(onSessionCleared).toHaveBeenCalledWith("refused");
  });

  it("explicit logout → explicit", async () => {
    const { client, onSessionCleared } = await signedIn();

    await client.logout();

    expect(onSessionCleared).toHaveBeenCalledWith("explicit");
  });

  it("option disabled: historical callback without any reason", async () => {
    const { client, onSessionCleared } = await signedIn(false);
    server.rejectTokens = true;
    server.refresh = "network";

    await expect(client.fetch(`${API}/api/v1/target`)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(onSessionCleared).toHaveBeenCalledWith();
  });
});
