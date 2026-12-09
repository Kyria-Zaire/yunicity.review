// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { resetPassportSessionCache, syncPassportSessionUser } from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSessionHarness,
  ownerOfUserId,
  qrPayloadOf,
  settle,
  USER_ID,
  type Owner,
} from "./test-support/passport-session-harness";

vi.mock("@/lib/auth/auth-provider", async () => ({
  useAuth: (await import("./test-support/passport-session-harness")).useHarnessAuth,
}));

import { useAuth } from "@/lib/auth/auth-provider";
import { usePassportMobileExtras } from "@/hooks/use-passport-mobile-extras";

/*
 * PASSPORT-SESSION-ISOLATION-01 — `usePassportMobileExtras` (QR + ancien `/passport/me`).
 * Journal de CHAQUE rendu : citoyen vu par le hook, propriétaire du Passport exposé, QR exposé.
 */

type Render = {
  user: Owner | null;
  passportOwner: Owner | null;
  qr: string | null;
  isLoading: boolean;
  error: string | null;
};

type Props = { enabled: boolean; hasActivePassport?: boolean };

function renderLogged(harness: ReturnType<typeof createSessionHarness>, initial: Props) {
  const renders: Render[] = [];
  const hook = renderHook(
    ({ enabled, hasActivePassport }: Props) => {
      const { user } = useAuth();
      const state =
        hasActivePassport === undefined
          ? usePassportMobileExtras(enabled)
          : usePassportMobileExtras(enabled, hasActivePassport);
      renders.push({
        user: ownerOfUserId(user?.id),
        passportOwner: ownerOfUserId(state.passportMe?.user_id),
        qr: state.qrPayload,
        isLoading: state.isLoading,
        error: state.error,
      });
      return state;
    },
    { initialProps: initial, wrapper: harness.HarnessProvider },
  );
  return { ...hook, renders };
}

/** Aucun rendu n'expose le Passport ou le QR d'un autre citoyen que celui du rendu. */
function expectNoForeignData(renders: Render[]): void {
  for (const [index, render] of renders.entries()) {
    const context = `rendu ${index} (citoyen ${render.user ?? "aucun"})`;
    if (render.passportOwner !== null) expect(render.passportOwner, context).toBe(render.user);
    if (render.qr !== null) expect(render.qr.startsWith(`YNCP1:fictif-${render.user}-`), context).toBe(true);
  }
}

async function loadFully(harness: ReturnType<typeof createSessionHarness>, owner: Owner, version = 1) {
  await act(async () => {
    harness.release("/passport/me", owner, { version });
    harness.release("/passport/me/qr", owner, { version });
    await settle();
  });
}

