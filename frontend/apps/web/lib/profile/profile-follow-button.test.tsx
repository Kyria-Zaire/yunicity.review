// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProfileFollowController } from "@/hooks/use-profile-follow";

const controller = { current: null as ProfileFollowController | null };

vi.mock("@/components/culture/cultural-image", () => ({
  CulturalImage: () => <div data-testid="couverture-par-defaut" />,
}));
vi.mock("@/components/avatar-image", () => ({
  AvatarImage: ({ src }: { src: string }) => <span data-testid="image-profil" data-src={src} />,
}));

import { ProfileDesktopHeader } from "@/components/profile/desktop/profile-desktop-header";
import type { ProfileDesktopProfile } from "@/components/profile/desktop/profile-desktop-profile";
import { ProfileMobilePublicHeader } from "@/components/profile/mobile/profile-mobile-public-header";
import { ProfileFollowButton } from "@/components/profile/profile-follow-button";

const NAME = "Camille Fictive";

function setController(overrides: Partial<ProfileFollowController>) {
  controller.current = {
    status: "ready",
    following: false,
    pending: false,
    actionError: null,
    loginHref: "/login?next=%2Fprofile%2Fcamille.fictive",
    toggle: vi.fn(),
    retry: vi.fn(),
    ...overrides,
  };
  return controller.current;
}

function renderButton(layout: "mobile" | "desktop" = "mobile") {
  if (!controller.current) throw new Error("contrôleur de test non défini");
  return render(<ProfileFollowButton follow={controller.current} displayName={NAME} layout={layout} />);
}

/** Aucun libellé ne promet de contenu ni de notification (D9). */
function expectNoPromise(container: HTMLElement) {
  const text = `${container.textContent ?? ""} ${[...container.querySelectorAll("[aria-label]")]
    .map((el) => el.getAttribute("aria-label"))
    .join(" ")}`.toLowerCase();
  for (const word of ["publication", "notification", "notifié", "abonné", "verrez", "actualité"]) {
    expect(text).not.toContain(word);
  }
}

describe("ProfileFollowButton — CITIZEN-FOLLOW-01", () => {
  beforeEach(() => {
    controller.current = null;
  });
  afterEach(() => cleanup());

  it("sans session : lien clavier vers la connexion avec retour", () => {
    setController({ status: "anonymous" });
    const { container } = renderButton();
    const link = screen.getByRole("link", { name: `Suivre ${NAME}` });
    expect(link.getAttribute("href")).toBe("/login?next=%2Fprofile%2Fcamille.fictive");
    link.focus();
    expect(document.activeElement).toBe(link);
    expectNoPromise(container);
  });

  it.each(["auth-pending", "loading"] as const)("%s : bouton présent mais inactif", (status) => {
    setController({ status });
    renderButton();
    const button = screen.getByRole("button", { name: `Suivre ${NAME}` });
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("aria-busy")).toBe("true");
  });

  it("non suivi : bouton natif « Suivre », le clic déclenche l'action", () => {
    const ctl = setController({});
    const { container } = renderButton();
    const button = screen.getByRole("button", { name: `Suivre ${NAME}` });
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.textContent).toBe("Suivre");
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(ctl.toggle).toHaveBeenCalledTimes(1);
    expectNoPromise(container);
  });

  it("suivi : texte « Suivi », nom accessible qui commence par le texte visible", () => {
    setController({ following: true });
    const { container } = renderButton();
    const button = screen.getByRole("button", { name: `Suivi — ne plus suivre ${NAME}` });
    expect(button.textContent).toBe("Suivi");
    expect(button.getAttribute("aria-label")?.startsWith(button.textContent ?? "∅")).toBe(true);
    expectNoPromise(container);
  });

  it("action en cours : inactif et occupé", () => {
    setController({ pending: true });
    renderButton();
    const button = screen.getByRole("button", { name: `Suivre ${NAME}` });
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("aria-busy")).toBe("true");
  });

  it.each([
    ["rate-limited", "Trop d'actions. Réessayez dans quelques minutes."],
    ["generic", "Action impossible. Réessayez."],
  ] as const)("erreur d'action %s : message annoncé", (actionError, message) => {
    setController({ actionError });
    renderButton();
    expect(screen.getByRole("status").textContent).toBe(message);
    expect(screen.getByRole("button", { name: `Suivre ${NAME}` })).toHaveProperty("disabled", false);
  });

  it("erreur de lecture : message et « Réessayer »", () => {
    const ctl = setController({ status: "error" });
    renderButton();
    expect(screen.getByRole("status").textContent).toBe("Impossible de charger le suivi.");
    fireEvent.click(screen.getByRole("button", { name: "Réessayer" }));
    expect(ctl.retry).toHaveBeenCalledTimes(1);
  });

  it("son propre profil : aucun bouton", () => {
    setController({ status: "self" });
    const { container } = renderButton();
    expect(container.innerHTML).toBe("");
  });

  it("gabarits : pleine largeur 44 px en mobile ; même gabarit que l'ancien bouton en desktop", () => {
    setController({});
    renderButton("mobile");
    const mobile = screen.getByRole("button", { name: `Suivre ${NAME}` });
    expect(mobile.className).toContain("w-full");
    expect(mobile.className).toContain("min-h-11");
    cleanup();
    setController({});
    renderButton("desktop");
    const desktop = screen.getByRole("button", { name: `Suivre ${NAME}` });
    for (const token of ["inline-flex", "flex-1", "rounded-xl", "px-4", "py-2.5", "sm:flex-none"]) {
      expect(desktop.className.split(" ")).toContain(token);
    }
  });
});

