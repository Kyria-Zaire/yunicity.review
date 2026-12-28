// @vitest-environment jsdom

/**
 * PASSPORT-STAMPS-STATES-01 — états du panneau « Activité récente » (deux variantes).
 * Une erreur ou un chargement n'est JAMAIS présenté comme le message vide.
 */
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

import { PassportActivityPanel } from "@/components/passport/passport-rail-panels";
import type { PassportStampsState } from "@/hooks/use-passport-stamps";
import type { PassportDesktopActivityItem } from "@yunicity/utils";

const EMPTY_TEXT = "Vos actions validées apparaîtront ici.";
const VARIANTS = ["rail", "medium"] as const;

function state(overrides: Partial<PassportStampsState> = {}): PassportStampsState {
  return {
    status: "ready",
    items: [],
    isRefreshing: false,
    refreshFailed: false,
    reload: vi.fn(),
    ...overrides,
  };
}

function item(id: string): PassportDesktopActivityItem {
  return { id, title: `Lieu ${id}`, subtitle: "Comptoir fictif", dateLabel: "20 nov.", tone: "blue" };
}

function renderPanel(s: PassportStampsState, items: PassportDesktopActivityItem[], variant: (typeof VARIANTS)[number]) {
  return render(
    <PassportActivityPanel state={s} activityItems={items} onOpenHistory={() => {}} variant={variant} />,
  );
}

function stateAttr(container: HTMLElement): string | null {
  return container.querySelector("[data-passport-activity-state]")?.getAttribute("data-passport-activity-state") ?? null;
}

describe.each(VARIANTS)("PassportActivityPanel (%s) — PASSPORT-STAMPS-STATES-01", (variant) => {
  afterEach(() => cleanup());

  it.each(["idle", "loading"] as const)("%s : squelette et statut accessible, jamais le message vide", (status) => {
    const { container } = renderPanel(state({ status }), [], variant);
    expect(stateAttr(container)).toBe("loading");
    expect(screen.getByRole("status").textContent).toBe("Chargement de votre activité…");
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).not.toContain(EMPTY_TEXT);
    expect(screen.queryByRole("button", { name: "Réessayer" })).toBeNull();
  });

  it("erreur : message générique + « Réessayer » qui appelle reload, jamais le message vide", () => {
    const reload = vi.fn();
    const { container } = renderPanel(state({ status: "error", reload }), [], variant);
    expect(stateAttr(container)).toBe("error");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Impossible de charger votre activité.");
    fireEvent.click(within(alert).getByRole("button", { name: "Réessayer" }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain(EMPTY_TEXT);
  });

  it("réponse réussie vide : message vide", () => {
    const { container } = renderPanel(state({ status: "ready" }), [], variant);
    expect(stateAttr(container)).toBe("empty");
    expect(container.textContent).toContain(EMPTY_TEXT);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("succès : éléments affichés, ni message vide ni avertissement", () => {
    const { container } = renderPanel(state({ status: "ready" }), [item("a"), item("b"), item("c")], variant);
    expect(stateAttr(container)).toBe("success");
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(container.textContent).not.toContain(EMPTY_TEXT);
    expect(container.textContent).not.toContain("Activité non actualisée.");
  });

  it("actualisation échouée : données conservées + avertissement et « Réessayer »", () => {
    const reload = vi.fn();
    const { container } = renderPanel(state({ status: "ready", refreshFailed: true, reload }), [item("a")], variant);
    expect(stateAttr(container)).toBe("success");
    expect(container.querySelectorAll("li")).toHaveLength(1);
    const warning = container.querySelector("[data-passport-activity-refresh-failed]");
    expect(warning?.textContent).toContain("Activité non actualisée.");
    fireEvent.click(within(warning as HTMLElement).getByRole("button", { name: "Réessayer" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("actualisation échouée après un vide réussi : vide conservé + avertissement", () => {
    const { container } = renderPanel(state({ status: "ready", refreshFailed: true }), [], variant);
    expect(container.textContent).toContain(EMPTY_TEXT);
    expect(container.textContent).toContain("Activité non actualisée.");
  });

  it("actualisation en cours : données visibles, section occupée, bouton désactivé", () => {
    const { container } = renderPanel(
      state({ status: "ready", refreshFailed: false, isRefreshing: true }),
      [item("a")],
      variant,
    );
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll("li")).toHaveLength(1);
  });

  it("aucun bouton d'actualisation hors erreur et hors avertissement", () => {
    renderPanel(state({ status: "ready" }), [item("a")], variant);
    expect(screen.queryByRole("button", { name: "Réessayer" })).toBeNull();
  });

  it("« Voir l'historique » présent dans tous les états (C4)", () => {
    for (const s of [state({ status: "loading" }), state({ status: "error" }), state(), state({ refreshFailed: true })]) {
      const { unmount } = renderPanel(s, [], variant);
      expect(screen.getByRole("button", { name: /Voir l'historique/ })).toBeTruthy();
      unmount();
    }
  });
});
