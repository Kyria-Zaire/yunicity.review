import type { PassportMe } from "@yunicity/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuthClient } from "./auth/auth-client";
import { PassportApi } from "./passport-api";
import {
  getPassportSessionCache,
  resetPassportSessionCache,
  syncPassportSessionUser,
} from "./passport-session-cache";
import { MemoryTokenStorage } from "./storage/memory-token-storage";

/*
 * PASSPORT-SESSION-ISOLATION-01 — cache de session Passport.
 *
 * VRAI module de cache, VRAI `PassportApi`, VRAI `AuthClient` : seul l'accès réseau est remplacé
 * par un serveur simulé dont chaque réponse est libérée à la main (réponses retardées). Le jeton
 * d'accès lu au départ de chaque requête dit à quel citoyen elle appartient. Identités fictives.
 */

const BASE = "https://api.fictif.test";
const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const TOKEN = { A: "jeton-fictif-A", B: "jeton-fictif-B" } as const;

function passportMe(owner: "A" | "B", redemptions = 0): PassportMe {
  const now = "2026-12-09T12:00:00Z";
  return {
    id: `pp-${owner}-${redemptions}`,
    user_id: owner === "A" ? USER_A : USER_B,
    city: "Reims",
    passport_number: `REI-${owner}-FICTIF`,
    qr_token: `fictif-${owner}`,
    status: "active",
    tier: {
      id: `t-${owner}`,
      code: owner === "A" ? "gold" : "basic",
      name: owner === "A" ? "Gold" : "Découverte",
      description: null,
      display_order: owner === "A" ? 3 : 1,
      flags: {},
    },
    stats: { stamps_count: 0, redemptions_count: redemptions, last_stamp_at: null },
    reputation_score: 0,
    progression: null,
    tier_unlocked_at: now,
    onboarding_completed: true,
    onboarding_step: "activated",
    activated_at: now,
    created_at: now,
    updated_at: now,
  };
}

type Pending = {
  path: string;
  method: string;
  token: string | null;
  respond: (status: number, body: unknown) => void;
};

