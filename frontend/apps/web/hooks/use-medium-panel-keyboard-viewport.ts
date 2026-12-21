"use client";

import { useLayoutEffect, type RefObject } from "react";

import { Z_INDEX } from "@/lib/layout/z-index";

/** Marge entre le panneau et les bords du viewport visuel quand le clavier est ouvert (M6b). */
const KEYBOARD_PANEL_MARGIN_PX = 16;

const ANCHORED_PROPERTIES = ["position", "top", "left", "width", "height", "zIndex"] as const;
type AnchoredProperty = (typeof ANCHORED_PROPERTIES)[number];
type SavedStyles = Record<AnchoredProperty, string>;

function saveStyles(panel: HTMLElement): SavedStyles {
  return {
    position: panel.style.position,
    top: panel.style.top,
    left: panel.style.left,
    width: panel.style.width,
    height: panel.style.height,
    zIndex: panel.style.zIndex,
  };
}

/** Restaure les styles en ligne d'origine (posés par React : place du panneau dans le stage). */
function restoreStyles(panel: HTMLElement, saved: SavedStyles) {
  for (const property of ANCHORED_PROPERTIES) panel.style[property] = saved[property];
  panel.removeAttribute("data-videos-medium-rpan-keyboard");
}

/**
 * VIDEO-MEDIUM-RPAN-01 — panneau medium et clavier virtuel (M6b) : tant que la saisie a le
 * focus et que le viewport **visuel** est réduit par le clavier, le panneau est ancré en
 * haut de la zone visible, raccourci, saisie et fermeture visibles.
 *
 * Distinct du hook de la feuille (`video-comments-sheet.tsx`), qui n'est pas modifié.
 * Ne combat pas un zoom manuel (`scale > 1`). Vérifiable seulement sur appareil (RC-M2).
 */
export function useMediumPanelKeyboardViewport(panelRef: RefObject<HTMLElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const vv = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!active || !panel || !vv) return;

    const saved = saveStyles(panel);
    const resting = panel.getBoundingClientRect();
    const sync = () => {
      const keyboardInset = window.innerHeight - vv.height - vv.offsetTop;
      if (vv.scale > 1.01 || keyboardInset <= 1) {
        restoreStyles(panel, saved);
        return;
      }
      const available = Math.max(0, vv.height - 2 * KEYBOARD_PANEL_MARGIN_PX);
      panel.style.position = "fixed";
      panel.style.top = `${Math.round(vv.offsetTop + KEYBOARD_PANEL_MARGIN_PX)}px`;
      panel.style.left = `${Math.round(resting.left)}px`;
      panel.style.width = `${Math.round(resting.width)}px`;
      panel.style.height = `${Math.round(Math.min(resting.height, available))}px`;
      panel.style.zIndex = String(Z_INDEX.VIDEO_COMMENTS);
      panel.setAttribute("data-videos-medium-rpan-keyboard", "");
    };

    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      restoreStyles(panel, saved);
    };
  }, [active, panelRef]);
}
