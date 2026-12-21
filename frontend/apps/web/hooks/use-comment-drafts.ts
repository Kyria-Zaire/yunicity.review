"use client";

import { useCallback, useState } from "react";

/**
 * VIDEO-MEDIUM-RPAN-01 — brouillons de commentaires **par vidéo** : survivent à une bascule
 * feuille ↔ panneau (démontage du composant de saisie), jamais partagés entre vidéos.
 * L'effacement (envoi réussi, fermeture explicite) est décidé par l'appelant.
 */
export function useCommentDrafts() {
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});

  const setDraft = useCallback((videoId: string, value: string) => {
    setDrafts((current) => {
      if (value !== "") {
        return current[videoId] === value ? current : { ...current, [videoId]: value };
      }
      if (!(videoId in current)) return current;
      const next = { ...current };
      delete next[videoId];
      return next;
    });
  }, []);

  const clearDraft = useCallback((videoId: string) => setDraft(videoId, ""), [setDraft]);

  const getDraft = useCallback((videoId: string | null) => (videoId ? (drafts[videoId] ?? "") : ""), [drafts]);

  return { getDraft, setDraft, clearDraft } as const;
}
