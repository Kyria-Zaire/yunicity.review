/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — T12 : le PUT vidéo de secours (dev / CI) lit le jeton
 * et rafraîchit lui-même ; il doit respecter la même barrière que `client.fetch`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthClient, type AuthClient } from "./auth/auth-client";
import { uploadLocalVideoBinaryDev } from "./local-video-upload";
import { MemoryTokenStorage } from "./storage/memory-token-storage";
import type { TokenStorage } from "./storage/token-storage";

const { uploadBinaryWithProgress } = vi.hoisted(() => ({ uploadBinaryWithProgress: vi.fn() }));

vi.mock("./local-video-upload-progress", () => ({ uploadBinaryWithProgress }));

const API = "https://api.test";
const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let cookie: "A" | "B" = "A";
let counter = 0;
let meFails = false;

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization") ?? "";
  if (path === "/auth/login") {
    const parsed: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
    const isB = parsed !== null && typeof parsed === "object" && Reflect.get(parsed, "email") === "b@example.test";
    counter += 1;
    cookie = isB ? "B" : "A";
    return json(200, {
      access_token: `tok-${cookie}-${counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: isB ? USER_B : USER_A },
    });
  }
  if (path === "/auth/refresh") {
    counter += 1;
    return json(200, { access_token: `tok-${cookie}-${counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/me") {
    if (meFails) return json(500, { detail: "indisponible" });
    return json(200, { id: auth.includes("tok-B-") ? USER_B : USER_A });
  }
  return json(200, {});
}

beforeEach(() => {
  cookie = "A";
  counter = 0;
  meFails = false;
  uploadBinaryWithProgress.mockReset();
  uploadBinaryWithProgress.mockImplementation(async ({ bearerToken }: { bearerToken?: string | null }) =>
    bearerToken === "tok-A-1"
      ? { status: 401, ok: false, body: JSON.stringify({ code: "TOKEN_EXPIRED" }) }
      : { status: 204, ok: true, body: "" },
  );
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function protectedClientOfA() {
  const client = createAuthClient({
    apiBaseUrl: API,
    platform: "web",
    storage: new MemoryTokenStorage(),
    accountSwitchProtection: true,
  });
  await client.login({ email: "a@example.test", password: "fictif" });
  return client;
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

async function protectedClientOfAWithHook() {
  const storage = new HookStorage();
  const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage, accountSwitchProtection: true });
  await client.login({ email: "a@example.test", password: "fictif" });
  return { client, storage };
}

interface Scenario {
  label: string;
  trigger: (client: AuthClient) => Promise<void> | void;
  resume?: boolean;
  outcome: "fresh" | { code: string };
}

/** États apparus APRÈS la lecture du jeton et AVANT l'ouverture du XHR. */
const SCENARIOS: Scenario[] = [
  {
    label: "refresh started after the token is read: waits, then sends the refreshed token",
    trigger: (client) => {
      void client.refreshAccessToken().catch(() => undefined);
    },
    outcome: "fresh",
  },
  {
    label: "refresh started after the token is read, verification fails: no PUT",
    trigger: (client) => {
      meFails = true;
      void client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "SESSION_UNVERIFIED" },
  },
  {
    label: "ACCOUNT_CHANGED lock set after the token is read: no PUT",
    trigger: async (client) => {
      cookie = "B";
      await client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "ACCOUNT_CHANGED" },
  },
  {
    label: "SESSION_UNVERIFIED lock set after the token is read: no PUT",
    trigger: async (client) => {
      meFails = true;
      await client.refreshAccessToken().catch(() => undefined);
    },
    outcome: { code: "SESSION_UNVERIFIED" },
  },
  {
    label: "bfcache suspension after the token is read: no PUT while suspended, then the refreshed token",
    trigger: (client) => {
      client.suspendForPageCache();
    },
    resume: true,
    outcome: "fresh",
  },
  {
    label: "session replaced after the token is read: no PUT",
    trigger: async (client) => {
      await client.login({ email: "b@example.test", password: "fictif" });
    },
    outcome: { code: "SESSION_SUPERSEDED" },
  },
];

const bearerTokensSent = () => uploadBinaryWithProgress.mock.calls.map(([options]) => options.bearerToken);

async function upload(client: AuthClient, storage: HookStorage, scenario: Scenario, sentBefore: number) {
  const outcome = uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3])).then(
    () => "done",
    (error: unknown) => error,
  );
  if (scenario.resume) {
    for (let i = 0; i < 1000 && !storage.fired; i += 1) await Promise.resolve();
    expect(storage.fired).toBe(true);
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
    expect(bearerTokensSent()).toHaveLength(sentBefore);
    await expect(client.resumeAfterPageCache()).resolves.toBe("verified");
  }
  return outcome;
}

