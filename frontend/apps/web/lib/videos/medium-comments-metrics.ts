import type { LocalVideoFeedItem } from "@yunicity/types";
import {
  resolveLocalVideoLayoutFromDims,
  type LocalVideoFeedLayout,
  type MediaFrameSize,
} from "@yunicity/utils";

import type { MediumCommentsMetrics } from "@/lib/videos/medium-comments-presentation";

/**
 * VIDEO-MEDIUM-RPAN-01 — lectures DOM de la règle R-PAN (isolées pour les tests).
 * Toutes les mesures portent sur des boîtes de **layout** : le clavier virtuel ne réduit
 * que le viewport visuel et ne doit pas faire basculer la présentation.
 */

/** Bord droit du rail citoyen medium visible (0 s'il est absent ou masqué). */
function readMediumRailRight(): number {
  const rails = document.querySelectorAll<HTMLElement>("[data-citizen-medium-rail]");
  for (const rail of Array.from(rails)) {
    const rect = rail.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return Math.max(0, rect.right);
  }
  return 0;
}

export function readMediumCommentsMetrics(stage: HTMLElement): MediumCommentsMetrics {
  const viewportWidth = document.documentElement.clientWidth;
  return {
    contentWidth: Math.max(0, viewportWidth - readMediumRailRight()),
    stageWidth: stage.clientWidth,
    stageHeight: stage.clientHeight,
  };
}

function findSlide(stage: HTMLElement, videoId: string): HTMLElement | null {
  return stage.querySelector<HTMLElement>(`[data-video-slide-id="${CSS.escape(videoId)}"]`);
}

/** Orientation : dimensions API, sinon celle qu'a résolue la diapositive (dimensions sondées). */
export function readMediumVideoOrientation(
  stage: HTMLElement,
  item: LocalVideoFeedItem,
): LocalVideoFeedLayout | null {
  const fromApi = resolveLocalVideoLayoutFromDims(item.media_width, item.media_height);
  if (fromApi) return fromApi;
  const fromSlide = findSlide(stage, item.id)?.getAttribute("data-videos-media-layout");
  return fromSlide === "portrait" || fromSlide === "landscape" ? fromSlide : null;
}

/** Ratio du média : dimensions API, sinon cadre rendu par la diapositive, sinon `null`. */
export function readMediumVideoMediaSize(
  stage: HTMLElement,
  item: LocalVideoFeedItem,
): MediaFrameSize | null {
  if (item.media_width && item.media_height && item.media_width > 0 && item.media_height > 0) {
    return { width: item.media_width, height: item.media_height };
  }
  const frame = findSlide(stage, item.id)?.querySelector<HTMLElement>("[data-videos-medium-video-frame]");
  const rect = frame?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null;
}
