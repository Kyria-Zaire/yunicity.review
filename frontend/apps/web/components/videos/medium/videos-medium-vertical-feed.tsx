"use client";

import type { LocalVideoFeedItem } from "@yunicity/types";
import {
  LOCAL_VIDEO_DEFAULT_MUTED,
  reorderLocalVideoFeedForFocus,
} from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { LocalVideoFeedViewport } from "@/components/videos/local-video-feed-viewport";
import { LocalVideoMoreMenu } from "@/components/videos/local-video-more-menu";
import {
  VideosMediumCommentsSheet,
  VideosMediumDescriptionSheet,
  VideosMediumSidePanels,
} from "@/components/videos/medium/videos-medium-comments-surfaces";
import { useMediumCommentsPanels } from "@/hooks/use-medium-comments-panels";
import { useActiveReportVideoId } from "@/lib/videos/active-report-video-context";

type VideosMediumVerticalFeedProps = {
  items: readonly LocalVideoFeedItem[];
  /** Identifiant issu de `?video=` — placé en tête sans doublon. */
  focusVideoId?: string | null;
  /** Affiche le badge « Vidéo partagée » tant que le focus URL est actif. */
  sharedEntry?: boolean;
  processingErrors?: Record<string, string | null | undefined>;
  onDismissProcessing?: (videoId: string) => void;
  onToggleLike: (item: LocalVideoFeedItem) => void;
  onShare: (item: LocalVideoFeedItem) => void;
  onOpenReport: (videoId: string) => void;
  onCommentCountDelta: (videoId: string, delta: number) => void;
  onLoadMore?: () => void;
};

/**
 * VIDEO-REFONTE-L5-MEDIUM-01 — fil vertical medium (640–1023).
 * Rail citoyen + hero-header restent dans le shell ; ce composant remplace le catalogue.
 * Réutilise `LocalVideoFeedViewport` (snap / autoplay) sans hook immersif Safari mobile.
 *
 * VIDEO-MEDIUM-RPAN-01 — commentaires et description en panneau latéral (R-PAN, vidéo
 * portrait) ou en feuille : `useMediumCommentsPanels`.
 */
export function VideosMediumVerticalFeed({
  items,
  focusVideoId = null,
  sharedEntry = false,
  processingErrors = {},
  onDismissProcessing,
  onToggleLike,
  onShare,
  onOpenReport,
  onCommentCountDelta,
  onLoadMore,
}: VideosMediumVerticalFeedProps) {
  const feedItems = useMemo(
    () => reorderLocalVideoFeedForFocus(items, focusVideoId),
    [focusVideoId, items],
  );
  const [programmaticFocusId, setProgrammaticFocusId] = useState<string | null>(focusVideoId);
  const [activeVideoId, setActiveVideoId] = useState<string | null>(
    focusVideoId ?? feedItems[0]?.id ?? null,
  );
  const [moreVideoId, setMoreVideoId] = useState<string | null>(null);
  const panelTriggerRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const activeReportVideoId = useActiveReportVideoId();
  const [isMuted, setIsMuted] = useState(LOCAL_VIDEO_DEFAULT_MUTED);
  const [pointerOverFeed, setPointerOverFeed] = useState(false);
  const panels = useMediumCommentsPanels({ feedItems, activeVideoId, stageRef, panelTriggerRef });
  const { panelLayout } = panels;

  useEffect(() => {
    setProgrammaticFocusId(focusVideoId);
    if (focusVideoId) setActiveVideoId(focusVideoId);
  }, [focusVideoId]);

  const panelSuspendedId = panels.openPanelVideoId ?? moreVideoId ?? activeReportVideoId;
  const suspendedVideoId = panelSuspendedId;

  const activeIndex = useMemo(() => {
    if (!activeVideoId) return -1;
    return feedItems.findIndex((item) => item.id === activeVideoId);
  }, [activeVideoId, feedItems]);

  const goRelative = useCallback(
    (delta: number) => {
      if (activeIndex < 0) return;
      const next = feedItems[activeIndex + delta];
      if (!next) return;
      setProgrammaticFocusId(next.id);
      setActiveVideoId(next.id);
      if (activeIndex + delta >= feedItems.length - 2) {
        onLoadMore?.();
      }
    },
    [activeIndex, feedItems, onLoadMore],
  );

  const sharedBadgeVideoId =
    sharedEntry && focusVideoId && activeVideoId === focusVideoId ? focusVideoId : null;

  return (
    <div
      className="videos-medium-vertical-feed"
      data-videos-medium-vertical-feed=""
      onMouseEnter={() => setPointerOverFeed(true)}
      onMouseLeave={() => setPointerOverFeed(false)}
    >
      <div
        ref={stageRef}
        className="videos-medium-vertical-stage"
        data-videos-medium-comments-presentation={panels.presentation ?? undefined}
      >
        {/* Boîte du fil : tout le stage (lot 5 inchangé) ou le seul groupe vidéo + actions (panneau). */}
        <div
          className="absolute inset-0"
          data-videos-medium-feed-frame=""
          style={
            panelLayout
              ? { left: panelLayout.feedLeft, width: panelLayout.feedWidth, right: "auto" }
              : undefined
          }
        >
          <LocalVideoFeedViewport
            items={feedItems}
            focusVideoId={programmaticFocusId}
            pointerOverFeed={pointerOverFeed}
            isMuted={isMuted}
            processingErrors={processingErrors}
            onDismissProcessing={onDismissProcessing}
            onActiveVideoChange={setActiveVideoId}
            onOpenComments={panels.openComments}
            onToggleLike={onToggleLike}
            onShare={onShare}
            onOpenMore={(videoId, trigger) => {
              panelTriggerRef.current = trigger;
              setMoreVideoId(videoId);
            }}
            onOpenDescription={panels.openDescription}
            suspendedVideoId={suspendedVideoId}
            onEndReached={onLoadMore}
            presentation="medium"
            mediumNav={{
              onPrevious: () => goRelative(-1),
              onNext: () => goRelative(1),
              canPrevious: activeIndex > 0,
              canNext: activeIndex >= 0 && activeIndex < feedItems.length - 1,
            }}
            onToggleMute={() => setIsMuted((value) => !value)}
            sharedBadgeVideoId={sharedBadgeVideoId}
          />
        </div>

        <VideosMediumSidePanels panels={panels} onCommentCountDelta={onCommentCountDelta} />
      </div>

      <VideosMediumDescriptionSheet panels={panels} returnFocusRef={panelTriggerRef} />

      <LocalVideoMoreMenu
        open={Boolean(moreVideoId)}
        returnFocusRef={panelTriggerRef}
        onClose={() => setMoreVideoId(null)}
        onReport={() => {
          const videoId = moreVideoId;
          setMoreVideoId(null);
          if (videoId) onOpenReport(videoId);
        }}
      />

      <VideosMediumCommentsSheet panels={panels} onCommentCountDelta={onCommentCountDelta} />
    </div>
  );
}
