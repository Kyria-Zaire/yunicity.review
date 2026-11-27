"use client";

import { VIDEOS_MOBILE_DESCRIPTION_CLOSE, VIDEOS_MOBILE_DESCRIPTION_TITLE } from "@yunicity/utils";
import type { RefObject } from "react";

import { LocalVideoDescriptionSheet } from "@/components/videos/local-video-description-sheet";
import { VideosMediumSidePanel } from "@/components/videos/medium/videos-medium-side-panel";
import { VideoCommentsSheet } from "@/components/videos/video-comments-sheet";
import type { MediumCommentsPanelsState } from "@/hooks/use-medium-comments-panels";

const COMMENTS_TITLE = "Commentaires";
const COMMENTS_CLOSE_LABEL = "Fermer les commentaires";

type SurfacesProps = {
  panels: MediumCommentsPanelsState;
  onCommentCountDelta: (videoId: string, delta: number) => void;
};

/** VIDEO-MEDIUM-RPAN-01 — panneaux latéraux, rendus **dans** le stage (M6, M7). */
export function VideosMediumSidePanels({ panels, onCommentCountDelta }: SurfacesProps) {
  const { panelLayout, commentsVideo, descriptionVideo } = panels;
  if (!panelLayout) return null;
  return (
    <>
      {commentsVideo ? (
        <VideosMediumSidePanel
          key="comments"
          kind="comments"
          title={COMMENTS_TITLE}
          count={commentsVideo.comment_count}
          closeLabel={COMMENTS_CLOSE_LABEL}
          layout={panelLayout}
          resolveInitialFocus={panels.resolvePanelFocus}
          onClose={() => panels.closeComments(true)}
        >
          <VideoCommentsSheet
            open
            video={commentsVideo}
            presentation="panel"
            onClose={() => panels.closeComments(true)}
            onCommentCountDelta={onCommentCountDelta}
            draft={panels.getDraft(commentsVideo.id)}
            onDraftChange={(value) => panels.setDraft(commentsVideo.id, value)}
          />
        </VideosMediumSidePanel>
      ) : null}
      {descriptionVideo ? (
        <VideosMediumSidePanel
          key="description"
          kind="description"
          title={VIDEOS_MOBILE_DESCRIPTION_TITLE}
          closeLabel={VIDEOS_MOBILE_DESCRIPTION_CLOSE}
          layout={panelLayout}
          resolveInitialFocus={panels.resolvePanelFocus}
          onClose={() => panels.closeDescription(true)}
        >
          <LocalVideoDescriptionSheet
            video={descriptionVideo}
            presentation="panel"
            onClose={() => panels.closeDescription(true)}
          />
        </VideosMediumSidePanel>
      ) : null}
    </>
  );
}

/*
 * VIDEO-MEDIUM-RPAN-01 — feuilles Lot 4 (toujours montées : la primitive pose le focus à la
 * transition fermé → ouvert). En mode panneau elles restent fermées ; lors d'une bascule
 * vers le panneau, elles se ferment **sans** rendre le focus au déclencheur. Fermeture
 * explicite : focus rendu au déclencheur de la vidéo (bouton Commenter, bouton « plus »).
 * Deux composants : l'ordre des portails (description, menu « … », commentaires) est conservé.
 */

export function VideosMediumDescriptionSheet({
  panels,
  returnFocusRef,
}: {
  panels: MediumCommentsPanelsState;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  return (
    <LocalVideoDescriptionSheet
      video={panels.panelLayout ? null : panels.descriptionVideo}
      returnFocusRef={returnFocusRef}
      restoreFocus={panels.sheetMayRestoreFocus}
      onClose={() => panels.closeDescription(false)}
    />
  );
}

export function VideosMediumCommentsSheet({ panels, onCommentCountDelta }: SurfacesProps) {
  const { panelLayout, commentsVideo } = panels;
  return (
    <VideoCommentsSheet
      open={!panelLayout && Boolean(commentsVideo)}
      video={panelLayout ? null : commentsVideo}
      onClose={() => panels.closeComments(false)}
      onCommentCountDelta={onCommentCountDelta}
      returnFocusRef={panels.commentsTriggerRef}
      restoreFocus={panels.sheetMayRestoreFocus}
      initialFocus={panels.sheetInitialFocus}
      draft={commentsVideo ? panels.getDraft(commentsVideo.id) : undefined}
      onDraftChange={commentsVideo ? (value) => panels.setDraft(commentsVideo.id, value) : undefined}
    />
  );
}
