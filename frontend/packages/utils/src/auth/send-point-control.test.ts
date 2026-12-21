/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — contrôle centralisé au POINT D'ENVOI de `client.fetch`
 * (premier envoi et unique rejeu après 401).
 *
 * Un état apparu APRÈS la lecture du jeton (refresh, verrou, suspension, session remplacée) est
 * simulé par un stockage dont la lecture capture la valeur PUIS exécute un crochet avant de la
 * rendre. Serveur simulé, comptes et jetons fictifs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TokenStorage } from "../storage/token-storage";
import { createAuthClient, type AuthClient } from "./auth-client";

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

const server = {
  cookie: "A" as Owner | null,
  counter: 0,
  expired: new Set<string>(),
  meFails: false,
  /** `/target` répond 401 quel que soit le jeton (sans toucher à la vérification `/auth/me`). */
  targetUnauthorized: false,
  calls: [] as { path: string; token: string | null }[],
};

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  server.calls.push({ path, token });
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
      user: { id: USERS[owner] },
    });
  }
  if (path === "/auth/refresh") {
    if (!server.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    server.counter += 1;
    return json(200, { access_token: `tok-${server.cookie}-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  const owner = ownerOf(token);
  if (!owner || (token !== null && server.expired.has(token))) {
    return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  }
  if (path === "/auth/me") {
    if (server.meFails) return json(500, { detail: "indisponible" });
    return json(200, { id: USERS[owner] });
  }
  if (server.targetUnauthorized) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  return json(200, { owner });
}

/** Lecture du jeton : capture la valeur, PUIS exécute le crochet armé (une seule fois), puis la rend. */
class HookStorage implements TokenStorage {
  private token: string | null = null;
  private hook: { when: (token: string | null) => boolean; run: () => Promise<void> | void } | null = null;
  fired = false;

  arm(when: (token: string | null) => boolean, run: () => Promise<void> | void): void {
    this.hook = { when, run };
  }

  peek(): string | null {
    return this.token;
  }

  async getAccessToken(): Promise<string | null> {
    const token = this.token;
    const hook = this.hook;
    if (hook && hook.when(token)) {
      this.hook = null;
      this.fired = true;
      await hook.run();
    }
    return token;
  }

  async setAccessToken(token: string | null): Promise<void> {
    this.token = token;
  }
}

beforeEach(() => {
  Object.assign(server, { cookie: "A", counter: 0, meFails: false, targetUnauthorized: false });
  server.expired.clear();
  server.calls.length = 0;
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const flush = async (rounds = 100) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};
const targetTokens = () => server.calls.filter((call) => call.path === "/target").map((call) => call.token);

async function signedInA(protection = true) {
  const storage = new HookStorage();
  const client = createAuthClient({
    apiBaseUrl: API,
    platform: "web",
    storage,
    accountSwitchProtection: protection,
  });
  await client.login({ email: "a@example.test", password: "fictif" });
  return { client, storage };
}

interface Scenario {
  label: string;
  trigger: (client: AuthClient) => Promise<void> | void;
  /** Suspension : rien ne part tant qu'elle dure ; la restauration vérifiée libère l'envoi. */
  resume?: boolean;
  /** `"fresh"` : envoi avec le jeton relu après l'attente ; sinon échec sans envoi. */
  outcome: "fresh" | { code: string };
}

const SCENARIOS: Scenario[] = [
  {
    label: "refresh started after the token is read: waits, then sends the refreshed token",
    trigger: (client) => {
      void client.refreshAccessToken().catch(() => undefined);
    },
    outcome: "fresh",
  },
  {
    label: "refresh started after the token is read, verification fails: nothing is sent",
    trigger: (client) => {
      server.meFails = true;
      void client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "SESSION_UNVERIFIED" },
  },
  {
    label: "ACCOUNT_CHANGED lock set after the token is read: nothing is sent",
    trigger: async (client) => {
      server.cookie = "B";
      await client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "ACCOUNT_CHANGED" },
  },
  {
    label: "SESSION_UNVERIFIED lock set after the token is read: nothing is sent",
    trigger: async (client) => {
      server.meFails = true;
      await client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "SESSION_UNVERIFIED" },
  },
  {
    label: "bfcache suspension after the token is read: nothing leaves, then the refreshed token is sent",
    trigger: (client) => {
      client.suspendForPageCache();
    },
    resume: true,
    outcome: "fresh",
  },
  {
    label: "session replaced after the token is read: fails without sending",
    trigger: async (client) => {
      await client.login({ email: "b@example.test", password: "fictif" });
    },
    outcome: { code: "SESSION_SUPERSEDED" },
  },
];

/** `sentBefore` : envois attendus avant le point contrôlé (0 au premier envoi, 1 au rejeu). */
async function run(client: AuthClient, storage: HookStorage, scenario: Scenario, sentBefore: number) {
  const outcome = client.fetch(`${API}/api/v1/target`).then(
    (response) => response.json() as Promise<unknown>,
    (error: unknown) => error,
  );
  if (scenario.resume) {
    for (let i = 0; i < 1000 && !storage.fired; i += 1) await Promise.resolve();
    expect(storage.fired).toBe(true);
    await flush();
    expect(targetTokens()).toHaveLength(sentBefore);
    await expect(client.resumeAfterPageCache()).resolves.toBe("verified");
  }
  return outcome;
}

describe("client.fetch — first send: final synchronous check at the send point", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.label, async () => {
      const { client, storage } = await signedInA();
      storage.arm((token) => token === "tok-A-1", () => scenario.trigger(client));

      const result = await run(client, storage, scenario, 0);

      if (scenario.outcome === "fresh") {
        expect(storage.peek()).not.toBe("tok-A-1");
        expect(targetTokens()).toEqual([storage.peek()]);
      } else {
        expect(result).toMatchObject(scenario.outcome);
        expect(targetTokens()).toEqual([]);
      }
    });
  }
});

describe("client.fetch — single replay after 401: same check, token re-read after the wait", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.label, async () => {
      const { client, storage } = await signedInA();
      server.expired.add("tok-A-1");
      // Arme la lecture qui précède le REJEU (premier jeton après tok-A-1).
      storage.arm((token) => token !== null && token !== "tok-A-1", () => scenario.trigger(client));

      const result = await run(client, storage, scenario, 1);

      if (scenario.outcome === "fresh") {
        // Jeton relu APRÈS l'attente : ni tok-A-1 (expiré), ni tok-A-2 (capturé avant l'attente).
        expect(storage.peek()).not.toBe("tok-A-2");
        expect(targetTokens()).toEqual(["tok-A-1", storage.peek()]);
      } else {
        expect(result).toMatchObject(scenario.outcome);
        expect(targetTokens()).toEqual(["tok-A-1"]);
      }
    });
  }

  it("keeps a single HTTP replay: a second 401 clears the session without a third send", async () => {
    const { client, storage } = await signedInA();
    server.targetUnauthorized = true;

    await expect(client.fetch(`${API}/api/v1/target`)).rejects.toMatchObject({ status: 401 });

    expect(targetTokens()).toEqual(["tok-A-1", "tok-A-2"]);
    expect(storage.peek()).toBeNull();
  });
});

describe("client.fetch — option disabled: historical behaviour", () => {
  it("a refresh started after the token is read does not delay the send", async () => {
    const { client, storage } = await signedInA(false);
    storage.arm((token) => token === "tok-A-1", () => {
      void client.refreshAccessToken().catch(() => undefined);
    });

    await client.fetch(`${API}/api/v1/target`);

    expect(targetTokens()).toEqual(["tok-A-1"]);
  });
});
