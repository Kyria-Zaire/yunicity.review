"use client";

import { useCallback, useState } from "react";

import {
  AuthorizedPublicationImageView,
  type MediaIntrinsicSize,
} from "@/components/feed/authorized-publication-image";
import { FeedPublicationCarousel } from "@/components/feed/feed-publication-carousel";
import { PublicationMediaFrame } from "@/components/feed/publication-media-frame";
import { PublicationMediaGrid, slicePublicationMediaForGrid } from "@/components/feed/publication-media-grid";
import type { FeedMediaViewerItem } from "@/lib/feed/feed-media-viewer-session";
import { useAuthorizedMediaSource } from "@/hooks/use-authorized-media-source";
import { openFeedMediaViewer } from "@/lib/feed/feed-media-viewer-session";
import type { FeedMedia } from "@yunicity/types";
import {
  classifyMediaOrientation,
  orientationFromKnownSize,
  type MediaOrientation,
} from "@yunicity/utils";

/**
 * Média d'une publication — responsabilité UNIQUE (C3-FEED-UNIFIED-PUBLICATION-CARD-R2A).
 *
 * Images (MEDIA-01B/01C) : GET Bearer → Blob → décodage onLoad.
 * Cadre (MEDIA-02) : PublicationMediaFrame — ratio adaptatif + plafond viewport.
 */

/**
 * Un média est-il une vidéo, d'après son URL ?
 *
 * Exporté pour les surfaces qui doivent ÉCARTER un lot mixte avant de monter
 * la grille — le profil, dont la présentation d'origine ne rendait jamais de
 * vidéo. Le `media_type` du contrat du fil reste le signal premier ; cette
 * heuristique ne sert qu'à ne pas lui faire une confiance aveugle.
 */
export function isVideoMediaUrl(url: string): boolean {
  const normalized = url.toLowerCase();
  return (
    /\.(mp4|webm|mov|m4v)(\?|$)/.test(normalized) ||
    normalized.includes("/local-videos/") ||
    normalized.includes("/videos/")
  );
}

function IconPlay() {
  return (
    <svg className="h-6 w-6 text-white" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M8 5.5v13l11-6.5-11-6.5z" />
    </svg>
  );
}

function SinglePublicationImage({
  mediaUrl,
  label,
  knownOrientation,
}: {
  mediaUrl: string;
  label: string;
  /**
   * Orientation servie par l'API (MEDIA-03), connue AVANT le chargement.
   * `null` : inconnue — le cadre part en portrait par défaut, comme avant.
   */
  knownOrientation: MediaOrientation | null;
}) {
  const { status, objectUrl, retry, markDisplayed, markDecodeFailed } =
    useAuthorizedMediaSource(mediaUrl);
  // Connue d'avance : le cadre est juste DÈS le premier rendu. Le décodage ne la remet
  // jamais en cause — même règle que le carrousel : UNE décision par média. Inconnue :
  // la première mesure décide, exactement comme avant. L'appelant rend ce composant
  // avec `key={mediaUrl}`, donc un autre média repart d'un état neuf.
  const [orientation, setOrientation] = useState<MediaOrientation | null>(knownOrientation);

  const onDisplayed = useCallback(
    (size?: MediaIntrinsicSize) => {
      if (size) {
        const next = classifyMediaOrientation(size.width, size.height);
        if (next) setOrientation((previous) => previous ?? next);
      }
      markDisplayed();
    },
    [markDisplayed],
  );

  const canOpenViewer = status === "ready" && Boolean(objectUrl);

  const media = (
    <AuthorizedPublicationImageView
      status={status}
      objectUrl={objectUrl}
      alt={label}
      framed
      imgClassName="feed-publication-media-img"
      onRetry={retry}
      onDisplayed={onDisplayed}
      onDecodeFailed={markDecodeFailed}
    />
  );

  return (
    <PublicationMediaFrame
      variant="feed"
      kind="image"
      orientation={orientation}
      status={status}
      className="feed-publication-media mt-3 overflow-hidden rounded-xl border border-yunicity-border bg-neutral-50"
      feedPublicationKind="image"
    >
      {canOpenViewer ? (
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.focus();
            openFeedMediaViewer({
              mediaUrl,
              objectUrl,
              label,
            });
          }}
          aria-label="Agrandir l’image"
          className="absolute inset-0 block h-full w-full focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-yunicity-primary/50"
        >
          {media}
        </button>
      ) : (
        media
      )}
    </PublicationMediaFrame>
  );
}

