/*
 * PASSPORT-SESSION-ISOLATION-01 — harnais de session pour les tests de hooks Passport.
 *
 * VRAI cache de session, VRAIE `YunicityApi`, VRAI client d'authentification : seul l'accès
 * réseau est remplacé par un serveur simulé dont chaque réponse est libérée à la main. Le jeton
 * lu au départ de chaque requête dit à quel citoyen elle appartient (comme le serveur réel).
 *
 * Le fournisseur reproduit celui de l'application dans l'ORDRE RÉEL DES EFFETS : le jeton est
 * posé avant le nouvel utilisateur (comme `login`), et `syncPassportSessionUser` est appelé dans
 * l'effet du PARENT, donc APRÈS les effets des hooks enfants. Identités et QR fictifs.
 */
import {
  createAuthClient,
  createYunicityApi,
  MemoryTokenStorage,
  syncPassportSessionUser,
  type YunicityApi,
} from "@yunicity/utils";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { vi } from "vitest";

const BASE = "https://api.fictif.test";

export type Owner = "A" | "B";
export const USER_ID: Record<Owner, string> = {
  A: "aaaaaaaa-0000-4000-8000-00000000000a",
  B: "bbbbbbbb-0000-4000-8000-00000000000b",
};
const TOKEN: Record<Owner, string> = { A: "jeton-fictif-A", B: "jeton-fictif-B" };
const NAME: Record<Owner, string> = { A: "Alice Fictive", B: "Bruno Fictif" };
export const TIER: Record<Owner, "gold" | "basic"> = { A: "gold", B: "basic" };

export type HarnessUser = { id: string; full_name: string; city: string };
type HarnessAuth = { user: HarnessUser | null; isAuthenticated: boolean; yunicityApi: YunicityApi };

const HarnessAuthContext = createContext<HarnessAuth | null>(null);

/** Remplace `useAuth` (voir `vi.mock` dans les tests). */
export function useHarnessAuth(): HarnessAuth {
  const value = useContext(HarnessAuthContext);
  if (!value) throw new Error("useHarnessAuth hors du harnais");
  return value;
}

export function ownerOfUserId(userId: string | null | undefined): Owner | null {
  if (userId === USER_ID.A) return "A";
  if (userId === USER_ID.B) return "B";
  return null;
}

export function ownerOfToken(token: string | null): Owner | null {
  if (token === TOKEN.A) return "A";
  if (token === TOKEN.B) return "B";
  return null;
}

/** Charge fictive du QR : propriétaire + version, pour distinguer deux réponses du même citoyen. */
export const qrPayloadOf = (owner: Owner, version = 1) => `YNCP1:fictif-${owner}-v${version}`;

const NOW = "2026-12-09T12:00:00Z";

/** Corps fictifs servis par le simulateur, selon le chemin, le propriétaire et la version. */
export function fixture(path: string, owner: Owner, version = 1): unknown {
  const userId = USER_ID[owner];
  switch (path) {
    case "/profile/me":
      return {
        id: `p-${owner}`,
        user_id: userId,
        username: `fictif-${owner}`,
        display_name: NAME[owner],
        bio: null,
        avatar_url: null,
        banner_url: null,
        city: "Reims",
        interests: [],
        visibility: "public",
        onboarding_completed: true,
        onboarding_step: null,
        preferred_language: "fr",
        notification_preferences: {},
        has_active_passport: true,
        created_at: NOW,
        updated_at: NOW,
      };
    case "/me/passport":
      return {
        summary: {
          passport_tier: TIER[owner],
          reputation: version,
          wallet_balance: 0,
          earned_badges: 0,
          active_challenges: 0,
          claimable_rewards: 0,
        },
        passport: { status: "active", created_at: NOW },
        wallet: { balance: 0, lifetime_earned: 0, lifetime_spent: 0 },
        reputation: { total_points: version },
      };
    case "/me/passport/badges":
      return { earned: [], locked: [] };
    case "/me/passport/challenges":
      return { active: [], completed: [], claimable: [] };
    case "/passport/me":
    case "/passport/activate":
      return {
        id: `pp-${owner}-v${version}`,
        user_id: userId,
        city: "Reims",
        passport_number: `REI-${owner}-FICTIF`,
        qr_token: `fictif-${owner}`,
        status: "active",
        tier: { id: `t-${owner}`, code: TIER[owner], name: owner === "A" ? "Gold" : "Découverte", description: null, display_order: 1, flags: {} },
        stats: { stamps_count: 0, redemptions_count: version, last_stamp_at: null },
        onboarding_completed: true,
        onboarding_step: "activated",
        activated_at: NOW,
        created_at: NOW,
        updated_at: NOW,
      };
    case "/passport/me/qr":
      return { qr_payload: qrPayloadOf(owner, version), passport_number: `REI-${owner}-FICTIF`, expires_at: null };
    default:
      if (path.startsWith("/me/passport/challenges/") && path.endsWith("/claim")) {
        return { claimed: true, challenge_code: "defi-fictif", reward_amount: 10, new_balance: 10 };
      }
      throw new Error(`aucune donnée fictive pour ${path}`);
  }
}