function createNetwork() {
  const storage = new MemoryTokenStorage();
  const client = new AuthClient({ apiBaseUrl: BASE, platform: "web", storage });
  const pending: Pending[] = [];
  const fetchSpy = vi.spyOn(client, "fetch").mockImplementation(
    (input: string, init: RequestInit = {}) =>
      new Promise<Response>((resolve) => {
        pending.push({
          path: input.replace(`${BASE}/api/v1`, ""),
          method: init.method ?? "GET",
          token: storage.getAccessToken(),
          respond: (status, body) =>
            resolve(
              new Response(JSON.stringify(body), {
                status,
                headers: { "Content-Type": "application/json" },
              }),
            ),
        });
      }),
  );
  const api = new PassportApi(client, BASE);
  /** Libère la requête `path` partie avec le jeton de `owner`. */
  function release(path: string, owner: "A" | "B", status: number, body: unknown): void {
    const index = pending.findIndex((p) => p.path === path && p.token === TOKEN[owner]);
    const [request] = index < 0 ? [] : pending.splice(index, 1);
    if (!request) throw new Error(`aucune requête ${path} en attente pour ${owner}`);
    request.respond(status, body);
  }
  const count = (path: string) => fetchSpy.mock.calls.filter(([url]) => url.endsWith(path)).length;
  return { storage, api, pending, release, count };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const NOT_ACTIVE = { code: "PASSPORT_NOT_ACTIVE", detail: "Passport inactif (fictif)" };

/** Session de A établie, comme après le chargement initial. */
function sessionOf(owner: "A" | "B", net: ReturnType<typeof createNetwork>): void {
  net.storage.setAccessToken(TOKEN[owner]);
  syncPassportSessionUser(owner === "A" ? USER_A : USER_B);
}

describe("cache de session Passport — PASSPORT-SESSION-ISOLATION-01", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("C1 — une réponse de A arrivée après le passage à B n'écrit pas le cache de B", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const late = net.api.tryGetPassportMe();
    sessionOf("B", net);
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    await expect(late).resolves.toMatchObject({ user_id: USER_A });
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C2 — A et B en vol, B répond puis A : le cache reste celui de B", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const fromA = net.api.tryGetPassportMe();
    sessionOf("B", net);
    const fromB = net.api.tryGetPassportMe();
    net.release("/passport/me", "B", 200, passportMe("B"));
    await fromB;
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    await fromA;
    const cache = getPassportSessionCache();
    expect(cache.state).toBe("active");
    expect(cache.state === "active" ? cache.passport.user_id : null).toBe(USER_B);
  });

  it("C3 — un « non actif » de A après le passage à B ne marque pas B inactif", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const late = net.api.tryGetPassportMe();
    sessionOf("B", net);
    net.release("/passport/me", "A", 404, NOT_ACTIVE);
    await expect(late).resolves.toBeNull();
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C4 — A → déconnexion → A : une réponse de l'ancienne session est rejetée", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const before = net.api.tryGetPassportMe();
    net.storage.setAccessToken(null);
    syncPassportSessionUser(null);
    sessionOf("A", net);
    const after = net.api.tryGetPassportMe();
    // Deux requêtes distinctes : aucune mutualisation entre les deux sessions de A.
    expect(net.count("/passport/me")).toBe(2);
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    await before;
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
    net.release("/passport/me", "A", 200, passportMe("A", 6));
    await after;
    const cache = getPassportSessionCache();
    expect(cache.state === "active" ? cache.passport.stats.redemptions_count : null).toBe(6);
  });

  it("C5 — une activation de A terminée après le passage à B n'écrit pas le cache de B", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const activation = net.api.activatePassport({ city: "Reims" });
    sessionOf("B", net);
    net.release("/passport/activate", "A", 200, passportMe("A"));
    await activation;
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C6 — la fin de la requête de A ne libère pas la requête en cours de B", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const fromA = net.api.tryGetPassportMe();
    sessionOf("B", net);
    const firstB = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    await fromA;
    const secondB = net.api.tryGetPassportMe();
    // B n'a toujours qu'UNE requête : la seconde demande rejoint la première.
    expect(net.pending.filter((p) => p.token === TOKEN.B)).toHaveLength(1);
    net.release("/passport/me", "B", 200, passportMe("B"));
    await expect(firstB).resolves.toMatchObject({ user_id: USER_B });
    await expect(secondB).resolves.toMatchObject({ user_id: USER_B });
  });

  it("C7 — utilisateur attendu différent du cache (ordre des effets) : cache ni lu ni écrit", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const warm = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    await warm;
    // B est confirmé et son jeton en place, mais le fournisseur n'a pas encore synchronisé
    // le cache (son effet passe APRÈS ceux des enfants).
    net.storage.setAccessToken(TOKEN.B);
    const forB = net.api.tryGetPassportMe(USER_B);
    await settle();
    expect(net.pending.filter((p) => p.token === TOKEN.B && p.path === "/passport/me")).toHaveLength(1);
    net.release("/passport/me", "B", 200, passportMe("B"));
    await expect(forB).resolves.toMatchObject({ user_id: USER_B });
    // Le cache (encore celui de A) n'a pas été réécrit par la réponse destinée à B…
    const cache = getPassportSessionCache();
    expect(cache.state === "active" ? cache.passport.user_id : null).toBe(USER_A);
    // … et la synchronisation du fournisseur le vide ensuite.
    syncPassportSessionUser(USER_B);
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("C8 — deux appels parallèles du même citoyen : une seule requête", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const first = net.api.tryGetPassportMe();
    const second = net.api.tryGetPassportMe(USER_A);
    expect(net.count("/passport/me")).toBe(1);
    net.release("/passport/me", "A", 200, passportMe("A"));
    await expect(first).resolves.toMatchObject({ user_id: USER_A });
    await expect(second).resolves.toMatchObject({ user_id: USER_A });
    // Puis servi par le cache, sans nouvel appel.
    await expect(net.api.tryGetPassportMe(USER_A)).resolves.toMatchObject({ user_id: USER_A });
    expect(net.count("/passport/me")).toBe(1);
  });

  it("C9 — synchroniser le même identifiant conserve le cache", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const warm = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 200, passportMe("A"));
    await warm;
    syncPassportSessionUser(USER_A);
    expect(getPassportSessionCache().state).toBe("active");
  });

  it("C10 — « non actif » : null et état inactif pour la session courante", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const result = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 404, NOT_ACTIVE);
    await expect(result).resolves.toBeNull();
    expect(getPassportSessionCache()).toEqual({ state: "inactive" });
  });

  it("C11 — B ne rejoint jamais la requête encore en vol de A", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    void net.api.tryGetPassportMe();
    sessionOf("B", net);
    void net.api.tryGetPassportMe();
    expect(net.pending.map((p) => p.token)).toEqual([TOKEN.A, TOKEN.B]);
  });

  // ── protection A : aucune écriture du Passport d'un autre citoyen ───────────────

  it("C13 — session de B, jeton de A (refresh qui a changé de compte) : Passport de A non écrit", async () => {
    const net = createNetwork();
    sessionOf("B", net);
    net.storage.setAccessToken(TOKEN.A); // jeton remplacé sans changement d'utilisateur
    const result = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 200, passportMe("A", 5));
    // La réponse revient à l'appelant (qui la contrôle) mais n'entre pas dans le cache de B.
    await expect(result).resolves.toMatchObject({ user_id: USER_A });
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C14 — activation renvoyant le Passport d'un autre citoyen : cache non écrit", async () => {
    const net = createNetwork();
    sessionOf("B", net);
    net.storage.setAccessToken(TOKEN.A);
    const activation = net.api.activatePassport({ city: "Reims" });
    net.release("/passport/activate", "A", 200, passportMe("A"));
    await activation;
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C15 — aucun citoyen synchronisé : rien n'est écrit (identité invérifiable)", async () => {
    const net = createNetwork();
    net.storage.setAccessToken(TOKEN.A);
    const result = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 200, passportMe("A"));
    await result;
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
  });

  it("C12 — une erreur de A après le passage à B ne touche ni le cache ni la requête de B", async () => {
    const net = createNetwork();
    sessionOf("A", net);
    const fromA = net.api.tryGetPassportMe();
    sessionOf("B", net);
    const fromB = net.api.tryGetPassportMe();
    net.release("/passport/me", "A", 500, { code: "INTERNAL", detail: "Erreur fictive" });
    await expect(fromA).rejects.toBeTruthy();
    expect(getPassportSessionCache()).toEqual({ state: "unknown" });
    void net.api.tryGetPassportMe();
    expect(net.pending.filter((p) => p.token === TOKEN.B)).toHaveLength(1);
    net.release("/passport/me", "B", 200, passportMe("B"));
    await expect(fromB).resolves.toMatchObject({ user_id: USER_B });
  });
});
