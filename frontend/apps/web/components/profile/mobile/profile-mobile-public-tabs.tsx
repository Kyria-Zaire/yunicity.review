"use client";

import type { ProfileDesktopTabId } from "@yunicity/utils";
import {
  PROFILE_DESKTOP_TAB_ABOUT,
  PROFILE_DESKTOP_TAB_CONTRIBUTIONS,
  PROFILE_DESKTOP_TAB_OVERVIEW,
  PROFILE_DESKTOP_TAB_PUBLICATIONS,
  PROFILE_MOBILE_PUBLIC_TABS_LABEL,
} from "@yunicity/utils";
import { useEffect, useRef } from "react";

const PUBLIC_TABS: { id: ProfileDesktopTabId; label: string }[] = [
  { id: "overview", label: PROFILE_DESKTOP_TAB_OVERVIEW },
  { id: "publications", label: PROFILE_DESKTOP_TAB_PUBLICATIONS },
  { id: "contributions", label: PROFILE_DESKTOP_TAB_CONTRIBUTIONS },
  { id: "about", label: PROFILE_DESKTOP_TAB_ABOUT },
];

/** Marge laissée entre l'onglet ramené et le bord de la barre. */
const TAB_EDGE_GAP_PX = 8;

/**
 * Position horizontale à donner à la liste pour que `tab` soit entièrement visible, ou `null`
 * s'il l'est déjà (aucun déplacement). Calcul en coordonnées de la liste, à partir des
 * rectangles rendus : indépendant de tout parent positionné.
 */
export function resolveTabScrollLeft(list: HTMLElement, tab: HTMLElement): number | null {
  const listRect = list.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  const tabLeft = tabRect.left - listRect.left + list.scrollLeft;
  const tabRight = tabLeft + tabRect.width;
  const viewLeft = list.scrollLeft;
  const viewRight = viewLeft + list.clientWidth;
  const maxLeft = Math.max(0, list.scrollWidth - list.clientWidth);
  if (tabLeft < viewLeft - 0.5) {
    return Math.max(0, Math.round(tabLeft - TAB_EDGE_GAP_PX));
  }
  if (tabRight > viewRight + 0.5) {
    return Math.min(maxLeft, Math.round(tabRight - list.clientWidth + TAB_EDGE_GAP_PX));
  }
  return null;
}

type ProfileMobilePublicTabsProps = {
  activeTab: ProfileDesktopTabId;
  onChange: (tab: ProfileDesktopTabId) => void;
};

/**
 * Onglets du profil public mobile : largeur NATURELLE et défilement horizontal.
 * `ProfileMediumTabs` (partagé par medium et le header compact du propriétaire) partage la
 * largeur à parts égales, ce qui faisait se chevaucher les libellés sous 640 px ; il n'est
 * pas modifié.
 */
export function ProfileMobilePublicTabs({ activeTab, onChange }: ProfileMobilePublicTabsProps) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  // L'onglet actif reste entièrement visible dans la barre. Seul le défilement HORIZONTAL de
  // la liste est ajusté, et seulement si l'onglet est partiellement masqué : ni la page ni
  // aucun autre ancêtre ne défile (contrairement à `scrollIntoView`).
  useEffect(() => {
    const list = listRef.current;
    const tab = activeRef.current;
    if (!list || !tab) return;
    const nextLeft = resolveTabScrollLeft(list, tab);
    if (nextLeft === null) return;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof list.scrollTo === "function") {
      list.scrollTo({ left: nextLeft, behavior: reduceMotion ? "auto" : "smooth" });
    } else {
      list.scrollLeft = nextLeft;
    }
  }, [activeTab]);

  return (
    <nav
      aria-label={PROFILE_MOBILE_PUBLIC_TABS_LABEL}
      className="mt-4 border-t border-neutral-200"
      data-profile-mobile-public-tabs=""
    >
      <ul
        ref={listRef}
        className="flex overflow-x-auto px-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {PUBLIC_TABS.map((tab) => {
          const active = tab.id === activeTab;
          return (
            <li key={tab.id} className="shrink-0">
              <button
                ref={active ? activeRef : undefined}
                type="button"
                onClick={() => onChange(tab.id)}
                aria-current={active ? "page" : undefined}
                className={`relative min-h-11 whitespace-nowrap px-3 py-3 text-sm font-semibold transition-colors ${
                  active ? "text-yunicity-primary" : "text-neutral-500 hover:text-neutral-800"
                }`}
              >
                {tab.label}
                {active ? (
                  <span
                    className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-yunicity-primary"
                    aria-hidden
                  />
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
