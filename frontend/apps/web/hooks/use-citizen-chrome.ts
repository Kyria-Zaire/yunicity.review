"use client";

import { useYunicityApi } from "@/hooks/use-yunicity-api";
import { useAuth, type SessionMarker } from "@/lib/auth/auth-provider";
import { useCallback, useEffect, useSyncExternalStore } from "react";

type CitizenChromeSnapshot = {
  /**
   * AUTH-REFRESH-TIMEOUT-01 (R11) — compte auquel appartiennent ces données. L'affichage ne
   * rend l'instantané que pour le compte courant ; sinon, état neutre (voir `useCitizenChrome`).
   */
  ownerId: string | null;
  /**
   * R13 — session du fournisseur à laquelle appartiennent ces données : une session suivante du même
   * compte (déconnexion puis reconnexion) ne les affiche ni ne les réutilise.
   */
  session: SessionMarker | null;
  unreadCount: number;
  displayName: string | null;
  avatarUrl: string | null;
  isReady: boolean;
};

const INITIAL: CitizenChromeSnapshot = {
  ownerId: null,
  session: null,
  unreadCount: 0,
  displayName: null,
  avatarUrl: null,
  isReady: false,
};

let snapshot: CitizenChromeSnapshot = INITIAL;
const listeners = new Set<() => void>();
let loadPromise: Promise<void> | null = null;
/** Compte pour lequel `loadPromise` est en vol : le dédoublonnage ne vaut que pour ce compte. */
let loadPromiseUserId: string | null = null;
/** R13 — session pour laquelle `loadPromise` est en vol : il n'est partagé qu'au sein de celle-ci. */
let loadPromiseSession: SessionMarker | null = null;
/** Numéro du chargement porté par `loadPromise` (seul ce chargement le libère à sa fin). */
let loadPromiseSequence = 0;
/**
 * R11 — numéro du dernier chargement lancé. Une réponse d'un chargement plus ancien (ancienne
 * session, compte précédent, déconnexion entre-temps) n'est jamais enregistrée.
 */
let loadSequence = 0;
/**
 * Utilisateur pour lequel le snapshot courant est déjà chargé.
 *
 * `loadPromise` ne dédoublonnait que les chargements CONCURRENTS : une fois
 * l'appel terminé il repasse à `null`, si bien que tout nouveau montage d'un
 * consommateur relançait profil + inbox. Mesuré sur le fil : traverser 640px
 * démonte/remonte l'en-tête mobile, donc `CitizenAccountMenu`, donc deux
 * requêtes par bascule — alors que le contrat de ce hook est « une seule fois
 * par session ». `refresh()` reste la voie explicite pour forcer un rechargement.
 */
let loadedForUserId: string | null = null;
/** R13 — session pour laquelle `loadedForUserId` a été chargé. */
let loadedForSession: SessionMarker | null = null;

function emit() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return snapshot;
}

function setSnapshot(next: CitizenChromeSnapshot) {
  snapshot = next;
  emit();
}

/** Charge profil + badge notifications une seule fois par session (sidebar + top nav). */
export function useCitizenChromeBootstrap() {
  const api = useYunicityApi();
  const { user, sessionMarker } = useAuth();

  const load = useCallback(
    async (force = false) => {
      if (!user) {
        // R11 : tout chargement encore en vol appartient à la session terminée.
        loadSequence += 1;
        // D12 : il n'est plus partageable — la session suivante, même du même compte, relance le
        // sien ; la fin de l'ancien ne libère pas le nouveau (garde par numéro dans `finally`).
        loadPromise = null;
        loadPromiseUserId = null;
        loadPromiseSession = null;
        loadPromiseSequence = 0;
        setSnapshot(INITIAL);
        loadedForUserId = null;
        loadedForSession = null;
        return;
      }

      // R13 : la mémoire d'une autre session — même du même compte, même si aucun consommateur n'a vu
      // la déconnexion (en-tête démonté) — ne vaut pas chargement.
      if (loadedForSession !== sessionMarker) {
        loadedForUserId = null;
      }

      if (!force && loadedForUserId === user.id && snapshot.isReady) {
        return;
      }

      if (loadPromise) {
        // Dédoublonnage des appels concurrents du MÊME compte ET de la MÊME session seulement : un
        // chargement en vol pour un autre compte ou une session terminée est périmé (ignoré à son
        // retour), on charge pour la session courante.
        if (loadPromiseUserId === user.id && loadPromiseSession === sessionMarker) {
          await loadPromise;
          return;
        }
      }

      loadSequence += 1;
      const sequence = loadSequence;
      const ownerId = user.id;
      const ownerSession = sessionMarker;
      // Enregistrés AVANT le lancement : même une fin synchrone libère bien ce chargement.
      loadPromiseUserId = ownerId;
      loadPromiseSession = ownerSession;
      loadPromiseSequence = sequence;
      const pending = (async () => {
        const fallbackName = user.email?.split("@")[0] ?? null;
        try {
          const [profileRes, inboxRes] = await Promise.allSettled([
            api.getProfileMe(),
            api.notifications.listInbox(1),
          ]);

          const displayName =
            profileRes.status === "fulfilled"
              ? profileRes.value.display_name?.trim() ||
                profileRes.value.username?.trim() ||
                fallbackName
              : fallbackName;

          const avatarUrl =
            profileRes.status === "fulfilled"
              ? profileRes.value.avatar_url?.trim() || null
              : null;

          const unreadCount =
            inboxRes.status === "fulfilled" ? inboxRes.value.unread_count : 0;

          // R11/R13 : réponse tardive d'un chargement dépassé → jamais enregistrée. Toute nouvelle
          // session lance un chargement numéroté (ni partage ni mémoire d'une autre session) : les
          // réponses d'une session terminée sont donc dépassées dès que la suivante charge. Avant
          // cela, elles restent étiquetées de leur session et ne s'affichent pour aucune autre.
          if (sequence !== loadSequence) {
            return;
          }
          loadedForUserId = user.id;
          loadedForSession = ownerSession;
          setSnapshot({ ownerId, session: ownerSession, unreadCount, displayName, avatarUrl, isReady: true });
        } catch {
          if (sequence !== loadSequence) {
            return;
          }
          loadedForUserId = user.id;
          loadedForSession = ownerSession;
          setSnapshot({
            ownerId,
            session: ownerSession,
            unreadCount: 0,
            displayName: fallbackName,
            avatarUrl: null,
            isReady: true,
          });
        } finally {
          if (loadPromiseSequence === sequence) {
            loadPromise = null;
            loadPromiseUserId = null;
            loadPromiseSession = null;
            loadPromiseSequence = 0;
          }
        }
      })();
      if (loadPromiseSequence === sequence) {
        loadPromise = pending;
      }

      await pending;
    },
    [api, user, sessionMarker],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted && user) {
        void load(true);
      }
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [load, user]);

  const refresh = useCallback(() => load(true), [load]);

  return { refresh };
}

export function useCitizenChrome() {
  useCitizenChromeBootstrap();
  const { user, sessionMarker } = useAuth();
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // R11 : données d'un autre compte (connexion sous verrou B → C, sans passage par `null`) →
  // état neutre dès ce rendu, avant toute réponse réseau. R13 : idem pour une autre session du
  // même compte (déconnexion puis reconnexion).
  return current.ownerId !== null && current.ownerId === user?.id && current.session === sessionMarker
    ? current
    : INITIAL;
}

/** Compteur non-lus — une seule requête réseau partagée avec le chrome. */
export function useNotificationUnread(): number {
  return useCitizenChrome().unreadCount;
}
