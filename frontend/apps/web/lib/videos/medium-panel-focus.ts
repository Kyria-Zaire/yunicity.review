/**
 * VIDEO-MEDIUM-RPAN-01 — repères de focus des commentaires / description medium.
 * Servent à conserver la cible de focus lors d'une bascule feuille ↔ panneau (le
 * conteneur précédent est démonté) et à rendre le focus au déclencheur à la fermeture.
 */

const PANEL_SELECTOR = "[data-videos-medium-rpan-panel]";
const PANEL_CLOSE_SELECTOR = "[data-videos-medium-rpan-close]";
const SHEET_SELECTOR = '[data-yunicity-overlay="bottom"]';
const SHEET_DIALOG_SELECTOR = `${SHEET_SELECTOR} [role="dialog"]`;
const COMPOSER_SELECTOR = "input, textarea";

type ComposerElement = HTMLInputElement | HTMLTextAreaElement;

export type ComposerSelection = {
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
};

/** Où était le focus au moment d'une bascule, dans le conteneur qui va être démonté. */
export type MediumFocusSnapshot = {
  target: "composer" | "close" | "container" | "none";
  /** Sélection de la saisie, seulement quand la cible est la saisie. */
  selection: ComposerSelection | null;
};

/** Focus posé au montage du panneau : ouverture → titre ; bascule → cible équivalente. */
export type MediumSidePanelInitialFocus = "title" | "composer" | "close" | "none";

const NO_FOCUS: MediumFocusSnapshot = { target: "none", selection: null };

function isComposerElement(target: EventTarget | null): target is ComposerElement {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

function readSelection(element: ComposerElement): ComposerSelection | null {
  const { selectionStart, selectionEnd, selectionDirection } = element;
  if (selectionStart == null || selectionEnd == null) return null;
  return {
    start: selectionStart,
    end: selectionEnd,
    direction: selectionDirection === "backward" || selectionDirection === "forward" ? selectionDirection : "none",
  };
}

/**
 * Lit la cible de focus dans le panneau ou la feuille ouverts. À appeler **avant** la
 * bascule, quand le conteneur et sa sélection sont encore dans le document.
 * Fermer de la feuille : premier bouton du dialogue — l'en-tête `OverlayPanel`
 * précède le corps, et c'est aussi la cible par défaut de la primitive à l'ouverture.
 */
export function readMediumFocusSnapshot(active: Element | null): MediumFocusSnapshot {
  if (!(active instanceof HTMLElement)) return NO_FOCUS;
  const panel = active.closest(PANEL_SELECTOR);
  const sheetDialog = panel ? null : active.closest(SHEET_DIALOG_SELECTOR);
  if (!panel && !sheetDialog) return NO_FOCUS;
  if (isComposerElement(active)) {
    return { target: "composer", selection: readSelection(active) };
  }
  const isClose = panel
    ? active.matches(PANEL_CLOSE_SELECTOR)
    : sheetDialog?.querySelector("button") === active;
  return { target: isClose ? "close" : "container", selection: null };
}

function applySelection(element: ComposerElement, selection: ComposerSelection): void {
  const max = element.value.length;
  element.setSelectionRange(Math.min(selection.start, max), Math.min(selection.end, max), selection.direction);
}

/**
 * Rétablit la sélection sur la saisie du nouveau conteneur au **premier** focus qui suit
 * la bascule, quel que soit l'auteur de ce focus (panneau, ou primitive de la feuille).
 * Le premier focus ailleurs désarme sans rien toucher. Réappliquée une image plus tard :
 * un moteur peut poser sa sélection par défaut après les événements de focus.
 * Retourne la fonction de désarmement.
 */
export function armComposerSelectionRestore(selection: ComposerSelection): () => void {
  let frame = 0;
  const onFocusIn = (event: FocusEvent) => {
    document.removeEventListener("focusin", onFocusIn);
    const target = event.target;
    if (!isComposerElement(target) || !target.closest(`${PANEL_SELECTOR}, ${SHEET_SELECTOR}`)) return;
    applySelection(target, selection);
    frame = window.requestAnimationFrame(() => {
      if (document.activeElement === target) applySelection(target, selection);
    });
  };
  document.addEventListener("focusin", onFocusIn);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    window.cancelAnimationFrame(frame);
  };
}

/** Saisie de commentaire focalisée (feuille ou panneau) : verrou de bascule R-PAN. */
export function isCommentsComposerFocused(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    active.matches(COMPOSER_SELECTOR) &&
    active.closest("[data-videos-comments-presentation]") != null
  );
}

export function isFocusInMediumPanel(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && active.closest(PANEL_SELECTOR) != null;
}

/** Bouton Commenter d'une diapositive (repli quand WebKit n'a pas focalisé le bouton cliqué). */
export function findSlideCommentsButton(root: HTMLElement | null, videoId: string): HTMLElement | null {
  return (
    root?.querySelector<HTMLElement>(
      `[data-video-slide-id="${CSS.escape(videoId)}"] [data-videos-action="comments"]`,
    ) ?? null
  );
}

export function focusIfConnected(element: HTMLElement | null): boolean {
  if (!element?.isConnected) return false;
  element.focus({ preventScroll: true });
  return true;
}
