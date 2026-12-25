"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import type {
  ChallengeClaimResponse,
  PassportBadgesResponse,
  PassportChallengesResponse,
  PassportOverviewResponse,
  ProfileMe,
} from "@yunicity/types";
import {
  humanizeChallengeClaimError,
  humanizePassportMeLoadError,
  isPassportNotActiveError,
  isPassportOwnedBy,
  isProfileOwnedBy,
  isSessionExpiredAuthError,
  PASSPORT_IDENTITY_MISMATCH_MESSAGE,
} from "@yunicity/utils";
import { useCallback, useEffect, useRef, useState } from "react";

type PassportV2Data = {
  overview: PassportOverviewResponse;
  badges: PassportBadgesResponse;
  challenges: PassportChallengesResponse;
};

/**
 * Profil + Passport V2 du citoyen connecté.
 *
 * ── Cycle de session (PASSPORT-SESSION-ISOLATION-01) ────────────────────────
 * - Les données en mémoire appartiennent à `dataUserId` ; seules celles du citoyen COURANT sont
 *   rendues, dès le rendu de transition (changement de compte, déconnexion).
 * - Changement de citoyen : tout est vidé (profil compris) puis rechargé pour le nouveau.
 * - `loadGeneration` : une réponse d'un `reload` plus ancien, d'une session close ou d'un
 *   composant démonté est ignorée (données, erreur, fin de chargement).
 * - `session` : l'activation et la réclamation n'ont d'effet d'affichage que dans la session
 *   qui les a lancées. L'écriture serveur déjà envoyée n'est ni annulée ni rejouée.
 *
 * ── Identité du contenu (protection A, PARTIELLE) ───────────────────────────
 * - `/profile/me` : `user_id` ≠ citoyen attendu → rechargement entier rejeté (message fixe).
 * - Activation : Passport renvoyé d'un autre compte → message fixe, rien rechargé.
 * - `/me/passport`, badges, défis : AUCUN champ propriétaire, donc NON VÉRIFIABLES. Un profil
 *   concordant est une condition d'affichage, pas une preuve ; ils ne sont jamais dits vérifiés.
 */
