// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import {
  PASSPORT_IDENTITY_MISMATCH_MESSAGE,
  PASSPORT_QR_UNVERIFIED_MESSAGE,
  resetPassportSessionCache,
  syncPassportSessionUser,
} from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSessionHarness,
  ownerOfUserId,
  qrPayloadOf,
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
import { usePassportMobileExtras } from "@/hooks/use-passport-mobile-extras";

/*
 * PASSPORT-SESSION-ISOLATION-01 — protection A (vérification d'identité des réponses) et tests
 * PERMANENTS issus de la reproduction H7 (refresh qui change de compte : jeton remplacé, utilisateur
 * affiché inchangé). Vrai cache, vraie API, vrai client ; seul le réseau est simulé.
 *
 * Ce que ces tests NE prouvent PAS : `/me/passport`, badges et défis n'ont aucun champ propriétaire ;
 * ils ne sont jamais déclarés vérifiés. H7 n'est pas résolu globalement par cette protection
 * (seul le client d'authentification peut fermer la cause — ticket B).
 */

type Harness = ReturnType<typeof createSessionHarness>;
const NOT_ACTIVE = { status: 404, body: { code: "PASSPORT_NOT_ACTIVE", detail: "Passport inactif (fictif)" } };
const V2_PATHS = ["/me/passport", "/me/passport/badges", "/me/passport/challenges"] as const;

const flush = () =>
  act(async () => {
    await settle();
  });

type ExtrasRender = { user: Owner | null; passportOwner: Owner | null; qr: string | null; isLoading: boolean };

function renderExtras(harness: Harness) {
  const renders: ExtrasRender[] = [];
  const hook = renderHook(
    () => {
      const { user } = useAuth();
      const state = usePassportMobileExtras(true);
      renders.push({
        user: ownerOfUserId(user?.id),
        passportOwner: ownerOfUserId(state.passportMe?.user_id),
        qr: state.qrPayload,
        isLoading: state.isLoading,
      });
      return state;
    },
    { wrapper: harness.HarnessProvider },
  );
  return { ...hook, renders };
}

/** B chargé, puis rechargé une fois le cache synchronisé : Passport de B vérifié ET en cache. */
async function extrasOfBWarm(harness: Harness) {
  harness.signIn("B");
  const view = renderExtras(harness);
  await flush();
  await act(async () => {
    harness.releaseAll("/passport/me", "B");
    harness.releaseAll("/passport/me/qr", "B");
    await settle();
  });
  await act(async () => {
    void view.result.current.reload();
    await settle();
  });
  await act(async () => {
    harness.releaseAll("/passport/me", "B");
    harness.releaseAll("/passport/me/qr", "B");
    await settle();
  });
  expect(view.result.current.qrPayload).toBe(qrPayloadOf("B"));
  return view;
}

type MeRender = { user: Owner | null; profileOwner: Owner | null; tier: string | null; error: string | null };

function renderMe(harness: Harness) {
  const renders: MeRender[] = [];
  const hook = renderHook(
    () => {
      const { user } = useAuth();
      const state = usePassportMe();
      renders.push({
        user: ownerOfUserId(user?.id),
        profileOwner: ownerOfUserId(state.profile?.user_id),
        tier: state.overview?.summary.passport_tier ?? null,
        error: state.error,
      });
      return state;
    },
    { wrapper: harness.HarnessProvider },
  );
  return { ...hook, renders };
}

async function meOfBLoaded(harness: Harness) {
  harness.signIn("B");
  const view = renderMe(harness);
  await flush();
  await act(async () => {
    harness.release("/profile/me", "B");
    await settle();
  });
  await act(async () => {
    for (const path of V2_PATHS) harness.release(path, "B");
    await settle();
  });
  expect(view.result.current.profile?.user_id).toBe(USER_ID.B);
  return view;
}

