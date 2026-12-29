"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import type { PassportMe } from "@yunicity/types";
import {
  isAuthError,
  isPassportOwnedBy,
  isQrOfPassport,
  PASSPORT_QR_UNVERIFIED_MESSAGE,
} from "@yunicity/utils";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * QR Passport + ancien `GET /passport/me` (niveau, compteur d'utilisations).
 *
 * ── Cycle de session (PASSPORT-SESSION-ISOLATION-01) ────────────────────────
 * `yunicityApi` est stable pour toute la vie de l'application : le contexte est identifié par
 * `enabled` + `hasActivePassport` + `user.id` (même règle que `usePassportRedemptions`).
 * - Chaque état est stocké AVEC la clé qui l'a produit ; seul celui de la clé courante est
 *   rendu, dès le rendu de transition : jamais le QR ni le Passport d'un autre citoyen.
 * - Changement de clé, désactivation, démontage et nouveau `reload` invalident toute réponse
 *   en cours (`generation`) : une ancienne réponse ou erreur ne modifie jamais l'état courant.
 * - Le Passport est demandé POUR `user.id` : si le cache de session n'est pas encore
 *   synchronisé sur ce citoyen (effet du fournisseur, exécuté après celui-ci), il est contourné.
 *
 * ── Identité du contenu (protection A) ──────────────────────────────────────
 * La clé dit pour QUI la requête est partie, pas à qui appartient la réponse (le jeton envoyé
 * peut avoir changé de compte : H7). Le Passport est retenu seulement si `user_id` = citoyen de la
 * clé ; le QR seulement si son `passport_number` = celui de ce Passport vérifié. Passport absent,
 * étranger ou contrôle en échec : aucun QR. Pendant un rechargement, aucun QR (ni l'ancien).
 * Protection PARTIELLE : la cause (refresh qui change de compte) relève du client d'authentification.
 */
// TODO(debt): legacy /passport/me + QR — migrer level/XP vers V2 en R2.

type Snapshot = {
  /** Contexte (identifiant du citoyen) qui a produit cet état ; `null` = aucun. */
  key: string | null;
  passportMe: PassportMe | null;
  qrPayload: string | null;
  isLoading: boolean;
  error: string | null;
};

function emptySnapshot(key: string | null): Snapshot {
  return { key, passportMe: null, qrPayload: null, isLoading: false, error: null };
}

export function usePassportMobileExtras(enabled: boolean, hasActivePassport = true) {
  const { yunicityApi, user } = useAuth();
  const contextKey = enabled && hasActivePassport && user?.id ? user.id : null;
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(null));
  // Toute réponse dont la génération n'est plus la courante est ignorée.
  const generation = useRef(0);

  const load = useCallback(
    async (key: string) => {
      const current = ++generation.current;
      setSnapshot({ ...emptySnapshot(key), isLoading: true });
      try {
        const [legacyPassport, qrData] = await Promise.all([
          yunicityApi.tryGetPassportMe(key),
          yunicityApi.getPassportQr(),
        ]);
        if (current !== generation.current) return;
        // Protection A : le Passport n'est retenu que s'il appartient au citoyen de la clé ; le QR
        // n'est rendu que s'il désigne CE Passport vérifié. Sinon, rien — aucun repli sur un
        // ancien QR (l'état de la clé est remplacé).
        const verifiedPassport =
          legacyPassport && isPassportOwnedBy(legacyPassport, key) ? legacyPassport : null;
        const qrVerified = verifiedPassport !== null && isQrOfPassport(qrData, verifiedPassport);
        setSnapshot({
          key,
          passportMe: verifiedPassport,
          qrPayload: qrVerified ? qrData.qr_payload : null,
          isLoading: false,
          error: qrVerified ? null : PASSPORT_QR_UNVERIFIED_MESSAGE,
        });
      } catch (err) {
        if (current !== generation.current) return;
        setSnapshot({
          ...emptySnapshot(key),
          error: isAuthError(err) ? err.message : "Impossible de charger le QR Passport.",
        });
      }
    },
    [yunicityApi],
  );

  useEffect(() => {
    if (contextKey === null) {
      // Désactivation, Passport inactif ou déconnexion : rien ne doit survivre au contexte.
      generation.current += 1;
      setSnapshot(emptySnapshot(null));
      return;
    }
    void load(contextKey);
    return () => {
      // Changement de citoyen, désactivation ou démontage : réponses en cours invalidées.
      generation.current += 1;
    };
  }, [contextKey, load]);

  const reload = useCallback(async () => {
    if (contextKey === null) return;
    await load(contextKey);
  }, [contextKey, load]);

  // Seul l'état du contexte COURANT est exposé ; avant sa première réponse : chargement.
  const visible =
    contextKey !== null && snapshot.key === contextKey
      ? snapshot
      : { ...emptySnapshot(contextKey), isLoading: contextKey !== null };

  return {
    passportMe: visible.passportMe,
    qrPayload: visible.qrPayload,
    isLoading: visible.isLoading,
    error: visible.error,
    reload,
  };
}
