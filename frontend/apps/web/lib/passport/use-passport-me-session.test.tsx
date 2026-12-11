// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { resetPassportSessionCache, syncPassportSessionUser } from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSessionHarness,
  ownerOfUserId,
  settle,
  TIER,
  USER_ID,
  type Owner,
} from "./test-support/passport-session-harness";

vi.mock("@/lib/auth/auth-provider", async () => ({
  useAuth: (await import("./test-support/passport-session-harness")).useHarnessAuth,
}));

import { useAuth } from "@/lib/auth/auth-provider";
import { usePassportMe } from "@/hooks/use-passport-me";

/*
 * PASSPORT-SESSION-ISOLATION-01 — `usePassportMe` (profil + Passport V2).
 * Journal de CHAQUE rendu : citoyen vu par le hook, propriétaire du profil, niveau du résumé,
 * et retours d'activation / réclamation exposés.
 */

type Render = {
  user: Owner | null;
  profileOwner: Owner | null;
  tier: string | null;
  reputation: number | null;
  isActivating: boolean;
  claimSuccess: boolean;
  error: string | null;
};

type Harness = ReturnType<typeof createSessionHarness>;

function renderLogged(harness: Harness) {
  const renders: Render[] = [];
  const hook = renderHook(
    () => {
      const { user } = useAuth();
      const state = usePassportMe();
      renders.push({
        user: ownerOfUserId(user?.id),
        profileOwner: ownerOfUserId(state.profile?.user_id),
        tier: state.overview?.summary.passport_tier ?? null,
        reputation: state.overview?.summary.reputation ?? null,
        isActivating: state.isActivating,
        claimSuccess: state.claimSuccess !== null,
        error: state.error,
      });
      return state;
    },
    { wrapper: harness.HarnessProvider },
  );
  return { ...hook, renders };
}

/** Aucun rendu n'expose le profil ou le Passport d'un autre citoyen que celui du rendu. */
function expectNoForeignData(renders: Render[]): void {
  for (const [index, render] of renders.entries()) {
    const context = `rendu ${index} (citoyen ${render.user ?? "aucun"})`;
    if (render.profileOwner !== null) expect(render.profileOwner, context).toBe(render.user);
    if (render.tier !== null) {
      expect(render.user, context).not.toBeNull();
      expect(render.tier, context).toBe(TIER[render.user ?? "A"]);
    }
  }
}

const V2_PATHS = ["/me/passport", "/me/passport/badges", "/me/passport/challenges"] as const;

/** Libère le profil, puis les trois lectures V2 (ordre de `reload`). */
async function loadFully(harness: Harness, owner: Owner, version = 1, latest = false) {
  await act(async () => {
    harness.release("/profile/me", owner, { latest });
    await settle();
  });
  await act(async () => {
    for (const path of V2_PATHS) harness.release(path, owner, { version, latest });
    await settle();
  });
}

const flush = () =>
  act(async () => {
    await settle();
  });

