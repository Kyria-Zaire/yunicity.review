// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PassportRedemptionHistoryItem, PassportRedemptionHistoryResponse } from "@yunicity/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPassportRedemptions: vi.fn(),
  user: { id: "citoyen-a" } as { id: string } | null,
}));
// Instance UNIQUE, comme le vrai fournisseur (`useMemo` monté une fois) : elle est la
// même avant et après un changement de citoyen.
const api = { listPassportRedemptions: mocks.listPassportRedemptions };

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ yunicityApi: api, user: mocks.user }),
}));

import { usePassportRedemptions, type PassportRedemptionsState } from "@/hooks/use-passport-redemptions";

function item(id: string, redeemedAt: string | null = "2026-11-02T10:00:00Z"): PassportRedemptionHistoryItem {
  return { id, redeemed_at: redeemedAt, offer_title: `Offre ${id}`, partner_name: `Partenaire ${id}` };
}

function page(items: PassportRedemptionHistoryItem[], next: string | null): PassportRedemptionHistoryResponse {
  return { items, next_cursor: next };
}

type Deferred = {
  promise: Promise<PassportRedemptionHistoryResponse>;
  resolve: (value: PassportRedemptionHistoryResponse) => void;
  reject: (error: Error) => void;
};

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<PassportRedemptionHistoryResponse>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Rendu avec journal de CHAQUE rendu : citoyen courant + identifiants exposés. */
function renderLogged(initialEnabled: boolean) {
  const renders: { user: string | null; enabled: boolean; ids: string[]; status: string }[] = [];
  const hook = renderHook(
    ({ enabled }: { enabled: boolean }) => {
      const state = usePassportRedemptions(enabled);
      renders.push({
        user: mocks.user?.id ?? null,
        enabled,
        ids: state.items.map((i) => i.id),
        status: state.status,
      });
      return state;
    },
    { initialProps: { enabled: initialEnabled } },
  );
  return { ...hook, renders };
}

function idsOf(state: PassportRedemptionsState): string[] {
  return state.items.map((i) => i.id);
}

