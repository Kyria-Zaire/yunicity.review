/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — module navigateur partagé par le web et l'admin :
 * masquage synchrone avant bfcache (D-B6), garde anti-boucle (T8), message D-B3, ordre des
 * écouteurs `pageshow` (T15). Doublures minimales : aucun DOM réel nécessaire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryTokenStorage } from "../storage/memory-token-storage";
import { AuthError } from "./auth-errors";
import { createAuthClient } from "./auth-client";
import {
  ACCOUNT_CHANGED_NOTICE,
  ACCOUNT_SWITCH_RELOAD_WINDOW_MS,
  SESSION_MASK_ATTRIBUTE,
  attachPageCacheGuard,
  consumeAccountChangedNotice,
  decideAccountSwitchReload,
} from "./session-guard-browser";

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";

class FakeRoot {
  readonly attributes = new Map<string, string>();
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  get masked(): boolean {
    return this.attributes.has(SESSION_MASK_ATTRIBUTE);
  }
}

class FakeStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

function pageTransition(type: "pagehide" | "pageshow", persisted: boolean): Event {
  return Object.assign(new Event(type), { persisted });
}

const flush = async (rounds = 50) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

describe("attachPageCacheGuard", () => {
  function setup(resume: () => Promise<"verified" | "no-session">) {
    const target = new EventTarget();
    const root = new FakeRoot();
    const client = { suspendForPageCache: vi.fn(), resumeAfterPageCache: vi.fn(resume) };
    const onVerified = vi.fn(async () => undefined);
    const onNoSession = vi.fn();
    const onRestoreFailed = vi.fn();
    const detach = attachPageCacheGuard({ target, root, client, onVerified, onNoSession, onRestoreFailed });
    return { target, root, client, onVerified, onNoSession, onRestoreFailed, detach };
  }

  it("masks the page and suspends the client synchronously when the page enters the cache", () => {
    const { target, root, client } = setup(async () => "verified");

    target.dispatchEvent(pageTransition("pagehide", true));

    expect(root.masked).toBe(true);
    expect(client.suspendForPageCache).toHaveBeenCalledTimes(1);
  });

  it("does nothing on a pagehide that does not enter the cache", () => {
    const { target, root, client } = setup(async () => "verified");

    target.dispatchEvent(pageTransition("pagehide", false));

    expect(root.masked).toBe(false);
    expect(client.suspendForPageCache).not.toHaveBeenCalled();
  });

  it("E2 unmasks after a server-confirmed absence of session, without reading the user", async () => {
    const { target, root, onVerified, onNoSession, onRestoreFailed } = setup(async () => "no-session");
    target.dispatchEvent(pageTransition("pagehide", true));
    target.dispatchEvent(pageTransition("pageshow", true));
    await flush();

    expect(onNoSession).toHaveBeenCalledTimes(1);
    expect(onVerified).not.toHaveBeenCalled();
    expect(onRestoreFailed).not.toHaveBeenCalled();
    expect(root.masked).toBe(false);
  });

  it("unmasks only after the restore verification and the provider refresh succeeded", async () => {
    let releaseResume: () => void = () => undefined;
    const { target, root, onVerified } = setup(
      () => new Promise<"verified">((resolve) => { releaseResume = () => resolve("verified"); }),
    );
    target.dispatchEvent(pageTransition("pagehide", true));
    target.dispatchEvent(pageTransition("pageshow", true));
    await flush();
    expect(root.masked).toBe(true);
    expect(onVerified).not.toHaveBeenCalled();

    releaseResume();
    await flush();
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(root.masked).toBe(false);
  });

  it("keeps the mask when the restore finds another account or cannot verify", async () => {
    const { target, root, onRestoreFailed } = setup(async () => {
      throw new AuthError("ACCOUNT_CHANGED", "x", 401);
    });
    target.dispatchEvent(pageTransition("pagehide", true));
    target.dispatchEvent(pageTransition("pageshow", true));
    await flush();

    expect(root.masked).toBe(true);
    expect(onRestoreFailed).not.toHaveBeenCalled();
  });

  it("keeps the mask and reports any other restore failure", async () => {
    const { target, root, onRestoreFailed } = setup(async () => {
      throw new AuthError("INVALID_REFRESH_TOKEN", "x", 401);
    });
    target.dispatchEvent(pageTransition("pagehide", true));
    target.dispatchEvent(pageTransition("pageshow", true));
    await flush();

    expect(root.masked).toBe(true);
    expect(onRestoreFailed).toHaveBeenCalledTimes(1);
  });

  it("a stale restore cannot unmask a page suspended again in the meantime", async () => {
    let releaseFirst: () => void = () => undefined;
    const resumes: (() => Promise<"verified">)[] = [
      () => new Promise<"verified">((resolve) => { releaseFirst = () => resolve("verified"); }),
    ];
    const { target, root, onVerified, onRestoreFailed } = setup(
      () => (resumes.shift() ?? (() => new Promise<"verified">(() => undefined)))(),
    );
    target.dispatchEvent(pageTransition("pagehide", true));
    target.dispatchEvent(pageTransition("pageshow", true));
    await flush();
    target.dispatchEvent(pageTransition("pagehide", true));

    releaseFirst();
    await flush();

    expect(root.masked).toBe(true);
    expect(onVerified).not.toHaveBeenCalled();
    expect(onRestoreFailed).not.toHaveBeenCalled();
  });

  it("removes its listeners when detached", () => {
    const { target, root, detach } = setup(async () => "verified");
    detach();

    target.dispatchEvent(pageTransition("pagehide", true));

    expect(root.masked).toBe(false);
  });
});

