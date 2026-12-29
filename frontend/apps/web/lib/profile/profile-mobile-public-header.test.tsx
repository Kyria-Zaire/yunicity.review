// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/culture/cultural-image", () => ({
  CulturalImage: () => <div data-testid="couverture-par-defaut" />,
}));
vi.mock("@/components/avatar-image", () => ({
  AvatarImage: ({ src, alt }: { src: string; alt?: string }) => (
    <span data-testid="image-profil" data-src={src} aria-label={alt || undefined} />
  ),
}));

import type { ProfileDesktopProfile } from "@/components/profile/desktop/profile-desktop-profile";
import { ProfileMobilePublicHeader } from "@/components/profile/mobile/profile-mobile-public-header";

const BASE: ProfileDesktopProfile = {
  username: "camille.fictive",
  display_name: "Camille Fictive",
  bio: "Bio courte fictive",
  avatar_url: null,
  banner_url: null,
  city: "Reims",
  interests: ["food", "sports"],
};

function renderHeader(overrides: Partial<ProfileDesktopProfile> = {}, onTabChange = vi.fn()) {
  const view = render(
    <ProfileMobilePublicHeader
      profile={{ ...BASE, ...overrides }}
      activeTab="overview"
      onTabChange={onTabChange}
    />,
  );
  return { ...view, onTabChange };
}

/** jsdom ne calcule aucune mise en page : on fixe la hauteur mesurée de la bio. */
function mockBioOverflow(scrollHeight: number, clientHeight: number) {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "P" ? scrollHeight : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "P" ? clientHeight : 0;
  });
}

