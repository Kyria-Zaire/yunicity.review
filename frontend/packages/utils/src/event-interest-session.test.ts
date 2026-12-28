/**
 * PRD-EVENT-INTEREST-01, BUILD 2 — envoi des commandes d'intérêt, lié à une session.
 *
 * Vrai client d'authentification (protection active), serveur simulé. Comptes et jetons fictifs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthClient, type AuthClient } from "./auth/auth-client";
import { createEventsApi } from "./events-api";
import type { EventInterestCommand } from "./event-interest-session";
import { MemoryTokenStorage } from "./storage/memory-token-storage";

const API = "https://api.test";
const EVENT = "11111111-0000-4000-8000-000000000001";
const GENERATION = "99999999-0000-4000-8000-000000000001";
const USERS = {
  A: "aaaaaaaa-0000-4000-8000-00000000000a",
  B: "bbbbbbbb-0000-4000-8000-00000000000b",
} as const;
type Owner = keyof typeof USERS;

type Call = { method: string; url: string; token: string | null; cache?: RequestCache };
type Answer = () => Response | Promise<Response>;

const server = {
  cookie: "A" as Owner | null,
  counter: 0,
  expired: new Set<string>(),
  calls: [] as Call[],
  interest: [] as Answer[],
  me: null as Answer | null,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function state(revision: number, interested: boolean, extra: Record<string, unknown> = {}) {
  return { event_id: EVENT, interested, interest_count: interested ? 1 : 0, revision, generation: GENERATION, ...extra };
}

function conflict(revision: number, interested: boolean) {
  return json(409, {
    code: "EVENT_INTEREST_REVISION_CONFLICT",
    detail: "Votre choix a changé entre-temps.",
    errors: [],
    ...state(revision, interested),
  });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/api\/v1/, "");
  const auth = new Headers(init.headers).get("Authorization");
  const token = auth?.replace("Bearer ", "") ?? null;
  server.calls.push({ method: init.method ?? "GET", url: path + url.search, token, cache: init.cache });
  if (path === "/auth/refresh") {
    if (!server.cookie) return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "refusé" });
    server.counter += 1;
    return json(200, { access_token: `tok-${server.cookie}-${server.counter}`, token_type: "bearer", expires_in: 900 });
  }
  if (path === "/auth/login") {
    const owner: Owner = String(init.body).includes("b@example.test") ? "B" : "A";
    server.cookie = owner;
    server.counter += 1;
    return json(200, { access_token: `tok-${owner}-${server.counter}`, token_type: "bearer", expires_in: 900, user: { id: USERS[owner] } });
  }
  if (path === "/auth/logout") {
    server.cookie = null;
    return new Response(null, { status: 204 });
  }
  if (token === null || server.expired.has(token)) return json(401, { code: "TOKEN_EXPIRED", detail: "expiré" });
  if (path === "/auth/me" && server.me) return server.me();
  if (path === "/auth/me") return json(200, { id: USERS[token.includes("-B-") ? "B" : "A"] });
  const answer = server.interest.shift();
  if (!answer) throw new Error(`appel inattendu : ${init.method} ${path}`);
  return answer();
}

const PUT: EventInterestCommand = { eventId: EVENT, interested: true, revision: 5, generation: GENERATION };
const writes = () => server.calls.filter((c) => c.method === "PUT" || c.method === "DELETE" || (c.method === "POST" && c.url.includes("/interest")));

let client: AuthClient;
async function openSession() {
  client = createAuthClient({ apiBaseUrl: API, platform: "web", storage: new MemoryTokenStorage(), accountSwitchProtection: true });
  await client.login({ email: "a@example.test", password: "fictif" });
  server.calls.length = 0;
  return createEventsApi(client, API).openInterestSession();
}

beforeEach(() => {
  Object.assign(server, { cookie: "A", counter: 0, me: null });
  server.expired.clear();
  server.calls.length = 0;
  server.interest.length = 0;
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("commande d'intérêt : requête émise", () => {
  it.each([
    [true, "PUT"],
    [false, "DELETE"],
  ] as const)("intention %s → %s, révision et génération attendues, sans cache", async (interested, method) => {
    const session = await openSession();
    server.interest.push(() => json(200, state(6, interested)));
    const result = await session.send({ ...PUT, interested });
    expect(result).toEqual({ kind: "applied", state: state(6, interested) });
    expect(writes()).toEqual([
      { method, url: `/events/${EVENT}/interest?expected_revision=5&expected_generation=${GENERATION}`, token: "tok-A-1", cache: "no-store" },
    ]);
  });

  it("lecture : un GET, sans cache", async () => {
    const session = await openSession();
    server.interest.push(() => json(200, state(5, false)));
    expect(await session.read(EVENT)).toEqual({ kind: "state", state: state(5, false) });
    expect(server.calls).toEqual([{ method: "GET", url: `/events/${EVENT}/interest`, token: "tok-A-1", cache: "no-store" }]);
  });
});

describe("commande d'intérêt : ce que la réponse permet de conclure", () => {
  it("409 : l'état du serveur est rendu", async () => {
    const session = await openSession();
    server.interest.push(() => conflict(7, false));
    expect(await session.send(PUT)).toEqual({ kind: "conflict", state: state(7, false) });
  });

  it.each([
    [403, "ACCOUNT_SUSPENDED"],
    [404, "EVENT_NOT_FOUND"],
    [410, "EVENT_CANCELLED"],
    [422, "EVENT_ENDED"],
    [422, "UNKNOWN_ERROR"],
    [429, "RATE_LIMITED"],
    [503, "EVENT_INTEREST_NOT_ENABLED"],
    [503, "EVENT_INTEREST_LIMITER_UNAVAILABLE"],
  ])("%i %s : cet envoi n'a rien écrit", async (status, code) => {
    const session = await openSession();
    server.interest.push(() => json(status, { code, detail: "refus" }));
    expect(await session.send(PUT)).toEqual({ kind: "not-written", status, code });
  });

  it.each<[string, Answer]>([
    ["coupure réseau", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["500 texte", () => new Response("Internal Server Error", { status: 500 })],
    ["502", () => new Response("Bad gateway", { status: 502 })],
    ["503 sans code connu", () => json(503, { detail: "indisponible" })],
    ["405 d'une instance sans les routes", () => json(405, { detail: "Method Not Allowed" })],
    ["200 illisible", () => new Response("<html>", { status: 200 })],
    ["200 d'un autre événement", () => json(200, state(6, true, { event_id: "autre" }))],
    ["200 sans révision", () => json(200, { event_id: EVENT, interested: true, interest_count: 1 })],
    ["409 d'une autre cause", () => json(409, { code: "AUTRE_CONFLIT", detail: "x", ...state(6, true) })],
    ["409 sans état", () => json(409, { code: "EVENT_INTEREST_REVISION_CONFLICT", detail: "x" })],
  ])("%s : résultat inconnu, un seul envoi", async (_nom, answer) => {
    const session = await openSession();
    server.interest.push(answer);
    expect(await session.send(PUT)).toEqual({ kind: "unknown" });
    expect(writes()).toHaveLength(1);
  });
});

describe("limite de débit : délai annoncé par le serveur", () => {
  const limited = (retryAfter?: string) => () =>
    new Response(JSON.stringify({ code: "RATE_LIMITED", detail: "Trop de tentatives." }), {
      status: 429,
      headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
    });

  it.each([true, false])("commande refusée (ajout : %s) : le délai est conservé", async (interested) => {
    const session = await openSession();
    server.interest.push(limited("247"));
    expect(await session.send({ ...PUT, interested })).toEqual({
      kind: "not-written",
      status: 429,
      code: "RATE_LIMITED",
      retryAfterSeconds: 247,
    });
    expect(writes()).toHaveLength(1);
  });

  it("lecture refusée : le délai est conservé", async () => {
    const session = await openSession();
    server.interest.push(limited("12"));
    expect(await session.read(EVENT)).toEqual({ kind: "failed", status: 429, code: "RATE_LIMITED", retryAfterSeconds: 12 });
  });

  // Absent, ou masqué par CORS quand l'API est sur une autre origine : la lecture rend `null`.
  it.each([undefined, "", "0", "-5", "1.5", "bientot", "Wed, 21 Oct 2026 07:28:00 GMT", "99999999999999999999"])(
    "en-tête absent ou inexploitable (%s) : aucun délai inventé",
    async (value) => {
      const session = await openSession();
      server.interest.push(limited(value), limited(value));
      expect(await session.send(PUT)).toStrictEqual({ kind: "not-written", status: 429, code: "RATE_LIMITED" });
      expect(await session.read(EVENT)).toStrictEqual({ kind: "failed", status: 429, code: "RATE_LIMITED" });
    },
  );

  it("429 reçu AVANT l'envoi (contrôle de session après un 401) : ce n'est pas le quota d'écriture", async () => {
    const session = await openSession();
    server.interest.push(() => json(401, { code: "TOKEN_EXPIRED", detail: "expiré" }));
    await session.send(PUT);
    server.me = limited("60");
    expect(await session.send(PUT)).toStrictEqual({ kind: "not-written", status: 429, code: "RATE_LIMITED" });
    expect(writes()).toHaveLength(1);
  });

  it("délai d'une autre réponse que 429 : ignoré", async () => {
    const session = await openSession();
    const answer = () =>
      new Response(JSON.stringify({ code: "EVENT_INTEREST_NOT_ENABLED", detail: "x" }), {
        status: 503,
        headers: { "Retry-After": "60" },
      });
    server.interest.push(answer, answer);
    expect(await session.send(PUT)).toStrictEqual({ kind: "not-written", status: 503, code: "EVENT_INTEREST_NOT_ENABLED" });
    expect(await session.read(EVENT)).toStrictEqual({ kind: "failed", status: 503, code: "EVENT_INTEREST_NOT_ENABLED" });
  });
});

describe("commande d'intérêt : session", () => {
  it("401 : aucun renvoi automatique ; l'envoi suivant renouvelle la session puis part à l'identique", async () => {
    const session = await openSession();
    server.expired.add("tok-A-1");
    expect(await session.send(PUT)).toEqual({ kind: "not-written", status: 401, code: "TOKEN_EXPIRED" });
    expect(writes()).toHaveLength(1);
    expect(server.calls.some((c) => c.url === "/auth/refresh")).toBe(false);

    server.interest.push(() => json(200, state(6, true)));
    expect((await session.send(PUT)).kind).toBe("applied");
    const [first, second] = writes();
    expect(second?.url).toBe(first?.url);
    expect(second?.method).toBe("PUT");
    expect(second?.token).toBe("tok-A-2");
  });

  it("la lecture renouvelle la session elle-même", async () => {
    const session = await openSession();
    server.expired.add("tok-A-1");
    server.interest.push(() => json(200, state(5, false)));
    expect((await session.read(EVENT)).kind).toBe("state");
  });

  it("déconnexion puis reconnexion au MÊME compte : rien ne part, ni commande ni lecture", async () => {
    const session = await openSession();
    await client.logout();
    await client.login({ email: "a@example.test", password: "fictif" });
    server.calls.length = 0;
    expect(await session.send(PUT)).toEqual({ kind: "superseded" });
    expect(await session.read(EVENT)).toEqual({ kind: "superseded" });
    expect(server.calls).toEqual([]);
  });

  it("commande de A jamais envoyée avec le jeton de B, même pendant le renouvellement", async () => {
    const session = await openSession();
    server.expired.add("tok-A-1");
    await session.send(PUT);
    const retry = session.send(PUT); // renouvellement en cours
    await client.login({ email: "b@example.test", password: "fictif" });
    expect(await retry).toEqual({ kind: "superseded" });
    expect(writes().map((c) => c.token)).toEqual(["tok-A-1"]);
  });

  it.each(["send", "read"] as const)("réponse reçue après le changement de compte : ignorée (%s)", async (operation) => {
    const session = await openSession();
    let release: (response: Response) => void = () => undefined;
    server.interest.push(() => new Promise<Response>((resolve) => (release = resolve)));
    const pending = operation === "send" ? session.send(PUT) : session.read(EVENT);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    await client.login({ email: "b@example.test", password: "fictif" });
    release(json(200, state(6, true)));
    expect(await pending).toEqual({ kind: "superseded" });
  });

  it.each(["send", "read"] as const)("compte changé pendant la lecture du corps : ignorée (%s)", async (operation) => {
    const session = await openSession();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller) }));
    const readingBody = vi.spyOn(response, "json");
    server.interest.push(() => response);
    const pending = operation === "send" ? session.send(PUT) : session.read(EVENT);
    await vi.waitFor(() => expect(readingBody).toHaveBeenCalled());
    await client.login({ email: "b@example.test", password: "fictif" });
    body.enqueue(new TextEncoder().encode(JSON.stringify(state(6, true))));
    body.close();
    expect(await pending).toEqual({ kind: "superseded" });
  });

  it("session refusée au renouvellement : la session est close, rien n'est envoyé", async () => {
    const session = await openSession();
    server.expired.add("tok-A-1");
    await session.send(PUT);
    server.cookie = null;
    expect(await session.send(PUT)).toEqual({ kind: "superseded" });
    expect(writes()).toHaveLength(1);
  });
});
