// @vitest-environment jsdom

/**
 * PASSPORT-NEXT-STEPS-1024-01 — structure du composant « Vos prochaines étapes ».
 *
 * La grille ne dépend plus de la fenêtre (`md:grid-cols-3`) mais de la section (classes
 * `passport-next-steps` / `passport-next-steps-grid`, règles dans `globals.css`). Textes, liens,
 * ordre, statuts et classes des cartes restent ceux de `448f08cf`. Le rendu réel (colonnes,
 * débordements) est vérifié en navigateur : jsdom ne calcule aucune mise en page.
 */
import { cleanup, render, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { PassportDesktopNextSteps } from "@/components/passport/desktop/passport-desktop-next-steps";
import { buildPassportDesktopNextSteps } from "@yunicity/utils";

const CARD_CLASS =
  "group feed-desktop-surface flex items-center gap-3 p-4 transition hover:border-yunicity-primary/20 hover:shadow-md";

function renderSteps(input: Parameters<typeof buildPassportDesktopNextSteps>[0]) {
  return render(<PassportDesktopNextSteps steps={buildPassportDesktopNextSteps(input)} />);
}

describe("PassportDesktopNextSteps — disposition — PASSPORT-NEXT-STEPS-1024-01", () => {
  afterEach(() => cleanup());

  // REPRODUIT la cause : la grille passait à 3 colonnes selon la fenêtre (`md:grid-cols-3`).
  it("la grille dépend de la section, plus de la fenêtre", () => {
    const { container } = renderSteps({ stampsCount: 1, eventsJoinedCount: null, redemptionsCount: 0 });
    const section = container.querySelector("section[aria-labelledby='passport-desktop-next-steps-title']");
    expect(section?.classList.contains("passport-next-steps")).toBe(true);
    const grid = section?.querySelector(":scope > div");
    expect(grid?.className).toBe("passport-next-steps-grid");
    expect(container.innerHTML).not.toMatch(/md:grid-cols-3|grid-cols-/);
  });

  // PROTÈGE : textes, liens, ordre et classes des cartes inchangés.
  it("trois liens dans l'ordre, textes, liens et classes inchangés", () => {
    const { container } = renderSteps({ stampsCount: 1, eventsJoinedCount: null, redemptionsCount: 0 });
    const links = within(container.querySelector("section") as HTMLElement).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/map", "/sortir", "#passport-desktop-offers"]);
    expect(links.map((a) => a.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "1Découvrir un lieu partenaireCarteValidé",
      "2Participer à une sortie localeSortir",
      "3Utiliser un avantage PassportOffresÀ faire",
    ]);
    for (const a of links) expect(a.className).toBe(CARD_CLASS);
    expect(container.querySelector("#passport-desktop-next-steps-title")?.textContent).toBe("Vos prochaines étapes");
  });

  // PROTÈGE : statuts « Validé » et « À faire » rendus, étape neutre sans pastille.
  it("statuts « Validé », « À faire » et neutre inchangés", () => {
    const { container } = renderSteps({ stampsCount: 0, eventsJoinedCount: null, redemptionsCount: 3 });
    const text = (container.textContent ?? "").replace(/\s+/g, " ");
    expect(text).toContain("Découvrir un lieu partenaireCarteÀ faire");
    expect(text).toContain("Participer à une sortie localeSortir");
    expect(text).not.toContain("Participer à une sortie localeSortirÀ faire");
    expect(text).toContain("Utiliser un avantage PassportOffresValidé");
  });
});