describe("protection A — usePassportMobileExtras (QR)", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("X1 — H7 (permanent) : Passport de B en cache + QR obtenu avec le jeton de A → aucun QR", async () => {
    const harness = createSessionHarness();
    const view = await extrasOfBWarm(harness);
    harness.substituteToken("A");
    view.rerender();
    const fromReload = view.renders.length;
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    await act(async () => {
      harness.release("/passport/me/qr", "A");
      await settle();
    });
    expect(view.result.current.qrPayload).toBeNull();
    expect(view.result.current.error).toBe(PASSPORT_QR_UNVERIFIED_MESSAGE);
    for (const render of view.renders.slice(fromReload)) expect(render.qr).toBeNull();
  });

  it("X2 — Passport d'un autre citoyen : rejeté, jamais écrit dans le cache, aucun QR", async () => {
    const harness = createSessionHarness();
    harness.signIn("B");
    harness.substituteToken("A");
    const view = renderExtras(harness);
    await flush();
    await act(async () => {
      void view.result.current.reload(); // cache désormais synchronisé sur B : chemin du cache
      await settle();
    });
    await act(async () => {
      harness.releaseAll("/passport/me", "A");
      harness.releaseAll("/passport/me/qr", "A");
      await settle();
    });
    expect(view.result.current.passportMe).toBeNull();
    expect(view.result.current.qrPayload).toBeNull();
    for (const render of view.renders) {
      expect(render.passportOwner).not.toBe("A");
      expect(render.qr).toBeNull();
    }
    // Le cache de B n'a pas reçu le Passport de A : une nouvelle demande repart au réseau.
    const pendingBefore = harness.pendingFor("/passport/me", "A");
    void harness.api.tryGetPassportMe(USER_ID.B);
    expect(harness.pendingFor("/passport/me", "A")).toBe(pendingBefore + 1);
  });

  it("X3 — Passport absent (non actif) : aucun QR, même si le QR est servi", async () => {
    const harness = createSessionHarness();
    harness.signIn("B");
    const view = renderExtras(harness);
    await flush();
    await act(async () => {
      harness.release("/passport/me", "B", NOT_ACTIVE);
      harness.release("/passport/me/qr", "B");
      await settle();
    });
    expect(view.result.current.qrPayload).toBeNull();
    expect(view.result.current.error).toBe(PASSPORT_QR_UNVERIFIED_MESSAGE);
  });

  it("X4 — QR incohérent avec le Passport vérifié : aucun QR", async () => {
    const harness = createSessionHarness();
    harness.signIn("B");
    const view = renderExtras(harness);
    await flush();
    await act(async () => {
      harness.release("/passport/me", "B");
      harness.release("/passport/me/qr", "B", {
        body: { qr_payload: "YNCP1:fictif-autre", passport_number: "REI-ZZZ-FICTIF", expires_at: null },
      });
      await settle();
    });
    expect(view.result.current.passportMe?.user_id).toBe(USER_ID.B);
    expect(view.result.current.qrPayload).toBeNull();
  });

  it("X6 — rechargement : aucun ancien QR pendant la vérification ni après un échec de contrôle", async () => {
    const harness = createSessionHarness();
    const view = await extrasOfBWarm(harness);
    // Nouvelle session de cache (même citoyen) pour que le Passport soit redemandé.
    resetPassportSessionCache();
    const fromReload = view.renders.length;
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    // Pendant la vérification : aucun QR, ni l'ancien.
    for (const render of view.renders.slice(fromReload)) expect(render.qr).toBeNull();
    await act(async () => {
      harness.release("/passport/me", "B", NOT_ACTIVE);
      harness.release("/passport/me/qr", "B", { version: 2 });
      await settle();
    });
    for (const render of view.renders.slice(fromReload)) {
      expect(render.qr).not.toBe(qrPayloadOf("B"));
      expect(render.qr).toBeNull();
    }
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("X5 — contrôle impossible (échec du Passport) : aucun QR", async () => {
    const harness = createSessionHarness();
    harness.signIn("B");
    const view = renderExtras(harness);
    await flush();
    await act(async () => {
      harness.release("/passport/me", "B", { status: 500, body: { code: "INTERNAL", detail: "fictif" } });
      harness.release("/passport/me/qr", "B");
      await settle();
    });
    expect(view.result.current.qrPayload).toBeNull();
    expect(view.result.current.passportMe).toBeNull();
  });

  it("X7 — identités concordantes : QR affiché", async () => {
    const harness = createSessionHarness();
    harness.signIn("B");
    const view = renderExtras(harness);
    await flush();
    await act(async () => {
      harness.release("/passport/me", "B");
      harness.release("/passport/me/qr", "B");
      await settle();
    });
    expect(view.result.current).toMatchObject({ qrPayload: qrPayloadOf("B"), error: null, isLoading: false });
    expect(view.result.current.passportMe?.user_id).toBe(USER_ID.B);
  });
});

describe("protection A — usePassportMe (profil)", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("X8 — H7 (permanent) : profil de A pour B → rechargement rejeté, V2 non demandées ni affichées", async () => {
    const harness = createSessionHarness();
    const view = await meOfBLoaded(harness);
    harness.substituteToken("A");
    view.rerender();
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    await act(async () => {
      harness.release("/profile/me", "A");
      await settle();
    });
    await flush();
    expect(view.result.current.profile).toBeNull();
    expect(view.result.current.overview).toBeNull();
    expect(view.result.current.error).toBe(PASSPORT_IDENTITY_MISMATCH_MESSAGE);
    expect(view.result.current.isLoading).toBe(false);
    for (const path of V2_PATHS) expect(harness.pendingFor(path, "A")).toBe(0);
    for (const render of view.renders) {
      expect(render.profileOwner).not.toBe("A");
      expect(render.tier).not.toBe(TIER.A);
    }
  });

  it("X9 — activation renvoyant le Passport d'un autre : erreur fixe, V2 non rechargées", async () => {
    const harness = createSessionHarness();
    const view = await meOfBLoaded(harness);
    harness.substituteToken("A");
    view.rerender();
    await act(async () => {
      void view.result.current.activate();
      await settle();
    });
    await act(async () => {
      harness.release("/passport/activate", "A");
      await settle();
    });
    await flush();
    expect(view.result.current.error).toBe(PASSPORT_IDENTITY_MISMATCH_MESSAGE);
    expect(view.result.current.isActivating).toBe(false);
    for (const path of V2_PATHS) expect(harness.pendingFor(path, "A")).toBe(0);
    for (const render of view.renders) expect(render.tier).not.toBe(TIER.A);
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("X10 — profil concordant : /me/passport, badges, défis NON VÉRIFIABLES, affichage conservé (risque résiduel)", async () => {
    const harness = createSessionHarness();
    const view = await meOfBLoaded(harness);
    // Ces réponses n'ont aucun champ propriétaire : le test constate seulement qu'elles restent
    // affichées après un profil concordant ; il ne les qualifie PAS de vérifiées.
    expect(view.result.current.overview?.summary.passport_tier).toBe(TIER.B);
    expect(view.result.current.error).toBeNull();
  });
});