describe("usePassportMe — isolation de session (PASSPORT-SESSION-ISOLATION-01)", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("M1 — A → B : aucune donnée de A dès le premier rendu où B est confirmé, puis rechargement pour B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await loadFully(harness, "A");
    expect(view.result.current.profile?.user_id).toBe(USER_ID.A);

    harness.signIn("B");
    const firstB = view.renders.length;
    view.rerender();
    expect(view.renders[firstB]).toMatchObject({ user: "B", profileOwner: null, tier: null });

    await flush();
    expect(harness.pendingFor("/profile/me", "B")).toBe(1);
    await loadFully(harness, "B");
    expect(view.result.current.profile?.user_id).toBe(USER_ID.B);
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);
    expectNoForeignData(view.renders);
  });

  it("M1b — A → B : les réponses tardives de A n'atteignent jamais B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    harness.signIn("B");
    view.rerender();
    await flush();
    // Réponses périmées de A : tout ce qui reste en attente, jusqu'à épuisement.
    await act(async () => {
      await harness.drain("A");
    });
    expectNoForeignData(view.renders);
    await loadFully(harness, "B");
    expect(view.result.current.profile?.user_id).toBe(USER_ID.B);
    expectNoForeignData(view.renders);
  });

  it("M2 — A → déconnexion → A : profil vidé sans citoyen, puis seulement la nouvelle session", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await act(async () => {
      harness.release("/profile/me", "A");
      await settle();
    });
    // Lectures V2 de l'ancienne session encore en vol à la déconnexion.
    harness.signOut();
    view.rerender();
    await flush();
    const loggedOut = view.renders.filter((r) => r.user === null);
    expect(loggedOut.length).toBeGreaterThan(0);
    for (const render of loggedOut) {
      expect(render.profileOwner).toBeNull();
      expect(render.tier).toBeNull();
    }

    harness.signIn("A");
    view.rerender();
    await flush();
    await loadFully(harness, "A", 2, true);
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    // L'ancienne session répond enfin : sans effet.
    await act(async () => {
      for (const path of V2_PATHS) harness.release(path, "A", { version: 1 });
      await settle();
    });
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    const lastLoggedOut = view.renders.map((r) => r.user).lastIndexOf(null);
    const afterRelogin = view.renders.slice(lastLoggedOut + 1);
    expect(afterRelogin.some((r) => r.reputation === 1)).toBe(false);
  });

  it("M3 — une ancienne réponse arrivée après la nouvelle ne l'écrase pas", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    expect(harness.pendingFor("/profile/me", "A")).toBe(2);
    await loadFully(harness, "A", 2, true);
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    await act(async () => {
      await harness.drain("A", { version: 1 });
    });
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    expect(view.result.current.isLoading).toBe(false);
  });

  it("M4 — activation de A terminée après le passage à B : aucun effet d'affichage pour B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await loadFully(harness, "A");
    await act(async () => {
      void view.result.current.activate();
      await settle();
    });
    expect(view.result.current.isActivating).toBe(true);

    harness.signIn("B");
    const firstB = view.renders.length;
    view.rerender();
    expect(view.renders[firstB]).toMatchObject({ user: "B", isActivating: false });
    await flush();
    await loadFully(harness, "B");
    // L'écriture de A part bien au serveur (rien n'est annulé) ; elle échoue ici.
    await act(async () => {
      harness.release("/passport/activate", "A", { status: 500, body: { code: "INTERNAL", detail: "Échec fictif" } });
      await settle();
    });
    for (const render of view.renders.slice(firstB)) {
      expect(render.isActivating).toBe(false);
      expect(render.error).toBeNull();
    }
    expect(harness.requests.some((r) => r.path === "/passport/activate" && r.owner === "A")).toBe(true);
  });

  it("M5 — réclamation de A terminée après le passage à B : aucun retour affiché à B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await loadFully(harness, "A");
    await act(async () => {
      void view.result.current.claimReward("defi-fictif");
      await settle();
    });
    harness.signIn("B");
    const firstB = view.renders.length;
    view.rerender();
    await flush();
    await loadFully(harness, "B");
    await act(async () => {
      harness.release("/me/passport/challenges/defi-fictif/claim", "A");
      await settle();
    });
    await flush();
    for (const render of view.renders.slice(firstB)) {
      expect(render.claimSuccess).toBe(false);
    }
    expect(view.result.current.claimingCode).toBeNull();
    expectNoForeignData(view.renders);
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("M6 — démontage pendant le vol : aucun rendu après", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    view.unmount();
    const count = view.renders.length;
    await act(async () => {
      await harness.drain("A");
    });
    expect(view.renders.length).toBe(count);
  });

  it("M7 — nominal : profil puis Passport V2, chargement terminé", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    expect(view.result.current.isLoading).toBe(true);
    await flush();
    await loadFully(harness, "A");
    expect(view.result.current).toMatchObject({ isLoading: false, needsActivation: false, error: null });
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.A);
  });

  it("M8 — Passport non actif : activation proposée, sans donnée V2", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await act(async () => {
      harness.release("/profile/me", "A");
      await settle();
    });
    await act(async () => {
      for (const path of V2_PATHS) {
        harness.release(path, "A", { status: 404, body: { code: "PASSPORT_NOT_ACTIVE", detail: "fictif" } });
      }
      await settle();
    });
    expect(view.result.current).toMatchObject({ needsActivation: true, overview: null, isLoading: false });
  });

  it("M9 — sans citoyen : aucun appel, chargement terminé", async () => {
    const harness = createSessionHarness();
    const view = renderLogged(harness);
    await flush();
    expect(harness.requests).toHaveLength(0);
    expect(view.result.current.isLoading).toBe(false);
  });
});

/*
 * Branches asynchrones d'activation et de réclamation : après CHAQUE attente, rien ne s'applique
 * si la session a changé. Lectures V2 de l'activation / réclamation de A laissées en attente,
 * changement de session, puis libération tardive (version 9 = données de l'ancienne session).
 */
