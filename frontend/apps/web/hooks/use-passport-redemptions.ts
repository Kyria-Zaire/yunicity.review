"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import type { PassportRedemptionHistoryItem } from "@yunicity/types";
import { appendPassportRedemptionPage, PASSPORT_REDEMPTIONS_PAGE_SIZE } from "@yunicity/utils";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * PASSPORT-HISTORY-REDEMPTIONS-01 — avantages utilisés du Passport actif.
 *
 * `loading` → `error` | `ready`. `ready` avec une liste vide = état vide ; une erreur
 * n'est JAMAIS présentée comme une liste vide. L'échec du chargement de la suite garde
 * les lignes déjà affichées (`loadMoreFailed`).
 *
 * ── Cycle de session ────────────────────────────────────────────────────────
 * `yunicityApi` est STABLE pour toute la vie de l'application (useMemo du fournisseur,
 * monté une fois) : un changement de citoyen A → B garde la même instance. Le contexte est
 * donc identifié par `enabled` + `user.id`, jamais par l'instance.
 * - Chaque état est stocké AVEC la clé qui l'a produit ; le hook ne rend que l'état de la
 *   clé courante. Même pendant le rendu de transition, une ligne de A n'est jamais rendue
 *   pour B ni après désactivation.
 * - Changement de clé et démontage invalident toute réponse en cours (`generation`).
 * - `loadMore` et `reload` sont refusés sans contexte valable.
 */
export type PassportRedemptionsStatus = "idle" | "loading" | "error" | "ready";

export type PassportRedemptionsState = {
  status: PassportRedemptionsStatus;
  items: PassportRedemptionHistoryItem[];
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMoreFailed: boolean;
  reload: () => void;
  loadMore: () => void;
};

type Snapshot = {
  /** Contexte (identifiant du citoyen) qui a produit cet état ; `null` = aucun. */
  key: string | null;
  status: PassportRedemptionsStatus;
  items: PassportRedemptionHistoryItem[];
  nextCursor: string | null;
  isLoadingMore: boolean;
  loadMoreFailed: boolean;
};

const NO_ITEMS: PassportRedemptionHistoryItem[] = [];

function emptySnapshot(key: string | null): Snapshot {
  return {
    key,
    status: "idle",
    items: NO_ITEMS,
    nextCursor: null,
    isLoadingMore: false,
    loadMoreFailed: false,
  };
}

export function usePassportRedemptions(enabled: boolean): PassportRedemptionsState {
  const { yunicityApi, user } = useAuth();
  const contextKey = enabled && user?.id ? user.id : null;
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(null));
  // Toute réponse dont la génération n'est plus la courante est ignorée.
  const generation = useRef(0);
  // Génération pour laquelle une suite est en vol (anti double déclenchement).
  const loadMoreInFlight = useRef<number | null>(null);

  const loadFirstPage = useCallback(
    async (key: string) => {
      const current = ++generation.current;
      loadMoreInFlight.current = null;
      setSnapshot({ ...emptySnapshot(key), status: "loading" });
      try {
        const page = await yunicityApi.listPassportRedemptions({
          limit: PASSPORT_REDEMPTIONS_PAGE_SIZE,
        });
        if (current !== generation.current) return;
        setSnapshot({
          key,
          status: "ready",
          items: page.items,
          nextCursor: page.next_cursor,
          isLoadingMore: false,
          loadMoreFailed: false,
        });
      } catch {
        if (current !== generation.current) return;
        setSnapshot({ ...emptySnapshot(key), status: "error" });
      }
    },
    [yunicityApi],
  );

  useEffect(() => {
    if (contextKey === null) {
      // Désactivation ou déconnexion : rien ne doit survivre au contexte.
      generation.current += 1;
      loadMoreInFlight.current = null;
      setSnapshot(emptySnapshot(null));
      return;
    }
    void loadFirstPage(contextKey);
    return () => {
      // Changement de citoyen, désactivation ou démontage : réponses en cours invalidées.
      generation.current += 1;
      loadMoreInFlight.current = null;
    };
  }, [contextKey, loadFirstPage]);

  // Seul l'état du contexte COURANT est exposé.
  const visible = contextKey !== null && snapshot.key === contextKey ? snapshot : emptySnapshot(contextKey);

  const loadMore = useCallback(() => {
    if (contextKey === null || snapshot.key !== contextKey) return;
    if (snapshot.status !== "ready" || !snapshot.nextCursor) return;
    const current = generation.current;
    if (loadMoreInFlight.current === current) return;
    loadMoreInFlight.current = current;
    const key = contextKey;
    const cursor = snapshot.nextCursor;
    setSnapshot((previous) =>
      previous.key === key ? { ...previous, isLoadingMore: true, loadMoreFailed: false } : previous,
    );
    void (async () => {
      try {
        const page = await yunicityApi.listPassportRedemptions({
          limit: PASSPORT_REDEMPTIONS_PAGE_SIZE,
          cursor,
        });
        if (current !== generation.current) return;
        setSnapshot((previous) =>
          previous.key === key
            ? {
                ...previous,
                items: appendPassportRedemptionPage(previous.items, page.items),
                nextCursor: page.next_cursor,
                isLoadingMore: false,
              }
            : previous,
        );
      } catch {
        if (current !== generation.current) return;
        setSnapshot((previous) =>
          previous.key === key
            ? { ...previous, isLoadingMore: false, loadMoreFailed: true }
            : previous,
        );
      } finally {
        if (loadMoreInFlight.current === current) loadMoreInFlight.current = null;
      }
    })();
  }, [contextKey, snapshot, yunicityApi]);

  const reload = useCallback(() => {
    if (contextKey === null) return;
    void loadFirstPage(contextKey);
  }, [contextKey, loadFirstPage]);

  return {
    status: visible.status,
    items: visible.items,
    hasMore: visible.nextCursor !== null,
    isLoadingMore: visible.isLoadingMore,
    loadMoreFailed: visible.loadMoreFailed,
    reload,
    loadMore,
  };
}