describe("usePassportMobileExtras — isolation de session (PASSPORT-SESSION-ISOLATION-01)", () => {
  beforeEach(() => {
    syncPassportSessionUser(null);
    resetPassportSessionCache();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ── reproduit ────────────────────────────────────────────────────────────────

  it("E1 — A → B : aucune donnée de A dès le premier rendu où B est confirmé, puis données de B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await loadFully(harness, "A");
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A"));

    harness.signIn("B");
    const firstB = view.renders.length;
    view.rerender({ enabled: true });
    expect(view.renders[firstB]).toMatchObject({ user: "B", passportOwner: null, qr: null });

    await act(async () => {
      await settle();
    });
    expect(harness.pendingFor("/passport/me/qr", "B")).toBe(1);
    await loadFully(harness, "B");
    expect(view.result.current.passportMe?.user_id).toBe(USER_ID.B);
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("B"));
    expectNoForeignData(view.renders);
  });

  it("E1b — A → B : les réponses tardives de A n'atteignent jamais B", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    harness.signIn("B");
    view.rerender({ enabled: true });
    await act(async () => {
      await settle();
    });
    await loadFully(harness, "A");
    expectNoForeignData(view.renders);
    await loadFully(harness, "B");
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("B"));
    expectNoForeignData(view.renders);
  });

  it("E2 — A → déconnexion → A : rien sans citoyen, puis seulement la nouvelle session", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    // Ancienne session de A encore en vol au moment de la déconnexion.
    harness.signOut();
    view.rerender({ enabled: true });
    await act(async () => {
      await settle();
    });
    const loggedOut = view.renders.filter((r) => r.user === null);
    expect(loggedOut.length).toBeGreaterThan(0);
    for (const render of loggedOut) {
      expect(render.passportOwner).toBeNull();
      expect(render.qr).toBeNull();
    }

    harness.signIn("A");
    view.rerender({ enabled: true });
    await act(async () => {
      await settle();
    });
    // Nouvelle session : ses propres requêtes, rien de partagé avec l'ancienne.
    expect(harness.pendingFor("/passport/me", "A")).toBe(2);
    await act(async () => {
      harness.release("/passport/me", "A", { version: 2, latest: true });
      harness.release("/passport/me/qr", "A", { version: 2, latest: true });
      await settle();
    });
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A", 2));
    // L'ancienne session répond enfin : sans effet.
    await loadFully(harness, "A", 1);
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A", 2));
    expect(view.result.current.passportMe?.stats.redemptions_count).toBe(2);
    expect(view.renders.some((r) => r.qr === qrPayloadOf("A", 1))).toBe(false);
  });

  it("E3 — une ancienne réponse arrivée après la nouvelle ne l'écrase pas", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    expect(harness.pendingFor("/passport/me/qr", "A")).toBe(2);
    await act(async () => {
      harness.releaseAll("/passport/me", "A", { version: 2 });
      harness.release("/passport/me/qr", "A", { version: 2, latest: true });
      await settle();
    });
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A", 2));
    await act(async () => {
      harness.release("/passport/me/qr", "A", { version: 1 });
      await settle();
    });
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A", 2));
  });

  it("E3b — une erreur de l'ancienne requête n'efface pas le résultat de la nouvelle", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    await act(async () => {
      harness.releaseAll("/passport/me", "A", { version: 2 });
      harness.release("/passport/me/qr", "A", { version: 2, latest: true });
      await settle();
    });
    await act(async () => {
      harness.release("/passport/me/qr", "A", { status: 500, body: { code: "INTERNAL", detail: "fictif" } });
      await settle();
    });
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A", 2));
    expect(view.result.current.error).toBeNull();
    expect(view.result.current.isLoading).toBe(false);
  });

  it("E4 — désactivation pendant le vol : rien n'est rendu après", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    view.rerender({ enabled: false });
    const afterDisable = view.renders.length - 1;
    await loadFully(harness, "A");
    for (const render of view.renders.slice(afterDisable)) {
      expect(render.passportOwner).toBeNull();
      expect(render.qr).toBeNull();
    }
  });

  it("E4b — Passport devenu inactif pendant le vol : rien n'est rendu après", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true, hasActivePassport: true });
    await act(async () => {
      await settle();
    });
    view.rerender({ enabled: true, hasActivePassport: false });
    const afterDisable = view.renders.length - 1;
    await loadFully(harness, "A");
    for (const render of view.renders.slice(afterDisable)) {
      expect(render.qr).toBeNull();
      expect(render.passportOwner).toBeNull();
    }
  });

  it("E5 — ordre réel des effets : B recharge avant la synchronisation du cache, sans Passport de A", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await loadFully(harness, "A");
    // Rechargement une fois le fournisseur synchronisé : le cache de session devient « actif » pour A.
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    await act(async () => {
      harness.releaseAll("/passport/me", "A");
      harness.releaseAll("/passport/me/qr", "A");
      await settle();
    });
    // Précondition : le Passport de A est désormais servi par le cache, sans appel réseau.
    const before = harness.requests.length;
    await expect(harness.api.tryGetPassportMe()).resolves.toMatchObject({ user_id: USER_ID.A });
    expect(harness.requests.length).toBe(before);
    harness.signIn("B");
    view.rerender({ enabled: true });
    await act(async () => {
      await settle();
    });
    // B a bien demandé SON Passport (le cache de A n'a pas été servi).
    expect(harness.pendingFor("/passport/me", "B")).toBe(1);
    await loadFully(harness, "B");
    expect(view.result.current.passportMe?.user_id).toBe(USER_ID.B);
    expectNoForeignData(view.renders);
  });

  // ── protège ──────────────────────────────────────────────────────────────────

  it("E6 — démontage pendant le vol : aucun rendu après", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await act(async () => {
      await settle();
    });
    view.unmount();
    const count = view.renders.length;
    await loadFully(harness, "A");
    expect(view.renders.length).toBe(count);
  });

  // Comportement d'erreur EXISTANT conservé (hors lot) : une erreur d'API affiche son message ;
  // le test ne fige pas ce texte, il vérifie seulement qu'aucune donnée ne survit à l'échec.
  it("E7 — nominal puis échec du QR : erreur signalée, aucune donnée", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await loadFully(harness, "A");
    expect(view.result.current).toMatchObject({ qrPayload: qrPayloadOf("A"), isLoading: false, error: null });
    await act(async () => {
      void view.result.current.reload();
      await settle();
    });
    await act(async () => {
      harness.release("/passport/me/qr", "A", { status: 500, body: { code: "INTERNAL", detail: "détail serveur" } });
      await settle();
    });
    expect(view.result.current).toMatchObject({ qrPayload: null, passportMe: null, isLoading: false });
    expect(view.result.current.error).toEqual(expect.any(String));
  });

  it("E8 — appel historique à un seul argument : charge le QR", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    const view = renderLogged(harness, { enabled: true });
    await loadFully(harness, "A");
    expect(view.result.current.qrPayload).toBe(qrPayloadOf("A"));
  });

  it("E9 — désactivé ou sans Passport actif dès le départ : aucun appel", async () => {
    const harness = createSessionHarness();
    harness.signIn("A");
    renderLogged(harness, { enabled: false });
    renderLogged(harness, { enabled: true, hasActivePassport: false });
    await act(async () => {
      await settle();
    });
    expect(harness.requests).toHaveLength(0);
  });
});