function SinglePublicationVideo({ mediaUrl }: { mediaUrl: string }) {
  const [orientation, setOrientation] = useState<MediaOrientation | null>(null);

  return (
    <PublicationMediaFrame
      variant="feed"
      kind="video"
      orientation={orientation}
      status="ready"
      className="feed-publication-media relative mt-3 overflow-hidden rounded-xl border border-yunicity-border bg-neutral-900"
      feedPublicationKind="video"
    >
      <video
        src={mediaUrl}
        className="publication-media-frame__media h-full w-full object-contain object-center"
        muted
        playsInline
        preload="metadata"
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          const next = classifyMediaOrientation(video.videoWidth, video.videoHeight);
          if (next) setOrientation(next);
        }}
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/20">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/90 shadow-md">
          <IconPlay />
        </span>
      </div>
    </PublicationMediaFrame>
  );
}

function MultiPublicationMediaTile({
  mediaUrl,
  label,
  index,
  showOverflow,
  overflowCount,
  viewerItems,
  viewerIndex,
}: {
  mediaUrl: string;
  label: string;
  index: number;
  showOverflow: boolean;
  overflowCount: number;
  /** Liste PHOTO complète de la publication — le parcours de la visionneuse. */
  viewerItems: FeedMediaViewerItem[];
  /** Rang PHOTO de CETTE tuile dans cette liste (`-1` pour une vidéo). */
  viewerIndex: number;
}) {
  const isVideo = isVideoMediaUrl(mediaUrl);
  const { status, objectUrl, retry, markDisplayed, markDecodeFailed } = useAuthorizedMediaSource(
    isVideo ? null : mediaUrl,
  );
  const [orientation, setOrientation] = useState<MediaOrientation | null>(null);

  const onDisplayed = useCallback(
    (size?: MediaIntrinsicSize) => {
      if (size) {
        const next = classifyMediaOrientation(size.width, size.height);
        if (next) setOrientation(next);
      }
      markDisplayed();
    },
    [markDisplayed],
  );

  if (isVideo) {
    return (
      <PublicationMediaFrame
        variant="feed"
        kind="video"
        orientation={orientation}
        feedPublicationMarker={false}
        applyAspectRatio={false}
        className="publication-media-grid__tile overflow-hidden rounded-lg bg-neutral-900"
      >
        <video
          src={mediaUrl}
          className="publication-media-frame__media h-full w-full object-contain"
          muted
          playsInline
          preload="metadata"
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            const next = classifyMediaOrientation(video.videoWidth, video.videoHeight);
            if (next) setOrientation(next);
          }}
        />
        {showOverflow ? (
          <span className="publication-media-grid__overflow" aria-hidden>
            +{overflowCount}
          </span>
        ) : null}
      </PublicationMediaFrame>
    );
  }

  const canOpen = status === "ready" && Boolean(objectUrl);

  return (
    <PublicationMediaFrame
      variant="feed"
      kind="image"
      orientation={orientation}
      status={status}
      feedPublicationMarker={false}
      applyAspectRatio={false}
      className="publication-media-grid__tile overflow-hidden rounded-lg bg-neutral-50"
    >
      {canOpen ? (
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.focus();
            openFeedMediaViewer({
              mediaUrl,
              objectUrl,
              // Le rang étant exact, l'entrée existe toujours ici ; le repli
              // ne porte donc PAS de numéro, qui serait faux s'il servait.
              label: viewerItems[viewerIndex]?.label ?? label,
              items: viewerItems,
              index: viewerIndex,
            });
          }}
          aria-label={`Agrandir l’image ${index + 1}`}
          className="absolute inset-0 block h-full w-full focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-yunicity-primary/50"
        >
          <AuthorizedPublicationImageView
            status={status}
            objectUrl={objectUrl}
            alt={label}
            framed
            onRetry={retry}
            onDisplayed={onDisplayed}
            onDecodeFailed={markDecodeFailed}
          />
          {showOverflow ? (
            <span className="publication-media-grid__overflow" aria-hidden>
              +{overflowCount}
            </span>
          ) : null}
        </button>
      ) : (
        <AuthorizedPublicationImageView
          status={status}
          objectUrl={objectUrl}
          alt={label}
          framed
          onRetry={retry}
          onDisplayed={onDisplayed}
          onDecodeFailed={markDecodeFailed}
        />
      )}
    </PublicationMediaFrame>
  );
}

