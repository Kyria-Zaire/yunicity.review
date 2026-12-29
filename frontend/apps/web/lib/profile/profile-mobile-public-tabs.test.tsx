// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ProfileMobilePublicTabs,
  resolveTabScrollLeft,
} from "@/components/profile/mobile/profile-mobile-public-tabs";

/** Géométrie rendue simulée (jsdom ne calcule aucune mise en page). */
function setBox(
  el: HTMLElement,
  box: { left: number; width: number; scrollLeft?: number; clientWidth?: number; scrollWidth?: number },
) {
  el.getBoundingClientRect = () =>
    ({ left: box.left, right: box.left + box.width, width: box.width, top: 0, bottom: 44, height: 44, x: box.left, y: 0, toJSON: () => ({}) }) as DOMRect;
  if (box.clientWidth !== undefined) Object.defineProperty(el, "clientWidth", { configurable: true, value: box.clientWidth });
  if (box.scrollWidth !== undefined) Object.defineProperty(el, "scrollWidth", { configurable: true, value: box.scrollWidth });
  if (box.scrollLeft !== undefined) el.scrollLeft = box.scrollLeft;
}

describe("resolveTabScrollLeft — position de la barre", () => {
  const list = () => document.createElement("ul");
  const tab = () => document.createElement("button");

  it("onglet entièrement visible : aucun déplacement", () => {
    const l = list(); const t = tab();
    setBox(l, { left: 0, width: 300, clientWidth: 300, scrollWidth: 400, scrollLeft: 0 });
    setBox(t, { left: 100, width: 80 });
    expect(resolveTabScrollLeft(l, t)).toBeNull();
  });

  it("onglet coupé à droite : la barre avance juste assez, marge de 8 px", () => {
    const l = list(); const t = tab();
    setBox(l, { left: 0, width: 300, clientWidth: 300, scrollWidth: 400, scrollLeft: 0 });
    setBox(t, { left: 260, width: 80 }); // droite à 340 > 300
    expect(resolveTabScrollLeft(l, t)).toBe(48); // 340 − 300 + 8
  });

  it("onglet coupé à gauche : la barre recule, marge de 8 px, jamais sous 0", () => {
    const l = list(); const t = tab();
    setBox(l, { left: 0, width: 300, clientWidth: 300, scrollWidth: 400, scrollLeft: 60 });
    setBox(t, { left: -40, width: 80 }); // position 20 dans la liste, vue à partir de 60
    expect(resolveTabScrollLeft(l, t)).toBe(12);
    setBox(t, { left: -58, width: 80 }); // position 2
    expect(resolveTabScrollLeft(l, t)).toBe(0);
  });

  it("dernier onglet : jamais au-delà du défilement maximal", () => {
    const l = list(); const t = tab();
    setBox(l, { left: 0, width: 300, clientWidth: 300, scrollWidth: 340, scrollLeft: 0 });
    setBox(t, { left: 262, width: 78 }); // droite à 340 = fin de la liste
    expect(resolveTabScrollLeft(l, t)).toBe(40); // borné à 340 − 300
  });

  it("barre décalée dans la page : calcul relatif à la liste", () => {
    const l = list(); const t = tab();
    setBox(l, { left: 16, width: 300, clientWidth: 300, scrollWidth: 400, scrollLeft: 0 });
    setBox(t, { left: 296, width: 60 }); // position 280 → droite 340 dans la liste
    expect(resolveTabScrollLeft(l, t)).toBe(48);
  });
});

describe("ProfileMobilePublicTabs — maintien de l'onglet actif", () => {
  let scrollIntoView: ReturnType<typeof vi.fn>;
  let listScrollTo: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, writable: true, value: scrollIntoView });
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    listScrollTo = vi.fn();
    Object.defineProperty(HTMLUListElement.prototype, "scrollTo", { configurable: true, writable: true, value: listScrollTo });
    // Géométrie : liste de 300 px, onglets de 90 px côte à côte (le 4e déborde).
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.tagName === "UL") return { left: 0, right: 300, width: 300, top: 0, bottom: 44, height: 44, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      const index = Array.from(this.closest("ul")?.querySelectorAll("button") ?? []).indexOf(this as HTMLButtonElement);
      const left = index * 90 - (this.closest("ul")?.scrollLeft ?? 0);
      return { left, right: left + 90, width: 90, top: 0, bottom: 44, height: 44, x: left, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    Object.defineProperty(HTMLUListElement.prototype, "clientWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(HTMLUListElement.prototype, "scrollWidth", { configurable: true, get: () => 360 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (HTMLUListElement.prototype as Partial<HTMLUListElement>).scrollTo;
    delete (HTMLUListElement.prototype as { clientWidth?: number }).clientWidth;
    delete (HTMLUListElement.prototype as { scrollWidth?: number }).scrollWidth;
  });

  it("montage sur un onglet visible : aucun défilement, ni barre, ni page, ni scrollIntoView", () => {
    render(<ProfileMobilePublicTabs activeTab="overview" onChange={() => undefined} />);
    expect(listScrollTo).not.toHaveBeenCalled();
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("onglet partiellement masqué : seule la liste défile horizontalement", () => {
    const { rerender } = render(<ProfileMobilePublicTabs activeTab="overview" onChange={() => undefined} />);
    rerender(<ProfileMobilePublicTabs activeTab="about" onChange={() => undefined} />);
    expect(listScrollTo).toHaveBeenCalledTimes(1);
    const [arg] = listScrollTo.mock.calls[0] as [ScrollToOptions];
    expect(arg.left).toBe(60); // droite 360 − 300, bornée au maximum 60
    expect(arg.top).toBeUndefined(); // aucun axe vertical
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("préférence de mouvement réduit : défilement immédiat", () => {
    // jsdom ne fournit pas matchMedia : défini pour ce seul test, puis retiré.
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: query.includes("reduce"), media: query }),
    });
    try {
      render(<ProfileMobilePublicTabs activeTab="about" onChange={() => undefined} />);
      expect((listScrollTo.mock.calls[0] as [ScrollToOptions])[0].behavior).toBe("auto");
    } finally {
      delete (window as Partial<Window>).matchMedia;
    }
  });

  it("sans préférence de mouvement réduit : défilement doux", () => {
    render(<ProfileMobilePublicTabs activeTab="about" onChange={() => undefined} />);
    expect((listScrollTo.mock.calls[0] as [ScrollToOptions])[0].behavior).toBe("smooth");
  });
});
