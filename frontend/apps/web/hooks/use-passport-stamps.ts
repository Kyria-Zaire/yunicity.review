"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import type { PassportStamp } from "@yunicity/types";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * PASSPORT-STAMPS-STATES-01 — tampons du Passport actif, chargés UNE fois par la page et
 * partagés par les deux copies montées du panneau « Activité récente ».
 *
 * `idle` / `loading` : aucune réponse ; `ready` : réponse réussie (éventuellement vide) ;
 * `error` : échec sans donnée connue. Une erreur n'est jamais présentée comme une liste
 * vide, et aucun message serveur n'est exposé (le panneau affiche un texte fixe).
 *
 * ── Actualisation ───────────────────────────────────────────────────────────
 * `reload` depuis `ready` conserve la dernière réponse réussie (`isRefreshing`) ; en cas
 * d'échec, elle reste affichée avec `refreshFailed`. Depuis `error`, on repasse par
 * `loading`. Une seule requête à la fois : tout déclenchement pendant une requête est ignoré.
 *
 * ── Cycle de session ────────────────────────────────────────────────────────
 * `yunicityApi` est stable pour toute la vie de l'application : le contexte est identifié
 * par `enabled` + `user.id` (même règle que `usePassportRedemptions`).
 * - Chaque état est stocké avec la clé qui l'a produit ; seul celui de la clé courante est
 *   rendu, dès le rendu de transition (changement de compte, désactivation).
 * - Changement de clé et démontage invalident toute réponse en cours (`generation`).
 */
export type PassportStampsStatus = "idle" | "loading" | "ready" | "error";

export type PassportStampsState = {
  status: PassportStampsStatus;
  /** Vide hors `ready`. */
  items: PassportStamp[];
  /** Actualisation en cours, dernière réponse réussie conservée. */
  isRefreshing: boolean;
  /** Dernière actualisation échouée ; la dernière réponse réussie reste affichée. */
  refreshFailed: boolean;
  /** Sans effet hors contexte valable ou pendant une requête. */
  reload: () => void;
};

type Snapshot = {
  /** Contexte (identifiant du citoyen) qui a produit cet état ; `null` = aucun. */
  key: string | null;
  status: PassportStampsStatus;
  items: PassportStamp[];
  isRefreshing: boolean;
  refreshFailed: boolean;
};

const NO_STAMPS: PassportStamp[] = [];

function emptySnapshot(key: string | null): Snapshot {
  return { key, status: "idle", items: NO_STAMPS, isRefreshing: false, refreshFailed: false };
}

export function usePassportStamps(enabled: boolean): PassportStampsState {
  const { yunicityApi, user } = useAuth();
  const contextKey = enabled && user?.id ? user.id : null;
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(null));
  // Toute réponse dont la génération n'est plus la courante est ignorée.
  const generation = useRef(0);
  // Génération dont une requête est en vol (synchrone : un double clic n'envoie qu'une requête).
  const inFlight = useRef<number | null>(null);

  const fetchStamps = useCallback(
    (key: string) => {
      const current = ++generation.current;
      inFlight.current = current;
      // Dernière réponse réussie du même contexte : conservée pendant l'actualisation.
      setSnapshot((previous) =>
        previous.key === key && previous.status === "ready"
          ? { ...previous, isRefreshing: true, refreshFailed: false }
          : { ...emptySnapshot(key), status: "loading" },
      );
      void (async () => {
        try {
          const data = await yunicityApi.listPassportStamps();
          if (current !== generation.current) return;
          setSnapshot({ key, status: "ready", items: data.items, isRefreshing: false, refreshFailed: false });
        } catch {
          // Volontairement sans détail : aucun message serveur n'atteint l'interface, et
          // l'authentification reste traitée par le fournisseur et `usePassportMe` (C5).
          if (current !== generation.current) return;
          setSnapshot((previous) =>
            previous.key === key && previous.status === "ready"
              ? { ...previous, isRefreshing: false, refreshFailed: true }
              : { ...emptySnapshot(key), status: "error" },
          );
        } finally {
          if (inFlight.current === current) inFlight.current = null;
        }
      })();
    },
    [yunicityApi],
  );

  useEffect(() => {
    if (contextKey === null) {
      // Désactivation ou déconnexion : rien ne survit au contexte.
      generation.current += 1;
      inFlight.current = null;
      setSnapshot(emptySnapshot(null));
      return;
    }
    fetchStamps(contextKey);
    return () => {
      // Changement de citoyen, désactivation ou démontage : réponses en cours invalidées.
      generation.current += 1;
      inFlight.current = null;
    };
  }, [contextKey, fetchStamps]);

  // Seul l'état du contexte COURANT est exposé.
  const visible =
    contextKey !== null && snapshot.key === contextKey ? snapshot : emptySnapshot(contextKey);

  const reload = useCallback(() => {
    if (contextKey === null || snapshot.key !== contextKey) return;
    if (inFlight.current !== null) return;
    fetchStamps(contextKey);
  }, [contextKey, fetchStamps, snapshot.key]);

  return {
    status: visible.status,
    items: visible.items,
    isRefreshing: visible.isRefreshing,
    refreshFailed: visible.refreshFailed,
    reload,
  };
}
