// @vitest-environment jsdom

/**
 * PASSPORT-STAMPS-STATES-01 — page `/passport` montée (les deux copies du panneau :
 * variante medium, rendue sous 1024 px y compris en mobile, et rail desktop ≥ 1024 px).
 *
 * jsdom n'applique pas les portillons CSS : les deux copies sont présentes, ce qui permet
 * de vérifier qu'elles partagent UN SEUL chargement et le même état. Les captures par
 * largeur sont faites en navigateur.
 */
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { PassportStampListResponse } from "@yunicity/types";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = "2026-12-04T12:00:00Z";

const mocks = vi.hoisted(() => ({
  listPassportStamps: vi.fn(),
  user: { id: "citoyen-a", full_name: "Camille Fictive" } as { id: string; full_name: string } | null,
}));
const api = { listPassportStamps: mocks.listPassportStamps };

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ yunicityApi: api, user: mocks.user }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/passport",
  useSearchParams: () => new URLSearchParams(),
}));
// En-tête mobile : chrome de navigation (fournisseur global requis), hors sujet ici.
vi.mock("@/components/passport/mobile", () => ({
  PassportMobileHeader: () => null,
}));
vi.mock("@/components/passport/passport-app-shell", () => ({
  PassportAppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/hooks/use-passport-me", () => ({
  usePassportMe: () => ({
    overview: {
      summary: { passport_tier: "basic", reputation: 0, wallet_balance: 0, earned_badges: 0, active_challenges: 0, claimable_rewards: 0 },
      passport: { status: "active", created_at: NOW },
      wallet: { balance: 0, lifetime_earned: 0, lifetime_spent: 0 },
      reputation: { total_points: 0 },
    },
    badges: { earned: [], locked: [] },
    challenges: { active: [], completed: [], claimable: [] },
    profile: { username: "camille.fictive", display_name: "Camille Fictive", city: "Reims", has_active_passport: true },
    error: null,
    isLoading: false,
    needsActivation: false,
    isSessionExpired: false,
    isActivating: false,
    claimError: null,
    claimSuccess: null,
    reload: vi.fn(),
    activate: vi.fn(),
    clearClaimFeedback: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-passport-offers", () => ({
  usePassportOffers: () => ({ offers: [], isLoading: false, message: null }),
}));
vi.mock("@/hooks/use-passport-redemptions", () => ({
  usePassportRedemptions: () => ({
    status: "ready", items: [], hasMore: false, isLoadingMore: false, loadMoreFailed: false, reload: vi.fn(), loadMore: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-passport-mobile-extras", () => ({
  usePassportMobileExtras: () => ({ passportMe: null, qrPayload: null, isLoading: false }),
}));
vi.mock("@/hooks/use-passport-desktop-extras", () => ({
  usePassportDesktopExtras: () => ({ partners: [] }),
}));
vi.mock("@/hooks/use-passport-qr-image", () => ({
  usePassportQrImage: () => ({ dataUrl: null, isLoading: false, error: null }),
}));

import { PassportPage } from "@/components/passport/passport-page";

const EMPTY_TEXT = "Vos actions validées apparaîtront ici.";

function list(...ids: string[]): PassportStampListResponse {
  return {
    items: ids.map((id) => ({
      id,
      kind: "visit",
      stamped_at: "2026-11-20T10:00:00Z",
      organization: { id: "org", slug: "comptoir", name: `Comptoir ${id}`, city: "Reims", logo_url: null },
    })),
    total: ids.length,
  };
}

type Deferred = { promise: Promise<PassportStampListResponse>; resolve: (v: PassportStampListResponse) => void; reject: (e: Error) => void };
function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<PassportStampListResponse>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function panels(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("[data-passport-anchor='passport-desktop-history']")];
}

function panelStates(container: HTMLElement): (string | null)[] {
  return panels(container).map(
    (p) => p.querySelector("[data-passport-activity-state]")?.getAttribute("data-passport-activity-state") ?? null,
  );
}

function discoverStep(container: HTMLElement): HTMLElement {
  const link = [...container.querySelectorAll<HTMLElement>("a")].find((a) =>
    a.textContent?.includes("Découvrir un lieu partenaire"),
  );
  if (!link) throw new Error("étape « Découvrir un lieu partenaire » introuvable");
  return link;
}

describe("page Passport — PASSPORT-STAMPS-STATES-01", () => {
  beforeEach(() => {
    mocks.listPassportStamps.mockReset();
    mocks.user = { id: "citoyen-a", full_name: "Camille Fictive" };
  });
  afterEach(() => cleanup());

  it("deux copies montées (medium + rail), un seul chargement partagé", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list("s1"));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(panelStates(container)).toEqual(["success", "success"]));
    expect(panels(container)).toHaveLength(2);
    expect(mocks.listPassportStamps).toHaveBeenCalledTimes(1);
  });

  it("chargement : les deux copies en chargement, étape neutre, aucun message vide", async () => {
    mocks.listPassportStamps.mockReturnValueOnce(deferred().promise);
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(mocks.listPassportStamps).toHaveBeenCalledTimes(1));
    expect(panelStates(container)).toEqual(["loading", "loading"]);
    expect(container.textContent).not.toContain(EMPTY_TEXT);
    const step = discoverStep(container).textContent ?? "";
    expect(step).not.toContain("À faire");
    expect(step).not.toContain("Validé");
  });

  it("erreur : les deux copies en erreur, étape neutre, « Réessayer » d'une copie = un seul appel", async () => {
    const retry = deferred();
    mocks.listPassportStamps.mockRejectedValueOnce(new Error("réseau")).mockReturnValueOnce(retry.promise);
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(panelStates(container)).toEqual(["error", "error"]));
    expect(container.textContent).not.toContain(EMPTY_TEXT);
    expect(discoverStep(container).textContent).not.toMatch(/À faire|Validé/);

    const [medium, rail] = panels(container);
    fireEvent.click(within(medium!).getByRole("button", { name: "Réessayer" }));
    // Second clic, sur l'autre copie, pendant la requête : ignoré.
    const railRetry = within(rail!).queryByRole("button", { name: "Réessayer" });
    if (railRetry) fireEvent.click(railRetry);
    expect(mocks.listPassportStamps).toHaveBeenCalledTimes(2);
    await act(async () => retry.resolve(list("s1")));
    expect(panelStates(container)).toEqual(["success", "success"]);
  });

  it("réponse réussie vide : message vide, étape « À faire »", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list());
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(panelStates(container)).toEqual(["empty", "empty"]));
    expect(discoverStep(container).textContent).toContain("À faire");
  });

  it("succès : étape « Validé »", async () => {
    mocks.listPassportStamps.mockResolvedValueOnce(list("s1"));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(panelStates(container)).toEqual(["success", "success"]));
    expect(discoverStep(container).textContent).toContain("Validé");
  });

  it("changement de compte A → B : aucun tampon de A affiché pour B", async () => {
    const forB = deferred();
    mocks.listPassportStamps.mockResolvedValueOnce(list("a1")).mockReturnValueOnce(forB.promise);
    const { container, rerender } = render(<PassportPage />);
    await waitFor(() => expect(container.textContent).toContain("Comptoir a1"));
    mocks.user = { id: "citoyen-b", full_name: "Dominique Fictive" };
    rerender(<PassportPage />);
    expect(container.textContent).not.toContain("Comptoir a1");
    expect(panelStates(container)).toEqual(["loading", "loading"]);
    expect(discoverStep(container).textContent).not.toMatch(/À faire|Validé/);
    await act(async () => forB.resolve(list("b1")));
    expect(container.textContent).toContain("Comptoir b1");
    expect(container.textContent).not.toContain("Comptoir a1");
  });
});
