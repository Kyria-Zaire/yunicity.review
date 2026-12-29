import { describe, expect, it, vi } from "vitest";

import { AuthError } from "./auth-errors";
import { RefreshManager } from "./refresh-manager";

describe("RefreshManager", () => {
  it("deduplicates concurrent refresh calls", async () => {
    const manager = new RefreshManager(2);
    const refreshFn = vi.fn().mockResolvedValue("token-a");

    const [first, second] = await Promise.all([
      manager.refresh(refreshFn),
      manager.refresh(refreshFn),
    ]);

    expect(first).toBe("token-a");
    expect(second).toBe("token-a");
    expect(refreshFn).toHaveBeenCalledTimes(1);
  });

  it("stops after max refresh attempts", async () => {
    const manager = new RefreshManager(1);
    const refreshFn = vi.fn().mockRejectedValue(new AuthError("INVALID_REFRESH_TOKEN", "x", 401));

    await expect(manager.refresh(refreshFn)).rejects.toMatchObject({ code: "INVALID_REFRESH_TOKEN" });
    await expect(manager.refresh(refreshFn)).rejects.toMatchObject({ code: "REFRESH_LIMIT" });
  });

  it("C4 an old refresh ending after reset neither clears the newer in-flight refresh nor resets attempts", async () => {
    const manager = new RefreshManager(1);
    let releaseOld: (token: string) => void = () => undefined;
    const old = manager.refresh(() => new Promise<string>((resolve) => { releaseOld = resolve; }));
    manager.reset();
    let releaseNew: (token: string) => void = () => undefined;
    const newer = manager.refresh(() => new Promise<string>((resolve) => { releaseNew = resolve; }));

    releaseOld("ancien");
    await old;
    // Le refresh plus récent est toujours celui en cours (l'ancien ne l'a pas effacé).
    const stillPending = manager.pending();
    expect(stillPending).not.toBeNull();

    releaseNew("nouveau");
    await expect(stillPending).resolves.toBe("nouveau");
    await expect(newer).resolves.toBe("nouveau");
    expect(manager.pending()).toBeNull();
    // L'ancien succès n'a pas remis le compteur à zéro au profit d'une tentative supplémentaire :
    // seul le succès courant l'a fait, donc un nouveau refresh est permis.
    await expect(manager.refresh(async () => "suivant")).resolves.toBe("suivant");
  });

  it("C4 tells a refresh function whether it is still the current one", async () => {
    const manager = new RefreshManager(2);
    let isCurrent: () => boolean = () => true;
    let release: (token: string) => void = () => undefined;
    const pending = manager.refresh((current) => {
      isCurrent = current;
      return new Promise<string>((resolve) => { release = resolve; });
    });
    expect(isCurrent()).toBe(true);

    manager.reset();

    expect(isCurrent()).toBe(false);
    release("ancien");
    await pending;
  });

  it("resets attempt counter after success", async () => {
    const manager = new RefreshManager(2);
    const refreshFn = vi
      .fn()
      .mockRejectedValueOnce(new AuthError("INVALID_REFRESH_TOKEN", "x", 401))
      .mockResolvedValueOnce("ok");

    await expect(manager.refresh(refreshFn)).rejects.toBeInstanceOf(AuthError);
    await expect(manager.refresh(refreshFn)).resolves.toBe("ok");
  });
});