export function FeedPublicationMedia({
  mediaUrl,
  mediaUrls,
  mediaItems,
  label,
}: {
  mediaUrl?: string | null;
  /** Liste ordonnée — si absente, `mediaUrl` seul. */
  mediaUrls?: string[] | null;
  /**
   * Médias tels que le fil les restitue, pour leurs dimensions éventuelles (MEDIA-03).
   * Les URL restent la source de vérité du rendu : un média sans entrée ici, ou sans
   * dimensions, garde simplement le cadre par défaut.
   */
  mediaItems?: readonly FeedMedia[] | null;
  label?: string;
}) {
  const alt = label?.trim() ? label.trim() : "Image de la publication";
  const fromList = (mediaUrls ?? []).map((u) => u.trim()).filter(Boolean);
  const urls = fromList.length > 0 ? fromList : mediaUrl?.trim() ? [mediaUrl.trim()] : [];

  if (urls.length === 0) return null;

  const knownOrientationOf = (url: string): MediaOrientation | null => {
    const item = mediaItems?.find(
      (media) => media.media_type === "image" && media.url.trim() === url,
    );
    return orientationFromKnownSize(item);
  };

  if (urls.length === 1) {
    const url = urls[0]!;
    if (isVideoMediaUrl(url)) {
      return <SinglePublicationVideo mediaUrl={url} />;
    }
    return (
      <SinglePublicationImage
        // L'état d'orientation appartient à CE média : un autre média repart à neuf.
        key={url}
        mediaUrl={url}
        label={alt}
        knownOrientation={knownOrientationOf(url)}
      />
    );
  }

  /**
   * Au-delà d'une photo : CARROUSEL (MEDIA-MULTI-PHOTO-01).
   *
   * Il remplace la mosaïque sur les DEUX surfaces à la fois — fil et profil —
   * parce que les deux montent ce composant. La mosaïque plafonnait à quatre
   * vignettes et laissait les suivantes hors d'atteinte ; elle portait aussi
   * le voile gris et le double « +N » observés en recette.
   *
   * ⛔ Les VIDÉOS n'entrent pas dans le carrousel : un lot mixte garde le
   * rendu existant, mosaïque comprise. Le périmètre vidéo ne bouge pas.
   */
  const hasVideo = urls.some((url) => isVideoMediaUrl(url));
  if (!hasVideo) {
    return (
      <FeedPublicationCarousel
        // Une autre liste de photos est un autre carrousel : son cadre repart à neuf.
        key={urls.join("\n")}
        urls={urls}
        label={alt}
        firstKnownOrientation={knownOrientationOf(urls[0]!)}
      />
    );
  }

  const { visible, overflowCount } = slicePublicationMediaForGrid(urls);

  /**
   * Le parcours de la visionneuse porte TOUTES les photos — y compris celles
   * que le plafond de quatre tuiles n'affiche pas. C'est ce qui les rend
   * atteignables sans toucher au plafond.
   *
   * ⛔ Les VIDÉOS en sont exclues : leur rendu passe par l'URL brute, hors
   * résolution autorisée, et cette limite reste documentée plutôt que
   * présentée comme fonctionnelle.
   */
  const photoUrls: string[] = [];
  /**
   * Rang PHOTO de chaque média, pris à sa POSITION dans la liste — jamais par
   * recherche de son URL : deux tuiles d'un même fichier partageraient alors
   * le même rang, et la seconde ouvrirait le parcours au mauvais endroit.
   * `-1` marque une vidéo, dont le rang n'est jamais lu (tuile sans bouton).
   */
  const photoRankAt: number[] = urls.map((url) => {
    if (isVideoMediaUrl(url)) return -1;
    photoUrls.push(url);
    return photoUrls.length - 1;
  });
  const viewerItems: FeedMediaViewerItem[] = photoUrls.map((url, rank) => ({
    mediaUrl: url,
    label: `${alt} (${rank + 1})`,
  }));

  return (
    <div
      data-feed-publication-media=""
      data-feed-publication-media-kind="grid"
      className="feed-publication-media mt-3"
    >
      <PublicationMediaGrid count={visible.length} overflowCount={overflowCount}>
        {visible.map((url, index) => (
          <MultiPublicationMediaTile
            key={`${url}:${index}`}
            mediaUrl={url}
            label={alt}
            index={index}
            viewerItems={viewerItems}
            viewerIndex={photoRankAt[index] ?? -1}
            showOverflow={overflowCount > 0 && index === visible.length - 1}
            overflowCount={overflowCount}
          />
        ))}
      </PublicationMediaGrid>
    </div>
  );
}
