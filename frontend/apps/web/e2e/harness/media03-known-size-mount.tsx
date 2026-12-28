/**
 * MEDIA-03 — harnais « cadre juste avant chargement ».
 *
 * Monte le VRAI `FeedPublicationMedia` (pipeline blob réel, CSS réel) avec des médias
 * FICTIFS dont le chargement est RETARDÉ jusqu'à `window.media03Release()`.
 *
 * Pour chaque cas, deux cartes identiques :
 *   - `sans` : le média ne porte pas de dimensions — c'est le comportement actuel
 *     (photo antérieure), identique au chemin de code d'avant MEDIA-03 ;
 *   - `avec` : le média porte les dimensions servies par l'API.
 * Un repère placé SOUS le média mesure le déplacement du contenu suivant.
 */

import type { FeedMedia } from "@yunicity/types";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { FeedPublicationMedia } from "@/components/feed/feed-publication-media";

declare global {
  interface Window {
    media03Pret: boolean;
    media03Swap: () => void;
  }
}

const BASE = "/api/v1/story-media/11111111-1111-4111-8111-111111111111";

type Dims = { width: number; height: number };

const FORMES: Record<string, Dims> = {
  portrait: { width: 1200, height: 1600 },
  paysage: { width: 1600, height: 900 },
  carre: { width: 1200, height: 1200 },
};

let compteur = 0;
function url(dims: Dims): string {
  compteur += 1;
  return `${BASE}/w${dims.width}h${dims.height}-${String(compteur).padStart(4, "0")}.png`;
}

function media(u: string, dims: Dims, avecDimensions: boolean): FeedMedia {
  return avecDimensions
    ? { url: u, media_type: "image", width: dims.width, height: dims.height }
    : { url: u, media_type: "image" };
}

function Carte({ cle, children }: { cle: string; children: React.ReactNode }) {
  return (
    <article
      data-media03-case={cle}
      className="feed-publication-padding border-b border-neutral-200 px-4 py-3"
    >
      <p className="text-xs text-neutral-500">{cle}</p>
      {children}
      {/* Repère : sa position verticale révèle tout saut du contenu qui suit. */}
      <div data-media03-after={cle} className="mt-3 h-11 bg-neutral-100" />
    </article>
  );
}

function PhotoSeule({ forme, avec }: { forme: string; avec: boolean }) {
  const dims = FORMES[forme]!;
  const u = url(dims);
  return (
    <Carte cle={`seule-${forme}-${avec ? "avec" : "sans"}`}>
      <FeedPublicationMedia mediaUrls={[u]} mediaItems={[media(u, dims, avec)]} label={forme} />
    </Carte>
  );
}

function Carrousel({ avec }: { avec: boolean }) {
  const a = url(FORMES.paysage!);
  const b = url(FORMES.portrait!);
  return (
    <Carte cle={`carrousel-${avec ? "avec" : "sans"}`}>
      <FeedPublicationMedia
        mediaUrls={[a, b]}
        mediaItems={[media(a, FORMES.paysage!, avec), media(b, FORMES.portrait!, avec)]}
        label="carrousel"
      />
    </Carte>
  );
}

/** Même carte, média remplacé : l'état ne doit pas fuir de l'ancien vers le nouveau. */
const SWAP_A = url(FORMES.paysage!);
const SWAP_B = url(FORMES.portrait!);
function ChangementDeMedia() {
  const [second, setSecond] = useState(false);
  window.media03Swap = () => setSecond(true);
  const u = second ? SWAP_B : SWAP_A;
  const dims = second ? FORMES.portrait! : FORMES.paysage!;
  return (
    <Carte cle="changement">
      <FeedPublicationMedia mediaUrls={[u]} mediaItems={[media(u, dims, true)]} label="changement" />
    </Carte>
  );
}

function mount(): void {
  const root = document.getElementById("media03-root");
  if (!root) throw new Error("media03-root manquant");
  createRoot(root).render(
    <div className="citizen-feed-shell feed-mobile-shell mx-auto max-w-lg bg-[#F4F5F7]">
      <div className="feed-main-column mx-auto max-w-[28rem] bg-white pb-24">
        {Object.keys(FORMES).flatMap((forme) => [
          <PhotoSeule key={`${forme}-sans`} forme={forme} avec={false} />,
          <PhotoSeule key={`${forme}-avec`} forme={forme} avec />,
        ])}
        <Carrousel avec={false} />
        <Carrousel avec />
        <ChangementDeMedia />
      </div>
    </div>,
  );
  window.media03Pret = true;
}

mount();
