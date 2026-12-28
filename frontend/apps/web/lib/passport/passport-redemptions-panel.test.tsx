// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { PassportRedemptionsPanel } from "@/components/passport/passport-redemptions-panel";
import type { PassportRedemptionsState } from "@/hooks/use-passport-redemptions";

function state(overrides: Partial<PassportRedemptionsState> = {}): PassportRedemptionsState {
  return {
    status: "ready",
    items: [],
    hasMore: false,
    isLoadingMore: false,
    loadMoreFailed: false,
    reload: vi.fn(),
    loadMore: vi.fn(),
    ...overrides,
  };
}

const ITEMS = [
  { id: "r1", redeemed_at: "2026-11-02T10:00:00Z", offer_title: "Café offert", partner_name: "Le Comptoir" },
  { id: "r2", redeemed_at: null, offer_title: "Entrée réduite", partner_name: "Musée fictif" },
];

describe("PassportRedemptionsPanel — PASSPORT-HISTORY-REDEMPTIONS-01", () => {
  afterEach(() => cleanup());

  it("titre distinct des tampons et portée « Passport actif » toujours visibles", () => {
    render(<PassportRedemptionsPanel state={state()} />);
    const region = screen.getByRole("region", { name: "Avantages utilisés" });
    const describedBy = region.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toMatch(/^Avec votre Passport actif\./);
    expect(region.textContent).toContain("ce sont deux choses distinctes");
    expect(region.textContent).not.toContain("Activité récente");
  });

  it("chargement : squelette et texte accessible, jamais le message vide", () => {
    const { container } = render(<PassportRedemptionsPanel state={state({ status: "loading" })} />);
    expect(screen.getByRole("status").textContent).toBe("Chargement de vos avantages utilisés…");
    expect(container.querySelector("[data-passport-redemptions-state='loading']")).not.toBeNull();
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).not.toContain("Aucun avantage utilisé");
  });

  it("vide : message, explication et accès aux offres", () => {
    render(<PassportRedemptionsPanel state={state()} />);
    expect(screen.getByText("Aucun avantage utilisé pour le moment.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Voir les offres/ }).getAttribute("href")).toBe(
      "#passport-desktop-offers",
    );
  });

  it("erreur : alerte et « Réessayer », sans message vide", () => {
    const reload = vi.fn();
    const { container } = render(<PassportRedemptionsPanel state={state({ status: "error", reload })} />);
    expect(screen.getByRole("alert").textContent).toContain("Impossible de charger vos avantages utilisés.");
    expect(container.textContent).not.toContain("Aucun avantage utilisé");
    fireEvent.click(screen.getByRole("button", { name: "Réessayer" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("succès : titre, partenaire, « Utilisé » et date — absente sans date inventée", () => {
    const { container } = render(<PassportRedemptionsPanel state={state({ items: ITEMS })} />);
    const rows = container.querySelectorAll("[data-passport-redemption-item]");
    expect(rows).toHaveLength(2);
    const first = within(rows[0] as HTMLElement);
    expect(first.getByText("Café offert")).toBeTruthy();
    expect(first.getByText("Le Comptoir")).toBeTruthy();
    expect(first.getByText("Utilisé")).toBeTruthy();
    expect(rows[0]?.textContent).toMatch(/2026/);
    expect(rows[1]?.textContent).toContain("Date non disponible");
    expect(container.textContent).not.toMatch(/Validé par le partenaire|YM|tampon obtenu/i);
    expect(screen.queryByRole("button", { name: "Afficher plus" })).toBeNull();
  });

  it("suite : « Afficher plus », puis bouton occupé pendant le chargement", () => {
    const loadMore = vi.fn();
    const { rerender } = render(
      <PassportRedemptionsPanel state={state({ items: ITEMS, hasMore: true, loadMore })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Afficher plus" }));
    expect(loadMore).toHaveBeenCalledTimes(1);

    rerender(<PassportRedemptionsPanel state={state({ items: ITEMS, hasMore: true, isLoadingMore: true })} />);
    const busy = screen.getByRole("button", { name: "Chargement de la suite…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
  });

  it("échec de la suite : lignes conservées, message et nouvel essai", () => {
    const loadMore = vi.fn();
    const { container } = render(
      <PassportRedemptionsPanel
        state={state({ items: ITEMS, hasMore: true, loadMoreFailed: true, loadMore })}
      />,
    );
    expect(container.querySelectorAll("[data-passport-redemption-item]")).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toBe("Impossible de charger la suite.");
    fireEvent.click(screen.getByRole("button", { name: "Réessayer" }));
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  it("deux montages (rail et medium) : aucun identifiant en double, même ancre logique", () => {
    const shared = state({ items: ITEMS });
    const { container } = render(
      <>
        <PassportRedemptionsPanel state={shared} />
        <PassportRedemptionsPanel state={shared} variant="medium" />
      </>,
    );
    const ids = Array.from(container.querySelectorAll("[id]")).map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("passport-desktop-redemptions");
    expect(ids).toContain("passport-medium-redemptions");
    const anchors = container.querySelectorAll("[data-passport-anchor='passport-desktop-redemptions']");
    expect(anchors).toHaveLength(2);
  });
});
