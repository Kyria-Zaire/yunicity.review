// @vitest-environment jsdom

/**
 * PASSPORT-STAMPS-STATES-01 — états et cycle de session de `usePassportStamps`.
 *
 * Exigences (GO de Kyria, 05/12) : absence de réponse ≠ réponse réussie vide ; dernière
 * réponse réussie conservée lors d'une actualisation, avertissement si elle échoue ;
 * données effacées immédiatement au changement de compte ou à la désactivation ; réponses
 * anciennes ignorées ; aucun double déclenchement ; aucune erreur serveur brute exposée.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PassportStamp, PassportStampListResponse } from "@yunicity/types";
import { AuthError } from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPassportStamps: vi.fn(),
  user: { id: "citoyen-a" } as { id: string } | null,
}));
// Instance UNIQUE, comme le vrai fournisseur : identique avant et après un changement de citoyen.
const api = { listPassportStamps: mocks.listPassportStamps };

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ yunicityApi: api, user: mocks.user }),
}));

import { usePassportStamps, type PassportStampsState } from "@/hooks/use-passport-stamps";

function stamp(id: string): PassportStamp {
  return {
    id,
    kind: "visit",
    passport_id: "passport-fictif",
    organization_id: "organisation-fictive",
    stamp_source: "organization",
    stamped_at: "2026-11-20T10:00:00Z",
    organization: { id: "organisation-fictive", slug: "comptoir", name: "Comptoir fictif", city: "Reims", logo_url: null },
  };
}

function list(...ids: string[]): PassportStampListResponse {
  return { items: ids.map(stamp), total: ids.length };
}

type Deferred = {
  promise: Promise<PassportStampListResponse>;
  resolve: (value: PassportStampListResponse) => void;
  reject: (error: Error) => void;
};

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<PassportStampListResponse>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Journal de CHAQUE rendu : citoyen courant, activation, statut, identifiants exposés. */
function renderLogged(initialEnabled: boolean) {
  const renders: { user: string | null; enabled: boolean; status: string; ids: string[] }[] = [];
  const hook = renderHook(
    ({ enabled }: { enabled: boolean }) => {
      const state = usePassportStamps(enabled);
      renders.push({
        user: mocks.user?.id ?? null,
        enabled,
        status: state.status,
        ids: state.items.map((s) => s.id),
      });
      return state;
    },
    { initialProps: { enabled: initialEnabled } },
  );
  return { ...hook, renders };
}

function ids(state: PassportStampsState): string[] {
  return state.items.map((s) => s.id);
}

