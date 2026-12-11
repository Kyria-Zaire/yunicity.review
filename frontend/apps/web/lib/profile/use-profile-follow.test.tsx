// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ProfileFollowState } from "@yunicity/types";
import { AuthError } from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProfileFollow: vi.fn(),
  followProfile: vi.fn(),
  unfollowProfile: vi.fn(),
  user: { id: "citoyen-a" } as { id: string } | null,
  isLoading: false,
}));
// Instance UNIQUE, comme le vrai fournisseur : identique avant et après un changement de compte.
const api = {
  getProfileFollow: mocks.getProfileFollow,
  followProfile: mocks.followProfile,
  unfollowProfile: mocks.unfollowProfile,
};

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ yunicityApi: api, user: mocks.user, isLoading: mocks.isLoading }),
}));

import { useProfileFollow } from "@/hooks/use-profile-follow";

type Deferred = {
  promise: Promise<ProfileFollowState>;
  resolve: (value: ProfileFollowState) => void;
  reject: (error: Error) => void;
};

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<ProfileFollowState>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = (following: boolean): ProfileFollowState => ({ following });

function render(username = "citoyen_c") {
  return renderHook(({ name }: { name: string }) => useProfileFollow(name), {
    initialProps: { name: username },
  });
}

describe("useProfileFollow — CITIZEN-FOLLOW-01", () => {
  beforeEach(() => {
    mocks.getProfileFollow.mockReset();
    mocks.followProfile.mockReset();
    mocks.unfollowProfile.mockReset();
    mocks.user = { id: "citoyen-a" };
    mocks.isLoading = false;
  });
  afterEach(() => cleanup());

  it("sans session : aucun appel, lien de connexion avec retour au profil", () => {
    mocks.user = null;
    const { result } = render();
    expect(result.current.status).toBe("anonymous");
    expect(result.current.loginHref).toBe("/login?next=%2Fprofile%2Fcitoyen_c");
    expect(mocks.getProfileFollow).not.toHaveBeenCalled();
  });

  it("profil pas encore chargé (pseudonyme absent) : aucun appel", () => {
    const { result } = renderHook(() => useProfileFollow(null));
    expect(result.current.status).toBe("loading");
    expect(mocks.getProfileFollow).not.toHaveBeenCalled();
  });

  it("session en cours d'amorçage : ni appel ni bouton actif", () => {
    mocks.user = null;
    mocks.isLoading = true;
    const { result } = render();
    expect(result.current.status).toBe("auth-pending");
    expect(mocks.getProfileFollow).not.toHaveBeenCalled();
  });

  it("lit l'état puis suit ; un double clic n'envoie qu'une requête", async () => {
    mocks.getProfileFollow.mockResolvedValue(state(false));
    const put = deferred();
    mocks.followProfile.mockReturnValue(put.promise);
    const { result } = render();
    expect(result.current.status).toBe("loading");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.following).toBe(false);

    act(() => {
      result.current.toggle();
      result.current.toggle();
    });
    expect(result.current.pending).toBe(true);
    act(() => result.current.toggle());
    expect(mocks.followProfile).toHaveBeenCalledTimes(1);
    expect(mocks.followProfile).toHaveBeenCalledWith("citoyen_c");

    await act(async () => put.resolve(state(true)));
    expect(result.current.following).toBe(true);
    expect(result.current.pending).toBe(false);
    expect(mocks.unfollowProfile).not.toHaveBeenCalled();
  });

  it("ne plus suivre appelle DELETE", async () => {
    mocks.getProfileFollow.mockResolvedValue(state(true));
    mocks.unfollowProfile.mockResolvedValue(state(false));
    const { result } = render();
    await waitFor(() => expect(result.current.following).toBe(true));
    await act(async () => result.current.toggle());
    await waitFor(() => expect(result.current.following).toBe(false));
    expect(mocks.unfollowProfile).toHaveBeenCalledTimes(1);
    expect(mocks.followProfile).not.toHaveBeenCalled();
  });

  it("limite d'actions : message dédié, état relu au serveur", async () => {
    mocks.getProfileFollow.mockResolvedValueOnce(state(false)).mockResolvedValueOnce(state(false));
    mocks.followProfile.mockRejectedValue(new AuthError("RATE_LIMITED", "Trop", 429));
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.toggle());
    await waitFor(() => expect(mocks.getProfileFollow).toHaveBeenCalledTimes(2));
    expect(result.current.actionError).toBe("rate-limited");
    expect(result.current.following).toBe(false);
    expect(result.current.status).toBe("ready");
  });

  it("échec d'action : la relecture serveur fait foi (réponse perdue mais action appliquée)", async () => {
    mocks.getProfileFollow.mockResolvedValueOnce(state(false)).mockResolvedValueOnce(state(true));
    mocks.followProfile.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.toggle());
    await waitFor(() => expect(result.current.following).toBe(true));
    expect(result.current.actionError).toBe("generic");
  });

  it("échec d'action puis échec de relecture : état inconnu → erreur et « Réessayer »", async () => {
    mocks.getProfileFollow
      .mockResolvedValueOnce(state(false))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(state(true));
    mocks.followProfile.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await act(async () => result.current.toggle());
    await waitFor(() => expect(result.current.status).toBe("error"));

    await act(async () => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.following).toBe(true);
  });

  it("son propre profil (422 FOLLOW_SELF) : état « self »", async () => {
    mocks.getProfileFollow.mockRejectedValue(
      new AuthError("FOLLOW_SELF", "Vous ne pouvez pas vous suivre vous-même.", 422),
    );
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe("self"));
    act(() => result.current.toggle());
    expect(mocks.followProfile).not.toHaveBeenCalled();
  });

  it("erreur de lecture : « Réessayer » relit l'état", async () => {
    mocks.getProfileFollow
      .mockRejectedValueOnce(new AuthError("INTERNAL", "Erreur", 500))
      .mockResolvedValueOnce(state(true));
    const { result } = render();
    await waitFor(() => expect(result.current.status).toBe("error"));
    act(() => result.current.toggle());
    expect(mocks.followProfile).not.toHaveBeenCalled();
    await act(async () => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.following).toBe(true);
  });

  it("changement de compte : la réponse de l'ancien compte est ignorée", async () => {
    const forA = deferred();
    mocks.getProfileFollow.mockReturnValueOnce(forA.promise).mockResolvedValueOnce(state(false));
    const { result, rerender } = render();
    expect(result.current.status).toBe("loading");

    mocks.user = { id: "citoyen-b" };
    rerender({ name: "citoyen_c" });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.following).toBe(false);

    await act(async () => forA.resolve(state(true)));
    expect(result.current.following).toBe(false);
  });

  it("changement de profil pendant une action : la réponse de l'ancien profil est ignorée", async () => {
    mocks.getProfileFollow.mockResolvedValueOnce(state(false)).mockResolvedValueOnce(state(false));
    const put = deferred();
    mocks.followProfile.mockReturnValue(put.promise);
    const { result, rerender } = render("citoyen_c");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    act(() => result.current.toggle());
    expect(result.current.pending).toBe(true);

    rerender({ name: "citoyen_d" });
    await waitFor(() => expect(mocks.getProfileFollow).toHaveBeenLastCalledWith("citoyen_d"));
    await waitFor(() => expect(result.current.status).toBe("ready"));

    await act(async () => put.resolve(state(true)));
    expect(result.current.following).toBe(false);
    expect(result.current.pending).toBe(false);
  });

  it("déconnexion : l'état du compte précédent disparaît", async () => {
    mocks.getProfileFollow.mockResolvedValue(state(true));
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.following).toBe(true));
    mocks.user = null;
    rerender({ name: "citoyen_c" });
    expect(result.current.status).toBe("anonymous");
    expect(result.current.following).toBe(false);
  });
});
