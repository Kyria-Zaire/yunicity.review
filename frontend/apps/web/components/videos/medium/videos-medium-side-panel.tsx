"use client";

import { X } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";

import { useMediumPanelKeyboardViewport } from "@/hooks/use-medium-panel-keyboard-viewport";
import type { MediumPanelLayout } from "@/lib/videos/medium-comments-presentation";
import type { MediumSidePanelInitialFocus } from "@/lib/videos/medium-panel-focus";
import { VIDEO_IMMERSIVE_FOCUS } from "@/lib/videos/video-playback-a11y";

type VideosMediumSidePanelProps = {
  kind: "comments" | "description";
  title: string;
  count?: number | null;
  closeLabel: string;
  layout: MediumPanelLayout;
  /** Lu une fois, au montage : distingue une ouverture d'une bascule feuille → panneau. */
  resolveInitialFocus: () => MediumSidePanelInitialFocus;
  onClose: () => void;
  children: ReactNode;
};

function isComposer(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.matches("input, textarea");
}

/**
 * VIDEO-MEDIUM-RPAN-01 — panneau latéral medium (M6, M6b, M7) : `aside` non modal à droite
 * des actions, dans le stage. Échap ferme s'il n'y a pas de couche plus haute (menu « … »,
 * signalement : surfaces `OverlayPanel`). Le retour du focus est géré par l'appelant.
 */
export function VideosMediumSidePanel({
  kind,
  title,
  count = null,
  closeLabel,
  layout,
  resolveInitialFocus,
  onClose,
  children,
}: VideosMediumSidePanelProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const resolveInitialFocusRef = useRef(resolveInitialFocus);

  useMediumPanelKeyboardViewport(panelRef, composerFocused);

  // Effet passif (pas de layout) : lors d'une bascule feuille → panneau, la feuille rend
  // l'application `inert` jusqu'à son nettoyage passif, qui précède les montages passifs.
  useEffect(() => {
    const initialFocus = resolveInitialFocusRef.current();
    if (initialFocus === "none") return;
    const target =
      initialFocus === "composer"
        ? panelRef.current?.querySelector<HTMLElement>("input, textarea")
        : initialFocus === "close"
          ? closeRef.current
          : null;
    (target ?? titleRef.current)?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("[data-yunicity-overlay]")) return;
      event.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <aside
      ref={panelRef}
      aria-labelledby={titleId}
      data-videos-medium-rpan-panel={kind}
      className="absolute flex flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white"
      style={{
        left: layout.panelLeft,
        top: layout.panelTop,
        width: layout.panelWidth,
        height: layout.panelHeight,
      }}
      onFocus={(event: FocusEvent<HTMLElement>) => setComposerFocused(isComposer(event.target))}
      onBlur={(event: FocusEvent<HTMLElement>) => {
        if (!isComposer(event.relatedTarget)) setComposerFocused(false);
      }}
    >
      <div className="flex shrink-0 items-center justify-between border-b border-neutral-200 py-2 pl-5 pr-2">
        <h2
          ref={titleRef}
          id={titleId}
          tabIndex={-1}
          className="text-[17px] font-bold text-neutral-900 outline-none"
        >
          {title}
          {count != null ? (
            <>
              {" "}
              <span className="font-semibold text-[#6B7280]">{count}</span>
            </>
          ) : null}
        </h2>
        <button
          ref={closeRef}
          type="button"
          data-videos-medium-rpan-close=""
          aria-label={closeLabel}
          onClick={onClose}
          className={`flex h-11 w-11 items-center justify-center text-neutral-700 ${VIDEO_IMMERSIVE_FOCUS}`}
        >
          <X className="h-5 w-5" aria-hidden />
        </button>
      </div>
      <div
        className={
          kind === "description"
            ? "min-h-0 flex-1 overflow-y-auto px-5 pt-4"
            : "flex min-h-0 flex-1 flex-col"
        }
      >
        {children}
      </div>
    </aside>
  );
}