describe("usePassportStamps — PASSPORT-STAMPS-STATES-01", () => {
  beforeEach(() => {
    mocks.listPassportStamps.mockReset();
    mocks.user = { id: "citoyen-a" };
  });
  afterEach(() => cleanup());

  it("désactivé ou sans citoyen : « idle », aucun appel", () => {
    const disabled = renderHook(() => usePassportStamps(false));
    expect(disabled.result.current.status).toBe("idle");
    mocks.user = null;
    const anonymous = renderHook(() => usePassportStamps(true));
    expect(anonymous.result.current.status).toBe("idle");
    expect(mocks.listPassportStamps).not.toHaveBeenCalled();
  });

  it("aucun rendu « ready » avant la réponse : idle puis loading, jamais un vide", async () => {
    const first = deferred();
    mocks.listPassportStamps.mockReturnValueOnce(first.promise);
    const { result, renders } = renderLogged(true);
    expect(["idle", "loading"]).toContain(renders[0]!.status);
    await waitFor(() => expect(result.current.status).toBe("loading"));
    expect(renders.every((r) => r.status !== "ready")).toBe(true);
    await act(async () => first.resolve(list("s1")));
    expect(result.current.status).toBe("ready");
    expect(ids(result.current)).toEqual(["s1"]);
  });

  it("réponse réussie vide : « ready » sans élément (distincte de l'absence de réponse)", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list());
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.items).toEqual([]);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("échec sans donnée connue : « error », aucun élément, aucun texte serveur exposé", async () => {
    mocks.listPassportStamps.mockRejectedValueOnce(
      new AuthError("INTERNAL", "Traceback (most recent call last): secret", 500),
    );
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.items).toEqual([]);
    expect(JSON.stringify(Object.values(result.current))).not.toContain("Traceback");
  });

  it("401 remonté au hook : erreur générique, aucun message serveur", async () => {
    mocks.listPassportStamps.mockRejectedValueOnce(new AuthError("UNAUTHORIZED", "Jeton invalide (serveur)", 401));
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(JSON.stringify(Object.values(result.current))).not.toContain("Jeton invalide");
  });

  it("« Réessayer » depuis l'erreur : loading puis ready", async () => {
    const retry = deferred();
    mocks.listPassportStamps.mockRejectedValueOnce(new Error("réseau")).mockReturnValueOnce(retry.promise);
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("error"));
    act(() => result.current.reload());
    expect(result.current.status).toBe("loading");
    await act(async () => retry.resolve(list("s1")));
    expect(result.current.status).toBe("ready");
    expect(ids(result.current)).toEqual(["s1"]);
  });

  it("« Réessayer » échoué sans donnée connue : reste « error », jamais vide", async () => {
    mocks.listPassportStamps.mockRejectedValueOnce(new Error("réseau")).mockRejectedValueOnce(new Error("réseau"));
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("error"));
    await act(async () => result.current.reload());
    await waitFor(() => expect(mocks.listPassportStamps).toHaveBeenCalledTimes(2));
    expect(result.current.status).toBe("error");
    expect(result.current.items).toEqual([]);
  });

  it("actualisation avec données connues : conservées pendant l'appel, remplacées au succès", async () => {
    const refresh = deferred();
    mocks.listPassportStamps.mockResolvedValueOnce(list("s1")).mockReturnValueOnce(refresh.promise);
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => result.current.reload());
    expect(result.current.status).toBe("ready");
    expect(result.current.isRefreshing).toBe(true);
    expect(ids(result.current)).toEqual(["s1"]);
    await act(async () => refresh.resolve(list("s2", "s3")));
    expect(ids(result.current)).toEqual(["s2", "s3"]);
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.refreshFailed).toBe(false);
  });

  it("actualisation échouée : dernière réponse réussie conservée + avertissement", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list("s1")).mockRejectedValueOnce(new Error("réseau"));
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.reload());
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.status).toBe("ready");
    expect(ids(result.current)).toEqual(["s1"]);
    expect(result.current.isRefreshing).toBe(false);
  });

  it("actualisation échouée après une réponse réussie VIDE : vide conservé + avertissement", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list()).mockRejectedValueOnce(new Error("réseau"));
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.reload());
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.status).toBe("ready");
    expect(result.current.items).toEqual([]);
  });

  it("nouvelle actualisation réussie : avertissement effacé", async () => {
    mocks.listPassportStamps
      .mockResolvedValueOnce(list("s1"))
      .mockRejectedValueOnce(new Error("réseau"))
      .mockResolvedValueOnce(list("s4"));
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.reload());
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    await act(async () => result.current.reload());
    await waitFor(() => expect(ids(result.current)).toEqual(["s4"]));
    expect(result.current.refreshFailed).toBe(false);
  });

  it("double déclenchement : un seul appel pendant le chargement initial et pendant une actualisation", async () => {
    const first = deferred();
    const refresh = deferred();
    mocks.listPassportStamps.mockReturnValueOnce(first.promise).mockReturnValueOnce(refresh.promise);
    const { result } = renderHook(() => usePassportStamps(true));
    await waitFor(() => expect(result.current.status).toBe("loading"));
    act(() => {
      result.current.reload();
      result.current.reload();
    });
    expect(mocks.listPassportStamps).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(list("s1")));
    act(() => {
      result.current.reload();
      result.current.reload();
    });
    expect(mocks.listPassportStamps).toHaveBeenCalledTimes(2);
    await act(async () => refresh.resolve(list("s1")));
  });

  it("changement de compte A → B : données de A jamais rendues pour B, nouvelle lecture", async () => {
    const forB = deferred();
    mocks.listPassportStamps.mockResolvedValueOnce(list("a1")).mockReturnValueOnce(forB.promise);
    const { result, rerender, renders } = renderLogged(true);
    await waitFor(() => expect(ids(result.current)).toEqual(["a1"]));
    mocks.user = { id: "citoyen-b" };
    rerender({ enabled: true });
    expect(result.current.status).not.toBe("ready");
    expect(result.current.items).toEqual([]);
    await act(async () => forB.resolve(list("b1")));
    expect(ids(result.current)).toEqual(["b1"]);
    expect(mocks.listPassportStamps).toHaveBeenCalledTimes(2);
    const leaked = renders.filter((r) => r.user === "citoyen-b" && r.ids.includes("a1"));
    expect(leaked).toEqual([]);
  });

  it("réponse de A arrivant après le passage à B : ignorée", async () => {
    const forA = deferred();
    const forB = deferred();
    mocks.listPassportStamps.mockReturnValueOnce(forA.promise).mockReturnValueOnce(forB.promise);
    const { result, rerender, renders } = renderLogged(true);
    await waitFor(() => expect(result.current.status).toBe("loading"));
    mocks.user = { id: "citoyen-b" };
    rerender({ enabled: true });
    await act(async () => forB.resolve(list("b1")));
    await act(async () => forA.resolve(list("a1")));
    expect(ids(result.current)).toEqual(["b1"]);
    expect(renders.some((r) => r.ids.includes("a1"))).toBe(false);
  });

  it("échec tardif de A après le passage à B : n'affecte pas B", async () => {
    const forA = deferred();
    mocks.listPassportStamps.mockReturnValueOnce(forA.promise).mockResolvedValueOnce(list("b1"));
    const { result, rerender } = renderLogged(true);
    await waitFor(() => expect(result.current.status).toBe("loading"));
    mocks.user = { id: "citoyen-b" };
    rerender({ enabled: true });
    await waitFor(() => expect(ids(result.current)).toEqual(["b1"]));
    await act(async () => forA.reject(new Error("réseau")));
    expect(result.current.status).toBe("ready");
    expect(result.current.refreshFailed).toBe(false);
  });

  it("désactivation : données effacées dès le rendu suivant, réponse en vol ignorée", async () => {
    const refresh = deferred();
    mocks.listPassportStamps.mockResolvedValueOnce(list("a1")).mockReturnValueOnce(refresh.promise);
    const { result, rerender } = renderLogged(true);
    await waitFor(() => expect(ids(result.current)).toEqual(["a1"]));
    act(() => result.current.reload());
    rerender({ enabled: false });
    expect(result.current.status).toBe("idle");
    expect(result.current.items).toEqual([]);
    await act(async () => refresh.resolve(list("a2")));
    expect(result.current.status).toBe("idle");
    expect(result.current.items).toEqual([]);
  });

  it("réactivation après désactivation : nouvelle lecture, pas de reprise des anciennes données", async () => {
    const again = deferred();
    mocks.listPassportStamps.mockResolvedValueOnce(list("a1")).mockReturnValueOnce(again.promise);
    const { result, rerender } = renderLogged(true);
    await waitFor(() => expect(ids(result.current)).toEqual(["a1"]));
    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(result.current.items).toEqual([]);
    expect(result.current.status).not.toBe("ready");
    await act(async () => again.resolve(list("a3")));
    expect(ids(result.current)).toEqual(["a3"]);
  });

  it("démontage pendant la requête : aucune mise à jour ensuite", async () => {
    const first = deferred();
    mocks.listPassportStamps.mockReturnValueOnce(first.promise);
    const { result, unmount, renders } = renderLogged(true);
    await waitFor(() => expect(result.current.status).toBe("loading"));
    const before = renders.length;
    unmount();
    await act(async () => first.resolve(list("s1")));
    expect(renders.length).toBe(before);
  });

  it("« reload » sans contexte valable : aucun appel", () => {
    const { result } = renderHook(() => usePassportStamps(false));
    act(() => result.current.reload());
    expect(mocks.listPassportStamps).not.toHaveBeenCalled();
  });
});
