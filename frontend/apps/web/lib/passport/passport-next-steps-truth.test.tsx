// @vitest-environment jsdom

/**
 * PASSPORT-NEXT-STEPS-TRUTH-01 — « Vos prochaines étapes » sur la page `/passport` montée.
 *
 * Le hook réel `usePassportMobileExtras` est utilisé (non modifié par le lot) : seule l'API est
 * simulée, pour obtenir de vrais états « en attente », « erreur », « réponse réussie `null` » et
 * « réponse réussie avec compteur ».
 *
 * Chaque test indique s'il REPRODUIT le défaut (rouge attendu sur `365a4bfa`) ou PROTÈGE un
 * comportement déjà correct (vert attendu avant comme après).
 */
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = "2026-12-07T12:00:00Z";

const mocks = vi.hoisted(() => ({
  tryGetPassportMe: vi.fn(),
  getPassportQr: vi.fn(),
  listPassportStamps: vi.fn(),
  listSavedEvents: vi.fn(),
}));
const api = {
  tryGetPassportMe: mocks.tryGetPassportMe,
  getPassportQr: mocks.getPassportQr,
  listPassportStamps: mocks.listPassportStamps,
  listSavedEvents: mocks.listSavedEvents,
  events: { listSavedEvents: mocks.listSavedEvents },
};

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ yunicityApi: api, user: { id: "citoyen-a", full_name: "Camille Fictive" } }),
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
vi.mock("@/components/passport/mobile", () => ({ PassportMobileHeader: () => null }));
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
vi.mock("@/hooks/use-passport-desktop-extras", () => ({
  usePassportDesktopExtras: () => ({ partners: [] }),
}));
vi.mock("@/hooks/use-passport-qr-image", () => ({
  usePassportQrImage: () => ({ dataUrl: null, isLoading: false, error: null }),
}));

import { PassportPage } from "@/components/passport/passport-page";

function passportMe(redemptionsCount: number) {
  return {
    id: "passport-fictif",
    user_id: "citoyen-a",
    city: "Reims",
    passport_number: "REI-000-FICTIF",
    qr_token: "fictif",
    status: "active",
    tier: { id: "tier", code: "basic", name: "Découverte", description: null, display_order: 1, flags: {} },
    stats: { stamps_count: 0, redemptions_count: redemptionsCount, last_stamp_at: null },
    reputation_score: 0,
    progression: null,
    tier_unlocked_at: NOW,
    onboarding_completed: true,
    onboarding_step: "activated",
    activated_at: NOW,
    created_at: NOW,
    updated_at: NOW,
  };
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

/** Laisse le hook traiter les réponses déjà résolues ou rejetées (`then` / `catch` / `finally`). */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function stepLink(container: HTMLElement, title: string): HTMLElement {
  const section = container.querySelector<HTMLElement>("section[aria-labelledby='passport-desktop-next-steps-title']");
  if (!section) throw new Error("section « Vos prochaines étapes » introuvable");
  const link = within(section).getAllByRole("link").find((a) => a.textContent?.includes(title));
  if (!link) throw new Error(`étape « ${title} » introuvable`);
  return link;
}

function badge(container: HTMLElement, title: string): "À faire" | "Validé" | "neutre" {
  const text = stepLink(container, title).textContent ?? "";
  if (text.includes("À faire")) return "À faire";
  if (text.includes("Validé")) return "Validé";
  return "neutre";
}

const JOIN = "Participer à une sortie locale";
const OFFER = "Utiliser un avantage Passport";
const DISCOVER = "Découvrir un lieu partenaire";

describe("PassportPage — prochaines étapes — PASSPORT-NEXT-STEPS-TRUTH-01", () => {
  beforeEach(() => {
    mocks.tryGetPassportMe.mockReset();
    mocks.getPassportQr.mockReset().mockResolvedValue({ qr_payload: "YNCP1:fictif", passport_number: "REI-000-FICTIF", expires_at: null });
    mocks.listPassportStamps.mockReset().mockResolvedValue({ items: [], total: 0 });
    mocks.listSavedEvents.mockReset().mockResolvedValue({ items: [{ id: "evt-1" }], total: 1 });
  });
  afterEach(() => cleanup());

  // REPRODUIT le défaut : « Participer » valait toujours « À faire » (défaut 0 jamais remplacé).
  it("« Participer à une sortie locale » est neutre, même avec un Passport chargé", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(passportMe(3));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(badge(container, OFFER)).toBe("Validé"));
    expect(badge(container, JOIN)).toBe("neutre");
  });

  // PROTÈGE : aucun chargement des événements enregistrés (non assimilés à une participation).
  it("n'appelle jamais listSavedEvents", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(passportMe(0));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(badge(container, OFFER)).toBe("À faire"));
    expect(mocks.listSavedEvents).not.toHaveBeenCalled();
  });

  // REPRODUIT le défaut : `passportMe` absent pendant la requête donnait « À faire ».
  it("« Utiliser un avantage » neutre tant que /passport/me n'a pas répondu", async () => {
    mocks.tryGetPassportMe.mockReturnValue(never());
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(mocks.tryGetPassportMe).toHaveBeenCalled());
    expect(badge(container, OFFER)).toBe("neutre");
  });

  // REPRODUIT le défaut : erreur → `passportMe` remis à null → « À faire ».
  it("« Utiliser un avantage » neutre si /passport/me échoue", async () => {
    mocks.tryGetPassportMe.mockRejectedValue(new Error("réseau"));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(mocks.tryGetPassportMe).toHaveBeenCalled());
    await settle();
    expect(badge(container, OFFER)).toBe("neutre");
  });

  // REPRODUIT le défaut : réponse réussie `null` (Passport non actif côté ancienne route, ou route absente).
  it("« Utiliser un avantage » neutre si /passport/me réussit en renvoyant null", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(null);
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(mocks.tryGetPassportMe).toHaveBeenCalled());
    await settle();
    expect(badge(container, OFFER)).toBe("neutre");
  });

  // PROTÈGE : réponse réussie, compteur à 0 → « À faire ».
  it("compteur d'utilisations à 0 → « À faire »", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(passportMe(0));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(badge(container, OFFER)).toBe("À faire"));
  });

  // PROTÈGE : réponse réussie, compteur positif → « Validé ».
  it("compteur d'utilisations à 3 → « Validé »", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(passportMe(3));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(badge(container, OFFER)).toBe("Validé"));
  });

  // PROTÈGE : liens, libellés et classes des trois cartes inchangés.
  it("liens, libellés et styles des cartes inchangés", async () => {
    mocks.tryGetPassportMe.mockResolvedValue(passportMe(0));
    const { container } = render(<PassportPage />);
    await waitFor(() => expect(badge(container, OFFER)).toBe("À faire"));
    const expected = [
      { title: DISCOVER, category: "Carte", href: "/map" },
      { title: JOIN, category: "Sortir", href: "/sortir" },
      { title: OFFER, category: "Offres", href: "#passport-desktop-offers" },
    ];
    for (const step of expected) {
      const link = stepLink(container, step.title);
      expect(link.getAttribute("href")).toBe(step.href);
      expect(link.textContent).toContain(step.category);
      expect(link.className).toBe(
        "group feed-desktop-surface flex items-center gap-3 p-4 transition hover:border-yunicity-primary/20 hover:shadow-md",
      );
    }
    expect(container.querySelector("#passport-desktop-next-steps-title")?.textContent).toBe("Vos prochaines étapes");
  });
});