describe("ProfileMobilePublicHeader — PROFILE-HEADER-MOBILE-01", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("affiche badge, nom et identifiant à côté de l'avatar", () => {
    const { container } = renderHeader();
    expect(screen.getByRole("heading", { level: 1, name: "Camille Fictive" })).toBeTruthy();
    expect(screen.getByText("@camille.fictive")).toBeTruthy();
    expect(screen.getByText("Yunicitizen")).toBeTruthy();
    expect(container.querySelector("[data-profile-mobile-public-avatar]")?.textContent).toBe("C");
  });

  it("n'affiche aucune action indisponible, aucune date ni aucun compteur", () => {
    const { container } = renderHeader();
    for (const absent of [/Suivre/, /Écrire/, /Partager/, /Plus d.actions/, /Membre depuis/, /abonn/i]) {
      expect(container.textContent).not.toMatch(absent);
    }
    // Seuls les onglets sont des boutons (bio courte : pas de « Voir plus »).
    const buttons = within(container).queryAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Aperçu", "Publications", "Contributions", "À propos"]);
    expect(container.querySelector("[data-profile-desktop-header]")).toBeNull();
  });

  it("ville affichée si disponible, rien d'inventé sinon", () => {
    const withCity = renderHeader();
    expect(withCity.container.querySelector("[data-profile-mobile-public-city]")?.textContent).toBe("Reims");
    cleanup();
    const noCity = renderHeader({ city: null });
    expect(noCity.container.querySelector("[data-profile-mobile-public-city]")).toBeNull();
    expect(noCity.container.textContent).not.toContain("Reims");
  });

  it("bio absente : ni texte ni bouton", () => {
    const { container } = renderHeader({ bio: null });
    expect(container.querySelector("[data-profile-mobile-public-bio]")).toBeNull();
    expect(screen.queryByRole("button", { name: /Voir plus/ })).toBeNull();
  });

  it("bio courte (sans dépassement) : pas de « Voir plus »", () => {
    mockBioOverflow(40, 40);
    renderHeader();
    expect(screen.queryByRole("button", { name: /Voir plus/ })).toBeNull();
  });

  it("bio longue : « Voir plus / Voir moins » avec aria-expanded et aria-controls", () => {
    mockBioOverflow(140, 63);
    const { container } = renderHeader({ bio: "Une bio fictive volontairement longue. ".repeat(12) });
    const toggle = screen.getByRole("button", { name: "Voir plus" });
    const text = container.querySelector("[data-profile-mobile-public-bio] p") as HTMLParagraphElement;

    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(text.id);
    expect(text.className).toContain("line-clamp-3");

    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    const expanded = screen.getByRole("button", { name: "Voir moins" });
    expect(expanded.getAttribute("aria-expanded")).toBe("true");
    expect(text.className).not.toContain("line-clamp-3");

    fireEvent.click(expanded);
    expect(screen.getByRole("button", { name: "Voir plus" }).getAttribute("aria-expanded")).toBe("false");
    expect(text.className).toContain("line-clamp-3");
  });

  it("couverture et avatar absents : couverture par défaut, initiale", () => {
    const { container } = renderHeader({ banner_url: null, avatar_url: null, display_name: null });
    expect(screen.getByTestId("couverture-par-defaut")).toBeTruthy();
    expect(container.querySelector("[data-profile-mobile-public-avatar]")?.textContent).toBe("C");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("camille.fictive");
  });

  it("couverture et avatar présents : images du profil", () => {
    const { container } = renderHeader({ banner_url: "/media/cover.jpg", avatar_url: "/media/avatar.jpg" });
    expect(screen.queryByTestId("couverture-par-defaut")).toBeNull();
    expect(
      container.querySelector("[data-profile-mobile-public-cover] [data-testid='image-profil']")?.getAttribute("data-src"),
    ).toBe("/media/cover.jpg");
    expect(
      container.querySelector("[data-profile-mobile-public-avatar] [data-testid='image-profil']")?.getAttribute("aria-label"),
    ).toBe("Camille Fictive");
    expect(
      container.querySelector("[data-profile-mobile-public-avatar] [data-testid='image-profil']")?.getAttribute("data-src"),
    ).toBe("/media/avatar.jpg");
  });

  it("nombreux centres d'intérêt : une liste unique, défilante, sans retour à la ligne", () => {
    const all = ["food", "sports", "tech", "nightlife", "business", "gaming", "culture", "fitness", "music", "art", "entrepreneurship"];
    renderHeader({ interests: all });
    const list = screen.getByRole("list", { name: "Centres d'intérêt" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(11);
    expect(list.className).toContain("overflow-x-auto");
    expect(list.className).not.toContain("flex-wrap");
    for (const item of within(list).getAllByRole("listitem")) {
      expect(item.className).toContain("shrink-0");
      expect(item.className).toContain("whitespace-nowrap");
    }
  });

  it("aucun centre d'intérêt : pas de liste vide", () => {
    renderHeader({ interests: [] });
    expect(screen.queryByRole("list", { name: "Centres d'intérêt" })).toBeNull();
  });

  it("onglets : largeur naturelle, onglet actif annoncé, changement transmis", () => {
    const { container, onTabChange } = renderHeader();
    const nav = screen.getByRole("navigation", { name: "Sections du profil" });
    const items = nav.querySelectorAll("li");
    expect(items).toHaveLength(4);
    items.forEach((li) => {
      expect(li.className).toContain("shrink-0");
      expect(li.className).not.toMatch(/flex-1|min-w-0/);
    });
    expect(within(nav).getByRole("button", { name: "Aperçu" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(within(nav).getByRole("button", { name: "À propos" }));
    expect(onTabChange).toHaveBeenCalledWith("about");
    expect(container.querySelector("[data-profile-medium-tabs]")).toBeNull();
  });

  it("nom et identifiant longs : coupure autorisée, aucun texte tronqué", () => {
    renderHeader({
      display_name: "Marie-Charlotte Fictive-De-La-Longue-Rue-Des-Essais",
      username: "un.identifiant.fictif.vraiment.tres.long.pour.tester",
    });
    expect(screen.getByRole("heading", { level: 1 }).className).toContain("[overflow-wrap:anywhere]");
    expect(screen.getByText("@un.identifiant.fictif.vraiment.tres.long.pour.tester").className).toContain(
      "[overflow-wrap:anywhere]",
    );
  });
});
