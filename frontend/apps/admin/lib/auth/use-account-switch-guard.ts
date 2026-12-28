"use client";

import {
  consumeAccountChangedNotice,
  decideAccountSwitchReload,
  maskSession,
  unmaskSession,
  type AccountTransition,
} from "@yunicity/utils";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";

import { reloadPage } from "./reload-page";

export interface AccountSwitchGuard {
  /** À passer à `createAuthClient` (références stables). */
  callbacks: {
    onAccountChanged: (transition: AccountTransition) => void;
    onSessionUnverified: () => void;
  };
  /** État sûr « Session à vérifier » : tout le contenu reste masqué (P-1). */
  blocked: boolean;
  /** Message D-B3 affiché après le rechargement provoqué par un changement de compte. */
  noticeVisible: boolean;
  dismissNotice: () => void;
  /**
   * AUTH-REFRESH-TIMEOUT-01 (D10) — à appeler UNIQUEMENT sur une transition explicite du client
   * (déconnexion terminée localement, connexion réussie), dans le même lot de mises à jour que les
   * nouvelles données de session. Jamais sur un simple `user === null` (session indéterminée).
   */
  releaseAfterExplicitTransition: () => void;
}

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — réaction du fournisseur admin au verrou du client
 * (cadrage §2.5, §2.6, D-B9). Même mécanique que le web (`apps/web/lib/auth`), sans cache
 * applicatif à purger : le rechargement complet suffit.
 */
export function useAccountSwitchGuard(): AccountSwitchGuard {
  const [blocked, setBlocked] = useState(false);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [unmaskPending, setUnmaskPending] = useState(false);

  const callbacks = useMemo(
    () => ({
      onAccountChanged: (transition: AccountTransition) => {
        maskSession(document.documentElement);
        if (decideAccountSwitchReload(() => window.sessionStorage, transition, Date.now()) === "reload") {
          reloadPage();
          return;
        }
        setBlocked(true);
      },
      onSessionUnverified: () => {
        maskSession(document.documentElement);
        setBlocked(true);
      },
    }),
    [],
  );

  useEffect(() => {
    if (consumeAccountChangedNotice(() => window.sessionStorage)) {
      setNoticeVisible(true);
    }
  }, []);

  const dismissNotice = useCallback(() => setNoticeVisible(false), []);

  /**
   * D10 — le verrou est levé dans le MÊME rendu que les nouvelles données ; le masque n'est retiré
   * qu'après leur application au DOM (effet de mise en page, avant l'affichage) : aucune image ne
   * montre l'ancienne identité démasquée.
   */
  const releaseAfterExplicitTransition = useCallback(() => {
    setBlocked(false);
    setUnmaskPending(true);
  }, []);

  useLayoutEffect(() => {
    if (!unmaskPending) {
      return;
    }
    unmaskSession(document.documentElement);
    setUnmaskPending(false);
  }, [unmaskPending]);

  return { callbacks, blocked, noticeVisible, dismissNotice, releaseAfterExplicitTransition };
}