describe("uploadLocalVideoBinaryDev — first PUT: final synchronous check at the send point", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.label, async () => {
      const { client, storage } = await protectedClientOfAWithHook();
      storage.arm((token) => token === "tok-A-1", () => scenario.trigger(client));

      const result = await upload(client, storage, scenario, 0);

      if (scenario.outcome === "fresh") {
        expect(storage.peek()).not.toBe("tok-A-1");
        expect(bearerTokensSent()).toEqual([storage.peek()]);
      } else {
        expect(result).toMatchObject(scenario.outcome);
        expect(bearerTokensSent()).toEqual([]);
      }
    });
  }
});

describe("uploadLocalVideoBinaryDev — single replay after 401: same check, token re-read after the wait", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.label, async () => {
      const { client, storage } = await protectedClientOfAWithHook();
      storage.arm((token) => token !== null && token !== "tok-A-1", () => scenario.trigger(client));

      const result = await upload(client, storage, scenario, 1);

      if (scenario.outcome === "fresh") {
        expect(storage.peek()).not.toBe("tok-A-2");
        expect(bearerTokensSent()).toEqual(["tok-A-1", storage.peek()]);
      } else {
        expect(result).toMatchObject(scenario.outcome);
        expect(bearerTokensSent()).toEqual(["tok-A-1"]);
      }
    });
  }
});

describe("uploadLocalVideoBinaryDev — option disabled", () => {
  it("option disabled: a suspension after the token is read does not block the PUTs (historical)", async () => {
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage() });
    await client.login({ email: "a@example.test", password: "fictif" });
    const read = client.getAccessToken.bind(client);
    vi.spyOn(client, "getAccessToken").mockImplementation(async () => {
      const token = await read();
      client.suspendForPageCache();
      return token;
    });

    await uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3]));

    expect(bearerTokensSent()).toEqual(["tok-A-1", "tok-A-2"]);
  });
});

describe("uploadLocalVideoBinaryDev under account switch protection", () => {
  it("T12 never sends a second PUT when the refresh belongs to another account", async () => {
    const client = await protectedClientOfA();
    cookie = "B";

    await expect(
      uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3])),
    ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    expect(uploadBinaryWithProgress.mock.calls.map(([options]) => options.bearerToken)).toEqual(["tok-A-1"]);
  });

  it("T12b sends no PUT at all once the client is locked", async () => {
    const client = await protectedClientOfA();
    cookie = "B";
    await expect(client.refreshAccessToken()).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    await expect(
      uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3])),
    ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });

    expect(uploadBinaryWithProgress).not.toHaveBeenCalled();
  });

  it("option disabled: historical behaviour, the second PUT is still sent", async () => {
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage() });
    await client.login({ email: "a@example.test", password: "fictif" });
    const refresh = client.refreshAccessToken.bind(client);
    vi.spyOn(client, "refreshAccessToken").mockImplementation(async () => {
      const token = await refresh();
      await client.login({ email: "b@example.test", password: "fictif" });
      return token;
    });

    await uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3]));

    expect(uploadBinaryWithProgress.mock.calls.map(([options]) => options.bearerToken)).toEqual([
      "tok-A-1",
      "tok-A-2",
    ]);
  });

  it("replays the PUT once with the verified token when the account is the same", async () => {
    const client = await protectedClientOfA();

    await uploadLocalVideoBinaryDev(client, API, "upload-1", new Uint8Array([1, 2, 3]));

    expect(uploadBinaryWithProgress.mock.calls.map(([options]) => options.bearerToken)).toEqual([
      "tok-A-1",
      "tok-A-2",
    ]);
  });
});
