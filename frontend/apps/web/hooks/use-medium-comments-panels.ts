"use client";

import type { LocalVideoFeedItem } from "@yunicity/types";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";

import { useCommentDrafts } from "@/hooks/use-comment-drafts";
import { useMediumCommentsPresentation } from "@/hooks/use-medium-comments-presentation";
import {
  armComposerSelectionRestore,
  findSlideCommentsButton,
  focusIfConnected,
  isCommentsComposerFocused,
  isFocusInMediumPanel,
  readMediumFocusSnapshot,
  type MediumFocusSnapshot,
  type MediumSidePanelInitialFocus,
} from "@/lib/videos/medium-panel-focus";

type UseMediumCommentsPanelsOptions = {
  feedItems: readonly LocalVideoFeedItem[];
  activeVideoId: string | null;
  stageRef: RefObject<HTMLElement | null>;
  /** Déclencheur « plus » / « … » partagé avec le menu du fil. */
  panelTriggerRef: MutableRefObject<HTMLElement | null>;
};

/**
 * VIDEO-MEDIUM-RPAN-01 — état des commentaires et de la description du fil medium :
 * feuille ou panneau (R-PAN), brouillons par vidéo (gardés à la bascule, effacés à une
 * fermeture explicite — D-c), panneau fermé quand la vidéo active change (D-a), focus
 * rendu au déclencheur à la fermeture. Bascule : la cible de focus (saisie et sa
 * sélection, Fermer, conteneur) est relevée avant le démontage et reportée sur
 * l'équivalent du nouveau conteneur ; la saisie n'est focalisée que si elle l'était.
 */