describe("usePassportRedemptions — PASSPORT-HISTORY-REDEMPTIONS-01", () => {
  beforeEach(() => {
    mocks.listPassportRedemptions.mockReset();
    mocks.user = { id: "citoyen-a" };
  });
  afterEach(() => cleanup());

  it("ne fait aucun appel quand il est désactivé", () => {
    const { result } = renderHook(() => usePassportRedemptions(false));
    expect(result.current.status).toBe("idle");
    expect(mocks.listPassportRedemptions).not.toHaveBeenCalled();
  });

  it("ne fait aucun appel sans citoyen authentifié", () => {
    mocks.user = null;
    const { result } = renderHook(() => usePassportRedemptions(true));
    expect(result.current.status).toBe("idle");
    expect(mocks.listPassportRedemptions).not.toHaveBeenCalled();
  });

  it("passe par « loading » avant « ready », première page sans curseur", async () => {
    const first = deferred();
    mocks.listPassportRedemptions.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => usePassportRedemptions(true));

    await waitFor(() => expect(result.current.status).toBe("loading"));
    expect(result.current.items).toEqual([]);
    expect(mocks.listPassportRedemptions).toHaveBeenCalledWith({ limit: 10 });

    await act(async () => first.resolve(page([item("a")], null)));
    expect(result.current.status).toBe("ready");
    expect(idsOf(result.current)).toEqual(["a"]);
    expect(result.current.hasMore).toBe(false);
  });

  it("une liste vide est un état prêt, pas une erreur", async () => {
    mocks.listPassportRedemptions.mockResolvedValueOnce(page([], null));
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.items).toEqual([]);
  });

  it("une erreur n'est jamais une liste vide, puis « Réessayer » recharge", async () => {
    mocks.listPassportRedemptions.mockRejectedValueOnce(new Error("réseau"));
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.status).toBe("error"));

    mocks.listPassportRedemptions.mockResolvedValueOnce(page([item("a")], null));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(idsOf(result.current)).toEqual(["a"]);
  });

  it("charge la suite avec le curseur reçu, ajoute sans dupliquer, s'arrête au dernier curseur", async () => {
    mocks.listPassportRedemptions
      .mockResolvedValueOnce(page([item("a"), item("b")], "c1"))
      .mockResolvedValueOnce(page([item("b"), item("c"), item("d", null)], null));
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.hasMore).toBe(false));
    expect(mocks.listPassportRedemptions).toHaveBeenLastCalledWith({ limit: 10, cursor: "c1" });
    expect(idsOf(result.current)).toEqual(["a", "b", "c", "d"]);
    expect(result.current.isLoadingMore).toBe(false);

    act(() => result.current.loadMore());
    expect(mocks.listPassportRedemptions).toHaveBeenCalledTimes(2);
  });

  it("deux « Afficher plus » dans le même rendu ne lancent qu'une requête", async () => {
    const more = deferred();
    mocks.listPassportRedemptions
      .mockResolvedValueOnce(page([item("a")], "c1"))
      .mockReturnValueOnce(more.promise);
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    act(() => {
      result.current.loadMore();
      result.current.loadMore();
    });
    expect(mocks.listPassportRedemptions).toHaveBeenCalledTimes(2);
    await act(async () => more.resolve(page([item("b")], null)));
    expect(idsOf(result.current)).toEqual(["a", "b"]);
  });

  it("un échec de la suite garde les lignes affichées et permet de réessayer", async () => {
    mocks.listPassportRedemptions
      .mockResolvedValueOnce(page([item("a")], "c1"))
      .mockRejectedValueOnce(new Error("réseau"))
      .mockResolvedValueOnce(page([item("b")], null));
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.loadMoreFailed).toBe(true));
    expect(result.current.status).toBe("ready");
    expect(idsOf(result.current)).toEqual(["a"]);
    expect(result.current.hasMore).toBe(true);

    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.hasMore).toBe(false));
    expect(mocks.listPassportRedemptions).toHaveBeenLastCalledWith({ limit: 10, cursor: "c1" });
    expect(result.current.loadMoreFailed).toBe(false);
    expect(idsOf(result.current)).toEqual(["a", "b"]);
  });

  it("ignore une réponse de suite arrivée après un rechargement", async () => {
    const more = deferred();
    mocks.listPassportRedemptions
      .mockResolvedValueOnce(page([item("a")], "c1"))
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce(page([item("z")], null));
    const { result } = renderHook(() => usePassportRedemptions(true));
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    act(() => result.current.loadMore());
    act(() => result.current.reload());
    await waitFor(() => expect(idsOf(result.current)).toEqual(["z"]));
    await act(async () => more.resolve(page([item("old")], null)));
    expect(idsOf(result.current)).toEqual(["z"]);
  });

  describe("cycle de session — réponses retardées", () => {
    it("première page puis désactivation : la réponse tardive n'alimente rien", async () => {
      const first = deferred();
      mocks.listPassportRedemptions.mockReturnValueOnce(first.promise);
      const { result, rerender, renders } = renderLogged(true);
      await waitFor(() => expect(result.current.status).toBe("loading"));

      rerender({ enabled: false });
      expect(result.current.status).toBe("idle");
      expect(result.current.items).toEqual([]);

      await act(async () => first.resolve(page([item("a1"), item("a2")], "c1")));
      expect(result.current.status).toBe("idle");
      expect(result.current.items).toEqual([]);
      expect(result.current.hasMore).toBe(false);
      expect(renders.filter((r) => !r.enabled).every((r) => r.ids.length === 0)).toBe(true);

      // loadMore refusé hors contexte : aucun appel supplémentaire.
      act(() => result.current.loadMore());
      expect(mocks.listPassportRedemptions).toHaveBeenCalledTimes(1);
    });

    it("page suivante puis désactivation : lignes, curseur et pagination effacés", async () => {
      const more = deferred();
      mocks.listPassportRedemptions
        .mockResolvedValueOnce(page([item("a1")], "c-a"))
        .mockReturnValueOnce(more.promise);
      const { result, rerender, renders } = renderLogged(true);
      await waitFor(() => expect(result.current.hasMore).toBe(true));

      act(() => result.current.loadMore());
      expect(result.current.isLoadingMore).toBe(true);

      rerender({ enabled: false });
      expect(result.current).toMatchObject({
        status: "idle",
        items: [],
        hasMore: false,
        isLoadingMore: false,
        loadMoreFailed: false,
      });

      await act(async () => more.resolve(page([item("a2")], "c-a2")));
      expect(result.current.items).toEqual([]);
      expect(result.current.hasMore).toBe(false);
      expect(renders.filter((r) => !r.enabled).every((r) => r.ids.length === 0)).toBe(true);

      // Réactivation : repart d'une première page SANS curseur, rien de l'ancien état.
      mocks.listPassportRedemptions.mockResolvedValueOnce(page([item("a9")], null));
      rerender({ enabled: true });
      await waitFor(() => expect(result.current.status).toBe("ready"));
      expect(mocks.listPassportRedemptions).toHaveBeenLastCalledWith({ limit: 10 });
      expect(idsOf(result.current)).toEqual(["a9"]);
    });

    it("changement A → B avec la même instance API : aucune réponse de A dans l'état de B", async () => {
      const aMore = deferred();
      const bFirst = deferred();
      mocks.listPassportRedemptions
        .mockResolvedValueOnce(page([item("a1"), item("a2")], "c-a"))
        .mockReturnValueOnce(aMore.promise)
        .mockReturnValueOnce(bFirst.promise);
      const { result, rerender, renders } = renderLogged(true);
      await waitFor(() => expect(idsOf(result.current)).toEqual(["a1", "a2"]));
      act(() => result.current.loadMore()); // suite de A en vol

      mocks.user = { id: "citoyen-b" };
      rerender({ enabled: true });
      // Dès le rendu de transition : rien de A.
      expect(result.current.items).toEqual([]);
      expect(result.current.hasMore).toBe(false);
      await waitFor(() => expect(result.current.status).toBe("loading"));
      expect(mocks.listPassportRedemptions).toHaveBeenLastCalledWith({ limit: 10 });

      // La suite de A arrive pendant que B charge : ignorée.
      await act(async () => aMore.resolve(page([item("a3")], "c-a3")));
      expect(result.current.items).toEqual([]);
      expect(result.current.status).toBe("loading");

      await act(async () => bFirst.resolve(page([item("b1")], null)));
      expect(idsOf(result.current)).toEqual(["b1"]);
      expect(result.current.hasMore).toBe(false);

      const aIds = new Set(["a1", "a2", "a3"]);
      const bRenders = renders.filter((r) => r.user === "citoyen-b");
      expect(bRenders.length).toBeGreaterThan(0);
      expect(bRenders.every((r) => r.ids.every((id) => !aIds.has(id)))).toBe(true);
    });

    it("changement A → B pendant la PREMIÈRE page de A : la réponse tardive de A est ignorée", async () => {
      const aFirst = deferred();
      const bFirst = deferred();
      mocks.listPassportRedemptions
        .mockReturnValueOnce(aFirst.promise)
        .mockReturnValueOnce(bFirst.promise);
      const { result, rerender, renders } = renderLogged(true);
      await waitFor(() => expect(result.current.status).toBe("loading"));

      mocks.user = { id: "citoyen-b" };
      rerender({ enabled: true });
      await act(async () => aFirst.resolve(page([item("a1")], "c-a")));
      expect(result.current.items).toEqual([]);
      expect(result.current.status).toBe("loading");

      await act(async () => bFirst.resolve(page([item("b1")], null)));
      expect(idsOf(result.current)).toEqual(["b1"]);
      expect(renders.filter((r) => r.user === "citoyen-b").some((r) => r.ids.includes("a1"))).toBe(false);
    });

    it("démontage pendant une requête : aucune mise à jour ni erreur après coup", async () => {
      const first = deferred();
      mocks.listPassportRedemptions.mockReturnValueOnce(first.promise);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { result, unmount, renders } = renderLogged(true);
      await waitFor(() => expect(result.current.status).toBe("loading"));
      const rendersBefore = renders.length;

      unmount();
      await act(async () => first.resolve(page([item("a1")], "c-a")));

      expect(renders.length).toBe(rendersBefore);
      expect(consoleError).not.toHaveBeenCalled();
      expect(mocks.listPassportRedemptions).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
    });

    it("déconnexion (user → null) : contexte effacé, loadMore et reload refusés", async () => {
      mocks.listPassportRedemptions.mockResolvedValueOnce(page([item("a1")], "c-a"));
      const { result, rerender } = renderLogged(true);
      await waitFor(() => expect(result.current.hasMore).toBe(true));

      mocks.user = null;
      rerender({ enabled: true });
      expect(result.current).toMatchObject({ status: "idle", items: [], hasMore: false });
      act(() => {
        result.current.loadMore();
        result.current.reload();
      });
      expect(mocks.listPassportRedemptions).toHaveBeenCalledTimes(1);
    });
  });
});
