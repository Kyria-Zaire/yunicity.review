"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import { buildLoginUrlWithNext, isAuthError } from "@yunicity/utils";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * CITIZEN-FOLLOW-01 — suivi d'un profil public par le citoyen connecté.
 *
 * États : `auth-pending` (session en cours d'amorçage) · `anonymous` (aucune session : le
 * bouton mène à la connexion, sans suivi automatique ensuite) · `loading` · `ready` ·
 * `self` (son propre profil : aucun bouton) · `error` (lecture impossible, « Réessayer »).
 *
 * ── Contexte ────────────────────────────────────────────────────────────────
 * La clé est `user.id` + pseudonyme consulté : l'état appartient au citoyen connecté ET au
 * profil affiché. Chaque état est stocké avec la clé qui l'a produit et seul celui de la
 * clé courante est rendu ; un changement de compte ou de profil, ou le démontage, invalide
 * toute réponse en vol (`generation`).
 *
 * ── Actions ─────────────────────────────────────────────────────────────────
 * Pessimistes : l'état affiché est toujours le dernier confirmé par le serveur. Une seule
 * action à la fois (`inFlight`, synchrone : un double clic n'envoie qu'une requête). En cas
 * d'échec : message d'erreur, puis relecture de l'état serveur ; si la relecture échoue
 * aussi, état `error` (l'état réel est inconnu, on ne l'invente pas).
 */
export type ProfileFollowStatus = "auth-pending" | "anonymous" | "loading" | "ready" | "self" | "error";
export type ProfileFollowActionError = "generic" | "rate-limited";

export type ProfileFollowController = {
  status: ProfileFollowStatus;
  following: boolean;
  pending: boolean;
  actionError: ProfileFollowActionError | null;
  loginHref: string;
  toggle: () => void;
  retry: () => void;
};

type Snapshot = {
  key: string | null;
  status: "idle" | "loading" | "ready" | "self" | "error";
  following: boolean;
  pending: boolean;
  actionError: ProfileFollowActionError | null;
};

function emptySnapshot(key: string | null): Snapshot {
  return { key, status: "idle", following: false, pending: false, actionError: null };
}

function isFollowSelf(error: unknown): boolean {
  return isAuthError(error) && error.status === 422 && error.code === "FOLLOW_SELF";
}

/**
 * À appeler UNE fois par page (écran du portail) : les écrans mobile, medium et desktop sont
 * montés ensemble et partagent ce contrôleur, d'où une seule lecture et un état identique
 * quel que soit le format affiché. `username` vaut `null` tant que le profil n'est pas chargé.
 */
export function useProfileFollow(username: string | null): ProfileFollowController {
  const { yunicityApi, user, isLoading } = useAuth();
  const target = (username ?? "").trim();
  const contextKey = user?.id && target ? `${user.id}:${target.toLowerCase()}` : null;
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(null));
  const generation = useRef(0);
  const inFlight = useRef<number | null>(null);

  const load = useCallback(
    async (key: string) => {
      const current = ++generation.current;
      inFlight.current = null;
      setSnapshot({ ...emptySnapshot(key), status: "loading" });
      try {
        const state = await yunicityApi.getProfileFollow(target);
        if (current !== generation.current) return;
        setSnapshot({ ...emptySnapshot(key), status: "ready", following: state.following });
      } catch (error) {
        if (current !== generation.current) return;
        setSnapshot({ ...emptySnapshot(key), status: isFollowSelf(error) ? "self" : "error" });
      }
    },
    [target, yunicityApi],
  );

  useEffect(() => {
    if (contextKey === null) {
      generation.current += 1;
      inFlight.current = null;
      setSnapshot(emptySnapshot(null));
      return;
    }
    void load(contextKey);
    return () => {
      generation.current += 1;
      inFlight.current = null;
    };
  }, [contextKey, load]);

  const visible =
    contextKey !== null && snapshot.key === contextKey ? snapshot : emptySnapshot(contextKey);

  const toggle = useCallback(() => {
    if (contextKey === null || snapshot.key !== contextKey || snapshot.status !== "ready") return;
    const current = generation.current;
    if (inFlight.current === current) return;
    inFlight.current = current;
    const key = contextKey;
    const wasFollowing = snapshot.following;
    setSnapshot((previous) =>
      previous.key === key ? { ...previous, pending: true, actionError: null } : previous,
    );
    void (async () => {
      try {
        const state = wasFollowing
          ? await yunicityApi.unfollowProfile(target)
          : await yunicityApi.followProfile(target);
        if (current !== generation.current) return;
        setSnapshot((previous) =>
          previous.key === key ? { ...previous, following: state.following, pending: false } : previous,
        );
      } catch (error) {
        if (current !== generation.current) return;
        const actionError: ProfileFollowActionError =
          isAuthError(error) && error.status === 429 ? "rate-limited" : "generic";
        setSnapshot((previous) =>
          previous.key === key ? { ...previous, pending: false, actionError } : previous,
        );
        // Retour à la vérité serveur (une réponse perdue a pu laisser l'action appliquée).
        try {
          const state = await yunicityApi.getProfileFollow(target);
          if (current !== generation.current) return;
          setSnapshot((previous) =>
            previous.key === key ? { ...previous, following: state.following } : previous,
          );
        } catch {
          // Relecture impossible : l'état serveur est INCONNU. Plutôt que d'afficher un état
          // peut-être faux, on bascule en erreur de lecture (« Réessayer »).
          if (current !== generation.current) return;
          setSnapshot((previous) =>
            previous.key === key ? { ...emptySnapshot(key), status: "error" } : previous,
          );
        }
      } finally {
        if (inFlight.current === current) inFlight.current = null;
      }
    })();
  }, [contextKey, snapshot, target, yunicityApi]);

  const retry = useCallback(() => {
    if (contextKey === null) return;
    void load(contextKey);
  }, [contextKey, load]);

  let status: ProfileFollowStatus;
  if (isLoading) status = "auth-pending";
  else if (!user?.id) status = "anonymous";
  else if (contextKey === null || visible.status === "idle") status = "loading";
  else status = visible.status;

  return {
    status,
    following: visible.following,
    pending: visible.pending,
    actionError: visible.actionError,
    loginHref: buildLoginUrlWithNext(`/profile/${encodeURIComponent(target)}`),
    toggle,
    retry,
  };
}
