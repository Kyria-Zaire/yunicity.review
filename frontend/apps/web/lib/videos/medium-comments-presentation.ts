import {
  LOCAL_VIDEO_FALLBACK_PORTRAIT,
  MEDIUM_SIDE_COLUMN_GAP_PX,
  MEDIUM_SIDE_COLUMN_WIDTH_PX,
  fitMediaFrameInBox,
  type LocalVideoFeedLayout,
  type MediaFrameSize,
} from "@yunicity/utils";

/**
 * VIDEO-MEDIUM-RPAN-01 — règle R-PAN (PRD-VIDEO-REFONTE-01 §5.6) et place du panneau.
 * Fonctions pures : aucune lecture du DOM ici (voir `medium-comments-metrics.ts`).
 */

/** Largeur hors rail minimale pour le panneau (PRD §5.6). */
export const MEDIUM_RPAN_MIN_CONTENT_WIDTH_PX = 794;
/** Hauteur minimale du cadre vidéo pour le panneau (PRD §5.6). */
export const MEDIUM_RPAN_MIN_PLAYER_HEIGHT_PX = 480;
/** Largeur minimale de la vidéo portrait 9:16 à côté du panneau (PRD §5.6 : 270 × 480). */
export const MEDIUM_RPAN_MIN_VIDEO_WIDTH_PX = 270;
export const MEDIUM_RPAN_PANEL_WIDTH_PX = 380;
/** Écart colonne d'actions → panneau (PRD §5.6). */
export const MEDIUM_RPAN_PANEL_GAP_PX = 24;
/** Retrait du cadre dans le stage (`px-1.5 py-1.5` de la scène portrait medium, lot 5). */
export const MEDIUM_STAGE_FRAME_INSET_PX = 6;

export type MediumCommentsPresentation = "sheet" | "panel";

export type MediumCommentsMetrics = {
  /** Largeur rendue de la zone de contenu à droite du rail citoyen. */
  contentWidth: number;
  /** Boîte de layout de `.videos-medium-vertical-stage`. */
  stageWidth: number;
  stageHeight: number;
};

export type MediumPanelLayout = {
  /** Boîte du fil (conteneur défilant), coordonnées du stage. */
  feedLeft: number;
  feedWidth: number;
  /** Cadre vidéo attendu, coordonnées du stage. */
  videoLeft: number;
  video: MediaFrameSize;
  panelLeft: number;
  panelTop: number;
  panelWidth: number;
  panelHeight: number;
};

/** Largeur réservée à droite du cadre : écart, actions, écart, panneau. */
const RESERVED_RIGHT_OF_VIDEO_PX =
  MEDIUM_SIDE_COLUMN_GAP_PX +
  MEDIUM_SIDE_COLUMN_WIDTH_PX +
  MEDIUM_RPAN_PANEL_GAP_PX +
  MEDIUM_RPAN_PANEL_WIDTH_PX;

/** Hauteur disponible pour le cadre vidéo dans le stage. */
export function mediumPlayerHeight(stageHeight: number): number {
  return Math.max(0, stageHeight - 2 * MEDIUM_STAGE_FRAME_INSET_PX);
}

/**
 * Place de la vidéo, des actions et du panneau dans le stage (groupe centré, maquette M6).
 * `null` si le groupe ne tient pas : la présentation retombe alors sur la feuille.
 */
export function computeMediumPanelLayout(
  stageWidth: number,
  stageHeight: number,
  media: MediaFrameSize | null,
): MediumPanelLayout | null {
  const innerWidth = stageWidth - 2 * MEDIUM_STAGE_FRAME_INSET_PX;
  const innerHeight = mediumPlayerHeight(stageHeight);
  const ratioSource = media && media.width > 0 && media.height > 0 ? media : LOCAL_VIDEO_FALLBACK_PORTRAIT;
  const video = fitMediaFrameInBox(
    innerWidth - RESERVED_RIGHT_OF_VIDEO_PX,
    innerHeight,
    ratioSource.width,
    ratioSource.height,
  );
  if (video.width <= 0 || video.height <= 0) return null;

  const groupWidth = video.width + RESERVED_RIGHT_OF_VIDEO_PX;
  const slack = innerWidth - groupWidth;
  if (slack < 0) return null;

  const feedLeft = Math.floor(slack / 2);
  const videoLeft = feedLeft + MEDIUM_STAGE_FRAME_INSET_PX;
  const actionsRight = videoLeft + video.width + MEDIUM_SIDE_COLUMN_GAP_PX + MEDIUM_SIDE_COLUMN_WIDTH_PX;
  return {
    feedLeft,
    feedWidth:
      video.width + MEDIUM_SIDE_COLUMN_GAP_PX + MEDIUM_SIDE_COLUMN_WIDTH_PX + 2 * MEDIUM_STAGE_FRAME_INSET_PX,
    videoLeft,
    video,
    panelLeft: actionsRight + MEDIUM_RPAN_PANEL_GAP_PX,
    panelTop: MEDIUM_STAGE_FRAME_INSET_PX,
    panelWidth: MEDIUM_RPAN_PANEL_WIDTH_PX,
    panelHeight: innerHeight,
  };
}

/**
 * R-PAN : panneau si la vidéo est **portrait** (décision de Kyria : paysage → feuille),
 * largeur hors rail ≥ 794 et hauteur du lecteur ≥ 480. Orientation inconnue → feuille.
 */
export function resolveMediumCommentsPresentation(input: {
  contentWidth: number;
  playerHeight: number;
  orientation: LocalVideoFeedLayout | null;
}): MediumCommentsPresentation {
  if (input.orientation !== "portrait") return "sheet";
  if (input.contentWidth < MEDIUM_RPAN_MIN_CONTENT_WIDTH_PX) return "sheet";
  if (input.playerHeight < MEDIUM_RPAN_MIN_PLAYER_HEIGHT_PX) return "sheet";
  return "panel";
}

export type MediumCommentsDecision = {
  presentation: MediumCommentsPresentation;
  layout: MediumPanelLayout | null;
};

/**
 * Règle + garde géométrique : jamais de panneau qui déborderait du stage, ni qui réduirait
 * la vidéo sous le minimum R-PAN (270 de large ou 480 de haut) si le stage réel est plus
 * étroit que ce que la largeur hors rail laisse supposer.
 */
export function decideMediumCommentsPresentation(
  metrics: MediumCommentsMetrics,
  orientation: LocalVideoFeedLayout | null,
  media: MediaFrameSize | null,
): MediumCommentsDecision {
  const presentation = resolveMediumCommentsPresentation({
    contentWidth: metrics.contentWidth,
    playerHeight: mediumPlayerHeight(metrics.stageHeight),
    orientation,
  });
  if (presentation === "sheet") return { presentation, layout: null };
  const layout = computeMediumPanelLayout(metrics.stageWidth, metrics.stageHeight, media);
  const videoKeepsMinimum =
    layout != null &&
    (layout.video.width >= MEDIUM_RPAN_MIN_VIDEO_WIDTH_PX ||
      layout.video.height >= MEDIUM_RPAN_MIN_PLAYER_HEIGHT_PX);
  return layout && videoKeepsMinimum ? { presentation, layout } : { presentation: "sheet", layout: null };
}