const PROFILE: ProfileDesktopProfile = {
  username: "camille.fictive",
  display_name: NAME,
  bio: "Bio courte fictive",
  avatar_url: null,
  banner_url: null,
  city: "Reims",
  interests: ["food"],
};

describe("Placement du bouton — CITIZEN-FOLLOW-01", () => {
  afterEach(() => cleanup());

  it("mobile : sous l'identité, avant la bio", () => {
    render(
      <ProfileMobilePublicHeader
        profile={PROFILE}
        activeTab="overview"
        onTabChange={vi.fn()}
        followAction={<button type="button">action-suivi</button>}
      />,
    );
    const slot = document.querySelector("[data-profile-mobile-public-follow]");
    expect(slot).not.toBeNull();
    const heading = screen.getByRole("heading", { level: 1 });
    const bio = screen.getByText("Bio courte fictive");
    expect(heading.compareDocumentPosition(slot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot!.compareDocumentPosition(bio) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("mobile sans action fournie : aucun emplacement, aucun « Suivre »", () => {
    render(<ProfileMobilePublicHeader profile={PROFILE} activeTab="overview" onTabChange={vi.fn()} />);
    expect(document.querySelector("[data-profile-mobile-public-follow]")).toBeNull();
    expect(screen.queryByText("Suivre")).toBeNull();
  });

  it("desktop visiteur : l'action remplace l'ancien bouton ; Écrire, Partager et « … » restent inactifs", () => {
    render(
      <ProfileDesktopHeader
        profile={PROFILE}
        activeTab="overview"
        onTabChange={vi.fn()}
        mode="visitor"
        followAction={<button type="button">action-suivi</button>}
      />,
    );
    const header = document.querySelector("[data-profile-desktop-header]") as HTMLElement;
    const row = screen.getByRole("button", { name: "action-suivi" }).parentElement as HTMLElement;
    expect(within(row).queryByText("Suivre")).toBeNull();
    const others = within(row).getAllByRole("button").filter((b) => b.textContent !== "action-suivi");
    expect(others.length).toBe(3);
    for (const button of others) expect(button).toHaveProperty("disabled", true);
    expect(within(header).queryAllByTitle("Suivre — bientôt disponible")).toHaveLength(0);
  });

  it("desktop visiteur sans action fournie : ancien bouton conservé tel quel", () => {
    render(
      <ProfileDesktopHeader profile={PROFILE} activeTab="overview" onTabChange={vi.fn()} mode="visitor" />,
    );
    const old = screen.getByTitle("Suivre — bientôt disponible");
    expect(old).toHaveProperty("disabled", true);
  });

  it("propriétaire : aucune action de suivi, même fournie", () => {
    render(
      <ProfileDesktopHeader
        profile={PROFILE}
        activeTab="overview"
        onTabChange={vi.fn()}
        mode="owner"
        followAction={<button type="button">action-suivi</button>}
      />,
    );
    expect(screen.queryByRole("button", { name: "action-suivi" })).toBeNull();
  });
});