describe("T15 pageshow listeners registered before the guard", () => {
  const calls: { path: string; token: string | null }[] = [];
  let cookie: "A" | "B" = "A";
  let counter = 0;

  beforeEach(() => {
    calls.length = 0;
    cookie = "A";
    counter = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
      const auth = new Headers(init.headers).get("Authorization");
      const token = auth ? auth.slice("Bearer ".length) : null;
      calls.push({ path, token });
      const body = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
      if (path === "/auth/login") {
        counter += 1;
        return body({ access_token: `tok-A-${counter}`, token_type: "bearer", expires_in: 900, user: { id: USER_A } });
      }
      if (path === "/auth/refresh") {
        counter += 1;
        return body({ access_token: `tok-${cookie}-${counter}`, token_type: "bearer", expires_in: 900 });
      }
      if (path === "/auth/me") return body({ id: token?.startsWith("tok-B-") ? USER_B : USER_A });
      return body({});
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function restoreWith(cookieOnRestore: "A" | "B") {
    const client = createAuthClient({
      apiBaseUrl: "https://api.test",
      platform: "web",
      storage: new MemoryTokenStorage(),
      accountSwitchProtection: true,
    });
    await client.login({ email: "a@example.test", password: "fictif" });
    const target = new EventTarget();
    const root = new FakeRoot();
    // Écouteur d'un hook enfant : enregistré AVANT celui du fournisseur (ordre des effets React).
    const childRequest: Promise<unknown>[] = [];
    target.addEventListener("pageshow", () => {
      childRequest.push(client.fetch("https://api.test/api/v1/notifications/unread").catch((error: unknown) => error));
    });
    attachPageCacheGuard({ target, root, client, onVerified: async () => undefined, onNoSession: vi.fn(), onRestoreFailed: vi.fn() });

    target.dispatchEvent(pageTransition("pagehide", true));
    cookie = cookieOnRestore;
    target.dispatchEvent(pageTransition("pageshow", true));
    await Promise.all(childRequest);
    await flush();
    return { root, childResult: await childRequest[0] };
  }

  it("the child request waits for the verification and leaves with the verified token", async () => {
    const { root } = await restoreWith("A");

    expect(calls.filter((call) => call.path === "/notifications/unread")).toEqual([
      { path: "/notifications/unread", token: "tok-A-2" },
    ]);
    expect(root.masked).toBe(false);
  });

  it("the child request is never sent when the restore finds another account", async () => {
    const { root, childResult } = await restoreWith("B");

    expect(calls.filter((call) => call.path === "/notifications/unread")).toEqual([]);
    expect(childResult).toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(root.masked).toBe(true);
  });
});

describe("decideAccountSwitchReload (T8)", () => {
  const transition = { previousUserId: USER_A, nextUserId: USER_B };

  it("allows a first reload and leaves the D-B3 notice for the reloaded page", () => {
    const storage = new FakeStorage();

    expect(decideAccountSwitchReload(() => storage, transition, 1_000)).toBe("reload");
    expect(consumeAccountChangedNotice(() => storage)).toBe(true);
    expect(consumeAccountChangedNotice(() => storage)).toBe(false);
    expect(ACCOUNT_CHANGED_NOTICE).toBe("Le compte connecté a changé. La page a été actualisée.");
  });

  it("refuses a second reload for the same transition within 30 s", () => {
    const storage = new FakeStorage();
    decideAccountSwitchReload(() => storage, transition, 1_000);

    expect(decideAccountSwitchReload(() => storage, transition, 1_000 + ACCOUNT_SWITCH_RELOAD_WINDOW_MS - 1)).toBe(
      "blocked",
    );
    expect(decideAccountSwitchReload(() => storage, transition, 1_000 + ACCOUNT_SWITCH_RELOAD_WINDOW_MS)).toBe(
      "reload",
    );
  });

  it("allows a reload for a different transition", () => {
    const storage = new FakeStorage();
    decideAccountSwitchReload(() => storage, transition, 1_000);

    expect(
      decideAccountSwitchReload(() => storage, { previousUserId: USER_B, nextUserId: USER_A }, 2_000),
    ).toBe("reload");
  });

  it("refuses any automatic reload when sessionStorage is unavailable", () => {
    const throwing = {
      getItem: () => {
        throw new Error("bloqué");
      },
      setItem: () => {
        throw new Error("bloqué");
      },
      removeItem: () => undefined,
    };

    expect(decideAccountSwitchReload(() => throwing, transition, 1_000)).toBe("blocked");
    expect(
      decideAccountSwitchReload(() => {
        throw new Error("accès refusé");
      }, transition, 1_000),
    ).toBe("blocked");
    expect(consumeAccountChangedNotice(() => throwing)).toBe(false);
  });

  it("does not store any token, email or display name", () => {
    const storage = new FakeStorage();
    decideAccountSwitchReload(() => storage, transition, 1_000);

    const stored = [...storage.items.values()].join(" ");
    expect(stored).not.toMatch(/tok-|@|Bearer/);
  });
});