// TODO(debt): fichier au-delà de ~300 lignes (règle 11) — extraire le cycle de session et les contrôles d'identité dans un module dédié, lot de refactor séparé (PASSPORT-SESSION-ISOLATION-01).
export function usePassportMe() {
  const { yunicityApi, isAuthenticated, user } = useAuth();
  const userId = isAuthenticated ? (user?.id ?? null) : null;
  const [overview, setOverview] = useState<PassportOverviewResponse | null>(null);
  const [badges, setBadges] = useState<PassportBadgesResponse | null>(null);
  const [challenges, setChallenges] = useState<PassportChallengesResponse | null>(null);
  const [profile, setProfile] = useState<ProfileMe | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [needsActivation, setNeedsActivation] = useState(false);
  const [isSessionExpired, setIsSessionExpired] = useState(false);
  const [isActivating, setIsActivating] = useState(false);
  const [claimingCode, setClaimingCode] = useState<string | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [claimSuccess, setClaimSuccess] = useState<ChallengeClaimResponse | null>(null);
  /** Citoyen auquel appartiennent les données en mémoire. */
  const [dataUserId, setDataUserId] = useState<string | null>(null);
  const session = useRef(0);
  const loadGeneration = useRef(0);

  const clearPassportData = useCallback(() => {
    setOverview(null);
    setBadges(null);
    setChallenges(null);
    setNeedsActivation(false);
  }, []);

  const handleSessionExpired = useCallback(() => {
    clearPassportData();
    setError(null);
    setClaimError(null);
    setClaimSuccess(null);
    setIsSessionExpired(true);
  }, [clearPassportData]);

  const handleAuthError = useCallback(
    (err: unknown): boolean => {
      if (!isSessionExpiredAuthError(err)) {
        return false;
      }
      handleSessionExpired();
      return true;
    },
    [handleSessionExpired],
  );

  const fetchPassportData = useCallback(async (): Promise<PassportV2Data> => {
    const [overviewData, badgesData, challengesData] = await Promise.all([
      yunicityApi.getMyPassport(),
      yunicityApi.getMyPassportBadges(),
      yunicityApi.getMyPassportChallenges(),
    ]);
    return { overview: overviewData, badges: badgesData, challenges: challengesData };
  }, [yunicityApi]);

  const applyPassportData = useCallback((data: PassportV2Data) => {
    setOverview(data.overview);
    setBadges(data.badges);
    setChallenges(data.challenges);
    setNeedsActivation(false);
  }, []);

  const reload = useCallback(async () => {
    if (!isAuthenticated || isSessionExpired) {
      loadGeneration.current += 1;
      clearPassportData();
      setIsLoading(false);
      return;
    }
    const current = ++loadGeneration.current;
    const isCurrent = () => current === loadGeneration.current;
    const expectedUserId = userId;
    setIsLoading(true);
    setError(null);
    try {
      const profileData = await yunicityApi.getProfileMe();
      if (!isCurrent()) return;
      if (!isProfileOwnedBy(profileData, expectedUserId)) {
        // Protection A : profil d'un autre compte (jeton substitué) → rechargement ENTIER rejeté.
        // Les lectures V2, sans champ propriétaire, ne sont pas lancées pour ce rechargement.
        clearPassportData();
        setProfile(null);
        setError(PASSPORT_IDENTITY_MISMATCH_MESSAGE);
        return;
      }
      setProfile(profileData);
      try {
        const data = await fetchPassportData();
        if (!isCurrent()) return;
        applyPassportData(data);
      } catch (err) {
        if (!isCurrent()) return;
        if (handleAuthError(err)) {
          return;
        }
        if (isPassportNotActiveError(err)) {
          clearPassportData();
          setNeedsActivation(true);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (handleAuthError(err)) {
        return;
      }
      setError(humanizePassportMeLoadError(err, "Impossible de charger votre Passport."));
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  }, [
    applyPassportData,
    clearPassportData,
    fetchPassportData,
    handleAuthError,
    isAuthenticated,
    isSessionExpired,
    userId,
    yunicityApi,
  ]);

  // Déclaré AVANT l'effet de chargement : au changement de citoyen, on vide puis on recharge.
  useEffect(() => {
    clearPassportData();
    setProfile(null);
    setError(null);
    setIsActivating(false);
    setClaimingCode(null);
    setClaimError(null);
    setClaimSuccess(null);
    setDataUserId(userId);
    if (userId !== null) setIsLoading(true);
    return () => {
      // Changement de citoyen, déconnexion ou démontage : réponses et mutations en cours invalidées.
      session.current += 1;
      loadGeneration.current += 1;
    };
  }, [clearPassportData, userId]);

  useEffect(() => {
    if (!isAuthenticated) {
      setIsLoading(false);
      return;
    }
    setIsSessionExpired(false);
    void reload();
  }, [isAuthenticated, userId, reload]);

  const activate = useCallback(async () => {
    if (isSessionExpired) {
      return;
    }
    const current = session.current;
    const isCurrent = () => current === session.current;
    const expectedUserId = userId;
    setIsActivating(true);
    setError(null);
    const city = profile?.city?.trim() || user?.city?.trim() || undefined;
    try {
      const activated = await yunicityApi.activatePassport(city ? { city } : {});
      if (!isCurrent()) return;
      if (!isPassportOwnedBy(activated, expectedUserId)) {
        // Protection A : Passport d'un autre compte. L'écriture serveur a eu lieu pour le titulaire
        // du jeton ; rien n'est affiché ni rechargé ici.
        setError(PASSPORT_IDENTITY_MISMATCH_MESSAGE);
        return;
      }
      try {
        const data = await fetchPassportData();
        if (!isCurrent()) return;
        applyPassportData(data);
      } catch (loadErr) {
        if (!isCurrent()) return;
        if (handleAuthError(loadErr)) {
          return;
        }
        setError(
          humanizePassportMeLoadError(
            loadErr,
            "Passport activé, mais l'affichage V2 est momentanément indisponible.",
          ),
        );
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (handleAuthError(err)) {
        return;
      }
      setError(humanizePassportMeLoadError(err, "Activation impossible."));
    } finally {
      if (isCurrent()) setIsActivating(false);
    }
  }, [
    applyPassportData,
    fetchPassportData,
    handleAuthError,
    isSessionExpired,
    profile?.city,
    user?.city,
    userId,
    yunicityApi,
  ]);

  const claimReward = useCallback(
    async (challengeCode: string) => {
      if (isSessionExpired) {
        return;
      }
      const current = session.current;
      const isCurrent = () => current === session.current;
      setClaimingCode(challengeCode);
      setClaimError(null);
      setClaimSuccess(null);
      try {
        const result = await yunicityApi.claimChallengeReward(challengeCode);
        if (!isCurrent()) return;
        setClaimSuccess(result);
        const data = await fetchPassportData();
        if (!isCurrent()) return;
        applyPassportData(data);
      } catch (err) {
        if (!isCurrent()) return;
        if (handleAuthError(err)) {
          return;
        }
        setClaimError(
          humanizeChallengeClaimError(err, "Impossible de réclamer cette récompense."),
        );
      } finally {
        if (isCurrent()) setClaimingCode(null);
      }
    },
    [applyPassportData, fetchPassportData, handleAuthError, isSessionExpired, yunicityApi],
  );

  const clearClaimFeedback = useCallback(() => {
    setClaimError(null);
    setClaimSuccess(null);
  }, []);

  // Rendu de transition (citoyen confirmé, effets pas encore passés) : rien de l'ancien citoyen.
  const isCurrentUserData = dataUserId === userId;

  return {
    overview: isCurrentUserData ? overview : null,
    badges: isCurrentUserData ? badges : null,
    challenges: isCurrentUserData ? challenges : null,
    profile: isCurrentUserData ? profile : null,
    error: isCurrentUserData ? error : null,
    isLoading: isCurrentUserData ? isLoading : userId !== null,
    needsActivation: isCurrentUserData ? needsActivation : false,
    isSessionExpired: isCurrentUserData || userId === null ? isSessionExpired : false,
    isActivating: isCurrentUserData ? isActivating : false,
    claimingCode: isCurrentUserData ? claimingCode : null,
    claimError: isCurrentUserData ? claimError : null,
    claimSuccess: isCurrentUserData ? claimSuccess : null,
    reload,
    activate,
    claimReward,
    clearClaimFeedback,
  };
}