type Pending = {
  path: string;
  method: string;
  owner: Owner | null;
  respond: (status: number, body: unknown) => void;
};

export function createSessionHarness() {
  const storage = new MemoryTokenStorage();
  const client = createAuthClient({ apiBaseUrl: BASE, platform: "web", storage });
  const pending: Pending[] = [];
  const requests: { path: string; method: string; owner: Owner | null }[] = [];
  vi.spyOn(client, "fetch").mockImplementation(
    (input: string, init: RequestInit = {}) =>
      new Promise<Response>((resolve) => {
        const entry = {
          path: input.replace(`${BASE}/api/v1`, ""),
          method: init.method ?? "GET",
          owner: ownerOfToken(storage.getAccessToken()),
        };
        requests.push(entry);
        pending.push({
          ...entry,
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
  const api = createYunicityApi(client, BASE);
  const session: { user: HarnessUser | null } = { user: null };

  function HarnessProvider({ children }: { children: ReactNode }) {
    const user = session.user;
    const userId = user?.id ?? null;
    // Même place que dans `auth-provider.tsx` : effet du parent, exécuté APRÈS les enfants.
    useEffect(() => {
      syncPassportSessionUser(userId);
    }, [userId]);
    const value = useMemo(() => ({ user, isAuthenticated: user !== null, yunicityApi: api }), [user]);
    return <HarnessAuthContext.Provider value={value}>{children}</HarnessAuthContext.Provider>;
  }

  /** Connexion : jeton posé d'abord, utilisateur ensuite (ordre de `login`). */
  function signIn(owner: Owner): void {
    storage.setAccessToken(TOKEN[owner]);
    session.user = { id: USER_ID[owner], full_name: NAME[owner], city: "Reims" };
  }

  function signOut(): void {
    storage.setAccessToken(null);
    session.user = null;
  }

  /**
   * H7 — jeton d'accès remplacé par celui de `owner` SANS changement d'utilisateur affiché : l'état
   * que laisse un 401 suivi d'un refresh dont le cookie désigne un autre compte
   * (`auth-client.ts`, rejeu sans `setUser`). Le refresh lui-même n'est pas simulé ici ; le parcours
   * complet est rejoué dans le navigateur (`controle-rendu/…/cadrage-b`).
   */
  function substituteToken(owner: Owner): void {
    storage.setAccessToken(TOKEN[owner]);
  }

  /**
   * Libère une requête en attente de `owner` sur `path` : la plus ancienne par défaut,
   * la plus récente avec `latest`. Corps fictif par défaut, ou statut / corps fournis.
   */
  function release(
    path: string,
    owner: Owner,
    options: { version?: number; status?: number; body?: unknown; latest?: boolean } = {},
  ): void {
    const matches = pending
      .map((request, index) => ({ request, index }))
      .filter(({ request }) => request.path === path && request.owner === owner);
    const match = options.latest ? matches[matches.length - 1] : matches[0];
    if (!match) throw new Error(`aucune requête ${path} en attente pour ${owner}`);
    pending.splice(match.index, 1);
    const status = options.status ?? 200;
    match.request.respond(status, options.body ?? (status < 400 ? fixture(path, owner, options.version) : {}));
  }

  const pendingFor = (path: string, owner: Owner) =>
    pending.filter((request) => request.path === path && request.owner === owner).length;

  /** Libère TOUTES les requêtes en attente de `owner` sur `path`, de la plus ancienne à la plus récente. */
  function releaseAll(path: string, owner: Owner, options: { version?: number } = {}): void {
    while (pendingFor(path, owner) > 0) release(path, owner, options);
  }

  /**
   * Répond à TOUT ce que `owner` a en attente, y compris aux requêtes que ces réponses
   * déclenchent, jusqu'à épuisement. Sert aux requêtes PÉRIMÉES dont la suite dépend du code
   * testé (un chargement invalidé peut s'arrêter avant ses lectures suivantes).
   */
  async function drain(owner: Owner, options: { version?: number } = {}): Promise<void> {
    for (let round = 0; round < 10; round += 1) {
      const paths = pending.filter((request) => request.owner === owner).map((request) => request.path);
      if (paths.length === 0) return;
      for (const path of paths) release(path, owner, options);
      await settle();
    }
    throw new Error(`requêtes de ${owner} toujours en attente après 10 tours`);
  }

  return {
    HarnessProvider,
    signIn,
    signOut,
    substituteToken,
    release,
    releaseAll,
    drain,
    pendingFor,
    requests,
    session,
    api,
  };
}

/** Laisse les promesses et les rendus se terminer. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
