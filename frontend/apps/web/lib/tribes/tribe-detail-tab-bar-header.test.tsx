// @vitest-environment jsdom

/**
 * TRIBE-TABS-HEADER-OVERLAP-01 — sur desktop, l'en-tête citoyen est FIXE (`globals.css`)
 * et la barre d'onglets de la fiche ne l'est pas. « Aperçu » suit immédiatement la barre :
 * défiler jusqu'à sa section laissait la barre entière sous l'en-tête (46 px masqués sur 46,
 * Preview `91e6784e`). Le clic sur « Aperçu » place désormais la BARRE juste sous le bas
 * MESURÉ de l'en-tête ; tout autre cas garde le défilement historique jusqu'à la section.
 */

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type TribeDetailSectionTab,
  useTribeDetailSectionScroll,
} from "@/hooks/use-tribe-detail-section-scroll";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OVERVIEW: TribeDetailSectionTab = { id: "overview", label: "Aperçu", anchor: "#tribe-overview" };
const DISCUSSIONS: TribeDetailSectionTab = {
  id: "discussions",
  label: "Discussions",
  anchor: "#tribe-discussions",
};
const TABS = [OVERVIEW, DISCUSSIONS] as const;

const SCROLL_Y = 500;
const HEADER_BOTTOM = 69;
const BAR_TOP = 300;
const OVERVIEW_TOP = 366;
const DISCUSSIONS_TOP = 900;
/** Décalage historique sur desktop : `--web-top-nav-offset` absent → 64 + 16. */
const LEGACY_OFFSET = 80;

function withRect<T extends HTMLElement>(el: T, rect: Partial<DOMRect>): T {
  el.getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...rect });
  return el;
}

function mountHeader(position: "fixed" | "static"): HTMLElement {
  const header = withRect(document.createElement("header"), { top: 0, bottom: HEADER_BOTTOM });
  header.className = "citizen-top-nav";
  header.style.position = position;
  document.body.appendChild(header);
  return header;
}

function mountSection(id: string, top: number): void {
  const section = withRect(document.createElement("section"), { top });
  section.id = id;
  document.body.appendChild(section);
}

function mountBar(): HTMLDivElement {
  const bar = withRect(document.createElement("div"), { top: BAR_TOP, bottom: BAR_TOP + 46 });
  document.body.appendChild(bar);
  return bar;
}

const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);

beforeEach(() => {
  Object.defineProperty(window, "scrollY", { value: SCROLL_Y, configurable: true });
  mountSection("tribe-overview", OVERVIEW_TOP);
  mountSection("tribe-discussions", DISCUSSIONS_TOP);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  scrollToSpy.mockClear();
});

function renderScroll() {
  return renderHook(() => useTribeDetailSectionScroll<"overview" | "discussions">(TABS, "discussions"));
}

describe("useTribeDetailSectionScroll — barre d'onglets sous l'en-tête fixe", () => {
  it("place la barre 8 px sous le bas mesuré de l'en-tête fixe et active l'onglet", () => {
    mountHeader("fixed");
    const bar = mountBar();
    const { result } = renderScroll();

    act(() => result.current.scrollToKeepingTabBar(OVERVIEW, bar));

    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: BAR_TOP + SCROLL_Y - HEADER_BOTTOM - 8,
      behavior: "smooth",
    });
    expect(result.current.activeId).toBe("overview");
  });

  it("garde le défilement historique jusqu'à la section quand l'en-tête est absent", () => {
    const bar = mountBar();
    const { result } = renderScroll();

    act(() => result.current.scrollToKeepingTabBar(OVERVIEW, bar));

    expect(scrollToSpy).toHaveBeenCalledWith({ top: OVERVIEW_TOP + SCROLL_Y - LEGACY_OFFSET, behavior: "smooth" });
    expect(result.current.activeId).toBe("overview");
  });

  it("garde le défilement historique quand l'en-tête n'est pas fixe", () => {
    mountHeader("static");
    const bar = mountBar();
    const { result } = renderScroll();

    act(() => result.current.scrollToKeepingTabBar(OVERVIEW, bar));

    expect(scrollToSpy).toHaveBeenCalledWith({ top: OVERVIEW_TOP + SCROLL_Y - LEGACY_OFFSET, behavior: "smooth" });
  });

  it("garde le défilement historique quand la barre est introuvable", () => {
    mountHeader("fixed");
    const { result } = renderScroll();

    act(() => result.current.scrollToKeepingTabBar(OVERVIEW, null));

    expect(scrollToSpy).toHaveBeenCalledWith({ top: OVERVIEW_TOP + SCROLL_Y - LEGACY_OFFSET, behavior: "smooth" });
    expect(result.current.activeId).toBe("overview");
  });

  it("ne change pas le défilement d'un onglet ordinaire, même avec l'en-tête fixe", () => {
    mountHeader("fixed");
    const { result } = renderScroll();

    act(() => result.current.scrollTo(DISCUSSIONS));

    expect(scrollToSpy).toHaveBeenCalledWith({ top: DISCUSSIONS_TOP + SCROLL_Y - LEGACY_OFFSET, behavior: "smooth" });
    expect(result.current.activeId).toBe("discussions");
  });
});