export function useMediumCommentsPanels({
  feedItems,
  activeVideoId,
  stageRef,
  panelTriggerRef,
}: UseMediumCommentsPanelsOptions) {
  const [commentsVideoId, setCommentsVideoId] = useState<string | null>(null);
  const [descriptionVideoId, setDescriptionVideoId] = useState<string | null>(null);
  const commentsTriggerRef = useRef<HTMLElement | null>(null);
  /** `null` : conteneur monté par une ouverture ; sinon, par une bascule. */
  const [switchFocus, setSwitchFocus] = useState<MediumFocusSnapshot | null>(null);
  const disarmSelectionRef = useRef<(() => void) | null>(null);
  const { getDraft, setDraft, clearDraft } = useCommentDrafts();

  const commentsVideo = useMemo(
    () => feedItems.find((item) => item.id === commentsVideoId) ?? null,
    [commentsVideoId, feedItems],
  );
  const descriptionVideo = useMemo(
    () => feedItems.find((item) => item.id === descriptionVideoId) ?? null,
    [descriptionVideoId, feedItems],
  );
  const openVideo = commentsVideo ?? descriptionVideo;
  const openVideoId = openVideo?.id ?? null;

  const disarmSelection = useCallback(() => {
    disarmSelectionRef.current?.();
    disarmSelectionRef.current = null;
  }, []);

  const resetSwitchFocus = useCallback(() => {
    disarmSelection();
    setSwitchFocus(null);
  }, [disarmSelection]);

  const captureSwitchFocus = useCallback(() => {
    const snapshot = readMediumFocusSnapshot(document.activeElement);
    disarmSelection();
    if (snapshot.selection) disarmSelectionRef.current = armComposerSelectionRestore(snapshot.selection);
    setSwitchFocus(snapshot);
  }, [disarmSelection]);

  useEffect(() => disarmSelection, [disarmSelection]);

  const rpan = useMediumCommentsPresentation({
    stageRef,
    video: openVideo,
    isInputLocked: isCommentsComposerFocused,
    onBeforeSwitch: captureSwitchFocus,
  });
  const evaluatePresentation = rpan.evaluate;
  const panelLayout = rpan.presentation === "panel" ? rpan.layout : null;
  const panelMode = panelLayout != null;

  const openComments = useCallback(
    (videoId: string) => {
      const target = feedItems.find((item) => item.id === videoId);
      if (!target) return;
      const active = document.activeElement;
      commentsTriggerRef.current =
        active instanceof HTMLElement && stageRef.current?.contains(active)
          ? active
          : findSlideCommentsButton(stageRef.current, videoId);
      resetSwitchFocus();
      evaluatePresentation(target);
      setDescriptionVideoId(null);
      setCommentsVideoId(videoId);
    },
    [evaluatePresentation, feedItems, resetSwitchFocus, stageRef],
  );

  const openDescription = useCallback(
    (videoId: string, trigger: HTMLElement) => {
      const target = feedItems.find((item) => item.id === videoId);
      if (!target) return;
      panelTriggerRef.current = trigger;
      resetSwitchFocus();
      evaluatePresentation(target);
      if (commentsVideoId) clearDraft(commentsVideoId);
      setCommentsVideoId(null);
      setDescriptionVideoId(videoId);
    },
    [clearDraft, commentsVideoId, evaluatePresentation, feedItems, panelTriggerRef, resetSwitchFocus],
  );

  /**
   * Fermeture explicite (✕, Échap, feuille fermée) : brouillon de la vidéo effacé (D-c).
   * Panneau : focus rendu ici au déclencheur. Feuille : rendu par la primitive, via
   * `commentsTriggerRef` (cible explicite, WebKit ne focalisant pas le bouton cliqué).
   */
  const closeComments = useCallback(
    (fromPanel: boolean) => {
      if (commentsVideoId) clearDraft(commentsVideoId);
      if (fromPanel) focusIfConnected(commentsTriggerRef.current);
      resetSwitchFocus();
      setCommentsVideoId(null);
    },
    [clearDraft, commentsVideoId, resetSwitchFocus],
  );

  const closeDescription = useCallback(
    (fromPanel: boolean) => {
      if (fromPanel) focusIfConnected(panelTriggerRef.current);
      resetSwitchFocus();
      setDescriptionVideoId(null);
    },
    [panelTriggerRef, resetSwitchFocus],
  );

  // D-a : en mode panneau, la vidéo active change → panneau fermé, brouillon effacé.
  useEffect(() => {
    if (!panelMode || !openVideoId || !activeVideoId || activeVideoId === openVideoId) return;
    const focusWasInPanel = isFocusInMediumPanel();
    if (commentsVideoId) clearDraft(commentsVideoId);
    resetSwitchFocus();
    setCommentsVideoId(null);
    setDescriptionVideoId(null);
    if (focusWasInPanel) focusIfConnected(findSlideCommentsButton(stageRef.current, activeVideoId));
  }, [activeVideoId, clearDraft, commentsVideoId, openVideoId, panelMode, resetSwitchFocus, stageRef]);

  /** Lu par le panneau à son montage (ouverture → titre ; bascule → cible équivalente). */
  const resolvePanelFocus = useCallback((): MediumSidePanelInitialFocus => {
    if (!switchFocus || switchFocus.target === "container") return "title";
    return switchFocus.target;
  }, [switchFocus]);

  return {
    commentsVideo,
    descriptionVideo,
    /** Vidéo suspendue par un panneau ouvert (pause, reprise conditionnelle). */
    openPanelVideoId: commentsVideoId ?? descriptionVideoId,
    presentation: openVideoId ? rpan.presentation : null,
    panelLayout,
    /** Rendu de bascule feuille → panneau : la feuille se ferme sans rendre le focus. */
    sheetMayRestoreFocus: rpan.presentation !== "panel",
    /** Bascule panneau → feuille, saisie focalisée : la feuille s'ouvre sur sa saisie. */
    sheetInitialFocus: switchFocus?.target === "composer" ? ("composer" as const) : ("default" as const),
    commentsTriggerRef,
    openComments,
    openDescription,
    closeComments,
    closeDescription,
    resolvePanelFocus,
    getDraft,
    setDraft,
  } as const;
}

export type MediumCommentsPanelsState = ReturnType<typeof useMediumCommentsPanels>;
