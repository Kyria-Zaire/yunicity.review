/**
 * EVENTS-PAST-SERVER-01 (V3) — annulation facultative d'une lecture, client partagé.
 * Une annulation n'est ni une perte de session ni une raison de rejouer. Serveur simulé, jetons fictifs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthClient } from "./auth/auth-client";
import { createEventsApi } from "./events-api";
import { MemoryTokenStorage } from "./storage/memory-token-storage";

const API = "https://api.test";
const EVENT = "/events/evt-1";
type Call = { method: string; path: string; token: string | null; init: RequestInit };

const calls: Call[] = [];
let expired: Set<string>;
let refreshAnswer: () => Promise<Response>;
let eventGate: Promise<void> | null;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const to = (path: string, method = "GET") => calls.filter((call) => call.path === path && call.method === method);

/** Comme un vrai `fetch` : une requête déjà annulée ne part pas, une requête en cours est rompue. */
function abortable<T>(signal: AbortSignal | null | undefined, answer: Promise<T>): Promise<T> {
  if (!signal) return answer;
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    answer.then(resolve, reject);
  });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
  const token = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? null;
  calls.push({ method: init.method ?? "GET", path, token, init });
  if (path === "/auth/login") return json(200, { access_token: "tok-1", token_type: "bearer", expires_in: 900, user: { id: "u-a" } });
  if (path === "/auth/refresh") return refreshAnswer();
  if (path === "/auth/me") return json(200, { id: "u-a" });
  if (eventGate) await abortable(init.signal, eventGate);
  if (token !== null && expired.has(token)) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  return json(200, { id: "evt-1" });
}

const renewed = () => json(200, { access_token: "tok-2", token_type: "bearer", expires_in: 900 });
function gate() {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}
const until = (condition: () => boolean) => vi.waitFor(() => expect(condition()).toBe(true));

beforeEach(() => {
  calls.length = 0;
  expired = new Set();
  refreshAnswer = async () => renewed();
  eventGate = null;
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** `protégé` : web ; `historique` : mobile et clients sans protection de changement de compte. */
describe.each([
  ["protégé", true],
  ["historique", false],
] as const)("client %s", (_label, accountSwitchProtection) => {
  async function connected() {
    const onSessionCleared = vi.fn();
    const storage = new MemoryTokenStorage();
    const client = createAuthClient({ apiBaseUrl: API, platform: "web", storage, accountSwitchProtection, onSessionCleared });
    await client.login({ email: "a@example.test", password: "fictif" });
    calls.length = 0;
    return { client, storage, onSessionCleared, events: createEventsApi(client, API) };
  }

  it("sans signal : requêtes inchangées", async () => {
    const { events } = await connected();
    await events.getEvent("evt-1");
    await events.getEventPublic("evt-1");
    await events.listSavedEvents();
    expect(calls.map(({ init }) => [init.method, init.signal, init.credentials, init.cache])).toEqual([
      ["GET", undefined, "include", undefined],
      ["GET", undefined, "omit", "no-store"],
      ["GET", undefined, "include", undefined],
    ]);
  });

  it.each(["getEvent", "getEventPublic"] as const)("%s : l'annulation rompt la requête, la session reste", async (method) => {
    const { events, storage, onSessionCleared } = await connected();
    eventGate = gate().promise;
    const controller = new AbortController();
    const read = events[method]("evt-1", controller.signal);
    await until(() => to(EVENT).length === 1);
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(await storage.getAccessToken()).toBe("tok-1");
    expect([onSessionCleared.mock.calls.length, to("/auth/refresh", "POST").length]).toEqual([0, 0]);
  });

  it("annulée pendant le renouvellement : renouvellement terminé, session gardée, aucun rejeu", async () => {
    const { events, storage, onSessionCleared } = await connected();
    const refresh = gate();
    refreshAnswer = async () => (await refresh.promise, renewed());
    expired.add("tok-1");
    const controller = new AbortController();
    const aborted = events.getEvent("evt-1", controller.signal);
    const kept = events.getEvent("evt-1");
    const outcome = expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    await until(() => to("/auth/refresh", "POST").length === 1 && to(EVENT).length === 2);
    controller.abort();
    refresh.open();
    await outcome;
    await expect(kept).resolves.toEqual({ id: "evt-1" });
    expect(await storage.getAccessToken()).toBe("tok-2");
    expect(onSessionCleared).not.toHaveBeenCalled();
    expect(to("/auth/refresh", "POST")).toHaveLength(1);
    // Deux premiers envois, puis le seul rejeu de la lecture non annulée.
    expect(to(EVENT).map((call) => call.token)).toEqual(["tok-1", "tok-1", "tok-2"]);
  });

  it("commande annulée pendant le renouvellement : jamais rejouée", async () => {
    const { client, onSessionCleared } = await connected();
    const refresh = gate();
    refreshAnswer = async () => (await refresh.promise, renewed());
    expired.add("tok-1");
    const controller = new AbortController();
    const sent = client.fetch(`${API}/api/v1${EVENT}/interest`, { method: "PUT", body: "{}", signal: controller.signal });
    const outcome = expect(sent).rejects.toMatchObject({ name: "AbortError" });
    await until(() => to("/auth/refresh", "POST").length === 1);
    controller.abort();
    refresh.open();
    await outcome;
    expect(to(`${EVENT}/interest`, "PUT")).toHaveLength(1);
    expect(onSessionCleared).not.toHaveBeenCalled();
  });

  it("renouvellement refusé par le serveur : la session est effacée, même si la lecture est annulée", async () => {
    const { events, storage, onSessionCleared } = await connected();
    const refresh = gate();
    refreshAnswer = async () => (await refresh.promise, json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" }));
    expired.add("tok-1");
    const controller = new AbortController();
    const read = events.getEvent("evt-1", controller.signal);
    const outcome = expect(read).rejects.toMatchObject({ status: 401 });
    await until(() => to("/auth/refresh", "POST").length === 1);
    controller.abort();
    refresh.open();
    await outcome;
    expect(await storage.getAccessToken()).toBeNull();
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
  });

  it("panne réseau au rejeu, sans annulation : comportement inchangé (session effacée)", async () => {
    const { events, onSessionCleared } = await connected();
    expired.add("tok-1");
    refreshAnswer = async () => {
      eventGate = Promise.reject(new TypeError("réseau"));
      eventGate.catch(() => undefined);
      return renewed();
    };
    await expect(events.getEvent("evt-1", new AbortController().signal)).rejects.toMatchObject({ status: 401 });
    expect(onSessionCleared).toHaveBeenCalledTimes(1);
  });
});
