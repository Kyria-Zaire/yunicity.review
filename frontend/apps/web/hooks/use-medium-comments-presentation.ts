"use client";

import type { LocalVideoFeedItem } from "@yunicity/types";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

import {
  readMediumCommentsMetrics,
  readMediumVideoMediaSize,
  readMediumVideoOrientation,
} from "@/lib/videos/medium-comments-metrics";
import {
  decideMediumCommentsPresentation,
  type MediumCommentsDecision,
} from "@/lib/videos/medium-comments-presentation";

const SHEET: MediumCommentsDecision = { presentation: "sheet", layout: null };

function sameDecision(a: MediumCommentsDecision, b: MediumCommentsDecision): boolean {
  return a.presentation === b.presentation && JSON.stringify(a.layout) === JSON.stringify(b.layout);
}

type UseMediumCommentsPresentationOptions = {
  stageRef: RefObject<HTMLElement | null>;
  /** Vidéo dont les commentaires ou la description sont ouverts ; `null` : rien d'ouvert. */
  video: LocalVideoFeedItem | null;
  /** Saisie en cours : une variation de hauteur seule ne change pas la présentation. */
  isInputLocked: () => boolean;
  /**
   * Appelé juste avant une bascule feuille ↔ panneau due à un redimensionnement, quand
   * le conteneur sortant, son focus et sa sélection sont encore dans le document.
   */
  onBeforeSwitch?: () => void;
};

/**
 * VIDEO-MEDIUM-RPAN-01 — feuille ou panneau (R-PAN), évalué à l'ouverture (`evaluate`,
 * appelé dans le gestionnaire d'ouverture pour que le premier rendu soit déjà le bon),
 * puis réévalué au redimensionnement et à la rotation tant qu'une vidéo est ouverte.
 *
 * Verrou de saisie : saisie focalisée et largeur hors rail inchangée → décision gardée
 * (évite une bascule si un navigateur réduit le layout à l'ouverture du clavier).
 */
export function useMediumCommentsPresentation({
  stageRef,
  video,
  isInputLocked,
  onBeforeSwitch,
}: UseMediumCommentsPresentationOptions) {
  const [decision, setDecision] = useState<MediumCommentsDecision>(SHEET);
  const lastRef = useRef<{ decision: MediumCommentsDecision; contentWidth: number } | null>(null);
  const lockRef = useRef(isInputLocked);
  lockRef.current = isInputLocked;
  const onBeforeSwitchRef = useRef(onBeforeSwitch);
  onBeforeSwitchRef.current = onBeforeSwitch;
  const videoRef = useRef(video);
  videoRef.current = video;

  const run = useCallback(
    (target: LocalVideoFeedItem | null, respectLock: boolean): MediumCommentsDecision => {
      const stage = stageRef.current;
      if (!target || !stage) {
        lastRef.current = null;
        setDecision((current) => (sameDecision(current, SHEET) ? current : SHEET));
        return SHEET;
      }
      const metrics = readMediumCommentsMetrics(stage);
      const previous = lastRef.current;
      if (
        respectLock &&
        previous &&
        lockRef.current() &&
        Math.abs(metrics.contentWidth - previous.contentWidth) < 1
      ) {
        return previous.decision;
      }
      const next = decideMediumCommentsPresentation(
        metrics,
        readMediumVideoOrientation(stage, target),
        readMediumVideoMediaSize(stage, target),
      );
      if (respectLock && previous && previous.decision.presentation !== next.presentation) {
        onBeforeSwitchRef.current?.();
      }
      lastRef.current = { decision: next, contentWidth: metrics.contentWidth };
      setDecision((current) => (sameDecision(current, next) ? current : next));
      return next;
    },
    [stageRef],
  );

  const videoId = video?.id ?? null;

  useLayoutEffect(() => {
    if (!videoId) {
      run(null, false);
      return;
    }
    if (!lastRef.current) run(videoRef.current, false);
    const stage = stageRef.current;
    const reevaluate = () => run(videoRef.current, true);
    const Observer = globalThis.ResizeObserver;
    const observer = typeof Observer === "function" ? new Observer(reevaluate) : null;
    if (stage) observer?.observe(stage);
    window.addEventListener("resize", reevaluate);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reevaluate);
    };
  }, [run, stageRef, videoId]);

  const evaluate = useCallback((target: LocalVideoFeedItem) => run(target, false), [run]);

  return {
    presentation: videoId ? decision.presentation : "sheet",
    layout: videoId ? decision.layout : null,
    evaluate,
  } as const;
}
