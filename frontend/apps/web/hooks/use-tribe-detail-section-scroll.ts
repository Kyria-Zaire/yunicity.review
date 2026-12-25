"use client";

import { useCallback, useState } from "react";

export type TribeDetailSectionTab = {
  id: string;
  label: string;
  anchor: string;
};

function resolveScrollOffset(): number {
  if (typeof window === "undefined") return 80;
  const root = document.documentElement;
  const navRaw = getComputedStyle(root).getPropertyValue("--web-top-nav-offset").trim();
  const nav = navRaw ? Number.parseFloat(navRaw) : 64;
  return (Number.isFinite(nav) ? nav : 64) + 16;
}

/** Espace laissé entre le bas de l'en-tête fixe et la barre d'onglets ramenée. */
const TAB_BAR_GAP_BELOW_HEADER_PX = 8;

/**
 * Bas MESURÉ de l'en-tête citoyen lorsqu'il est fixe (desktop, `globals.css`) — aucune
 * hauteur dupliquée ici. `null` si l'en-tête est introuvable ou n'est pas fixe.
 */
function resolveFixedHeaderBottom(): number | null {
  const header = document.querySelector<HTMLElement>(".citizen-top-nav");
  if (!header || getComputedStyle(header).position !== "fixed") return null;
  return header.getBoundingClientRect().bottom;
}

export function useTribeDetailSectionScroll<T extends string>(
  tabs: readonly TribeDetailSectionTab[],
  defaultId: T,
) {
  const [activeId, setActiveId] = useState<T>(defaultId);

  const scrollTo = useCallback((tab: TribeDetailSectionTab) => {
    setActiveId(tab.id as T);
    const target = document.querySelector(tab.anchor);
    if (!target) return;
    const top = target.getBoundingClientRect().top + window.scrollY - resolveScrollOffset();
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, []);

  const scrollToAnchor = useCallback((anchor: string) => {
    const tab = tabs.find((item) => item.anchor === anchor);
    if (tab) {
      scrollTo(tab);
      return;
    }
    const target = document.querySelector(anchor);
    if (!target) return;
    const top = target.getBoundingClientRect().top + window.scrollY - resolveScrollOffset();
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, [scrollTo, tabs]);

  /**
   * Pour l'onglet dont la section suit immédiatement une barre NON collante : défiler
   * jusqu'à la section cache la barre sous l'en-tête fixe (TRIBE-TABS-HEADER-OVERLAP-01).
   * On place donc la barre juste sous le bas mesuré de l'en-tête. En-tête introuvable ou
   * non fixe, ou barre absente : défilement habituel jusqu'à la section (`scrollTo`).
   */
  const scrollToKeepingTabBar = useCallback(
    (tab: TribeDetailSectionTab, bar: HTMLElement | null) => {
      const headerBottom = resolveFixedHeaderBottom();
      if (headerBottom === null || !bar) {
        scrollTo(tab);
        return;
      }
      setActiveId(tab.id as T);
      const top =
        bar.getBoundingClientRect().top + window.scrollY - headerBottom - TAB_BAR_GAP_BELOW_HEADER_PX;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    },
    [scrollTo],
  );

  return { activeId, setActiveId, scrollTo, scrollToAnchor, scrollToKeepingTabBar };
}
