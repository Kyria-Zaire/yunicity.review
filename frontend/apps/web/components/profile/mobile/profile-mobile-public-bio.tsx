"use client";

import { PROFILE_MOBILE_PUBLIC_BIO_LESS, PROFILE_MOBILE_PUBLIC_BIO_MORE } from "@yunicity/utils";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

/**
 * Bio du profil public mobile : 3 lignes, puis « Voir plus / Voir moins » UNIQUEMENT si le
 * texte dépasse réellement (mesure du rendu, pas une longueur de chaîne arbitraire).
 * Le bouton est natif (clavier : Tab puis Entrée / Espace) et annonce son état par
 * `aria-expanded`.
 */
export function ProfileMobilePublicBio({ bio }: { bio: string }) {
  const textId = useId();
  const textRef = useRef<HTMLParagraphElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  // Mesure en état replié uniquement : le dépassement se lit sur le texte tronqué.
  const measure = useCallback(() => {
    const el = textRef.current;
    if (!el || expanded) return;
    setOverflows(el.scrollHeight - el.clientHeight > 1);
  }, [expanded]);

  useLayoutEffect(() => {
    measure();
  }, [measure, bio]);

  useEffect(() => {
    const el = textRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div className="px-4 pt-3" data-profile-mobile-public-bio="">
      <p
        id={textId}
        ref={textRef}
        className={`whitespace-pre-line text-sm leading-relaxed text-neutral-700 [overflow-wrap:anywhere] ${
          expanded ? "" : "line-clamp-3"
        }`}
      >
        {bio}
      </p>
      {overflows || expanded ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={textId}
          onClick={() => setExpanded((value) => !value)}
          className="-ml-1 inline-flex min-h-11 items-center rounded-md px-1 text-sm font-semibold text-yunicity-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-yunicity-primary"
          data-profile-mobile-public-bio-toggle=""
        >
          {expanded ? PROFILE_MOBILE_PUBLIC_BIO_LESS : PROFILE_MOBILE_PUBLIC_BIO_MORE}
        </button>
      ) : null}
    </div>
  );
}
