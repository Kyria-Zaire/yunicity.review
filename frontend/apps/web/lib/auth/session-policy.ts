"use client";

import type { AuthUser } from "@yunicity/types";
import { useCallback, useEffect, useRef } from "react";

import { useAuth, type SessionStatus } from "./auth-provider";

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — politique de session COMMUNE des surfaces qui appellent des
 * routes à authentification optionnelle (événements, tribus, carte) :
 * - `wait` (démarrage en cours) : aucun appel ;
 * - `personalized` (session confirmée) : appels authentifiés, personnalisés ;
 * - `public` (absence de session CONFIRMÉE) : variante publique explicite de la route ;
 * - `undetermined` (démarrage en erreur) : état indéterminé / erreur — jamais « invité ».
 * Aucune conversion globale : seules les méthodes `*Public` dédiées empruntent la voie publique.
 */
export type SessionAudience = "wait" | "personalized" | "public" | "undetermined";

export function sessionAudience(status: SessionStatus): SessionAudience {
  switch (status) {
    case "pending":
      return "wait";
    case "authenticated":
      return "personalized";
    case "anonymous":
      return "public";
    case "unknown":
      return "undetermined";
  }
}

export function useSessionAudience(): { audience: SessionAudience; user: AuthUser | null } {
  const { sessionStatus, user } = useAuth();
  return { audience: sessionAudience(sessionStatus), user };
}

/**
 * Garde « dernier chargement » : `begin()` ouvre un chargement et rend `isCurrent()`, faux dès
 * qu'un chargement plus récent commence ou que le composant est démonté. Une réponse périmée
 * (changement de compte, d'audience ou de paramètres) n'écrit plus rien.
 */
export function useLatestLoad(): () => () => boolean {
  const latest = useRef(0);
  useEffect(
    () => () => {
      latest.current += 1;
    },
    [],
  );
  return useCallback(() => {
    latest.current += 1;
    const loadId = latest.current;
    return () => latest.current === loadId;
  }, []);
}