describe("usePassportMe — activation et réclamation après changement de session", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function loadedA(harness: Harness) {
    harness.signIn("A");
    const view = renderLogged(harness);
    await flush();
    await loadFully(harness, "A");
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.A);
    return view;
  }

  /** Activation de A réussie ; ses lectures V2 restent en attente. */
  async function activationOfAWithV2Pending(harness: Harness, view: ReturnType<typeof renderLogged>) {
    await act(async () => {
      void view.result.current.activate();
      await settle();
    });
    await act(async () => {
      harness.release("/passport/activate", "A");
      await settle();
    });
    for (const path of V2_PATHS) expect(harness.pendingFor(path, "A")).toBe(1);
  }

  /** Réclamation de A réussie ; ses lectures V2 restent en attente. */
  async function claimOfAWithV2Pending(harness: Harness, view: ReturnType<typeof renderLogged>) {
    await act(async () => {
      void view.result.current.claimReward("defi-fictif");
      await settle();
    });
    await act(async () => {
      harness.release("/me/passport/challenges/defi-fictif/claim", "A");
      await settle();
    });
    for (const path of V2_PATHS) expect(harness.pendingFor(path, "A")).toBe(1);
  }

  async function releaseStaleV2OfA(harness: Harness, options: { status?: number; body?: unknown } = {}) {
    await act(async () => {
      for (const path of V2_PATHS) harness.release(path, "A", { version: 9, ...options });
      await settle();
    });
    await flush();
  }

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("M10 — activation de A, V2 en attente, passage à B chargé : aucun rendu de B avec les données de A", async () => {
    const harness = createSessionHarness();
    const view = await loadedA(harness);
    await activationOfAWithV2Pending(harness, view);

    harness.signIn("B");
    view.rerender();
    await flush();
    await loadFully(harness, "B");
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);

    await releaseStaleV2OfA(harness);
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);
    for (const render of view.renders.filter((r) => r.user === "B")) {
      expect(render.tier, "rendu de B avec le niveau de A").not.toBe(TIER.A);
      expect(render.reputation, "rendu de B avec la version de A").not.toBe(9);
    }
    expectNoForeignData(view.renders);
  });

  it("M11 — activation de A, V2 en attente, A → déconnexion → A : l'ancienne session ne s'applique pas", async () => {
    const harness = createSessionHarness();
    const view = await loadedA(harness);
    await activationOfAWithV2Pending(harness, view);

    harness.signOut();
    view.rerender();
    await flush();
    harness.signIn("A");
    view.rerender();
    await flush();
    await loadFully(harness, "A", 2, true);
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    const relogin = view.renders.map((r) => r.user).lastIndexOf(null) + 1;

    await releaseStaleV2OfA(harness);
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    expect(view.renders.slice(relogin).some((r) => r.reputation === 9)).toBe(false);
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("M12 — réclamation de A, V2 en attente, passage à B chargé : aucun rendu de B avec les données de A", async () => {
    const harness = createSessionHarness();
    const view = await loadedA(harness);
    await claimOfAWithV2Pending(harness, view);

    harness.signIn("B");
    view.rerender();
    await flush();
    await loadFully(harness, "B");

    await releaseStaleV2OfA(harness);
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);
    expect(view.result.current.claimSuccess).toBeNull();
    for (const render of view.renders.filter((r) => r.user === "B")) {
      expect(render.tier).not.toBe(TIER.A);
      expect(render.reputation).not.toBe(9);
    }
  });

  it("M13 — réclamation de A, V2 en attente, A → déconnexion → A : l'ancienne session ne s'applique pas", async () => {
    const harness = createSessionHarness();
    const view = await loadedA(harness);
    await claimOfAWithV2Pending(harness, view);

    harness.signOut();
    view.rerender();
    await flush();
    harness.signIn("A");
    view.rerender();
    await flush();
    await loadFully(harness, "A", 2, true);
    const relogin = view.renders.map((r) => r.user).lastIndexOf(null) + 1;

    await releaseStaleV2OfA(harness);
    expect(view.result.current.overview?.summary.reputation).toBe(2);
    expect(view.result.current.claimSuccess).toBeNull();
    expect(view.renders.slice(relogin).some((r) => r.reputation === 9)).toBe(false);
  });

  it("M14 — activation de A, V2 en échec après le passage à B : aucune erreur affichée à B", async () => {
    const harness = createSessionHarness();
    const view = await loadedA(harness);
    await activationOfAWithV2Pending(harness, view);

    harness.signIn("B");
    view.rerender();
    await flush();
    await loadFully(harness, "B");

    await releaseStaleV2OfA(harness, { status: 500, body: { code: "INTERNAL", detail: "Échec fictif" } });
    expect(view.result.current.error).toBeNull();
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);
  });
});
