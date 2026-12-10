"use client";

import {
  consumeAccountChangedNotice,
  decideAccountSwitchReload,
  maskSession,
  type AccountTransition,
} from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useState } from "react";

import { reloadPage } from "./reload-page";

export interface AccountSwitchGuard {
  /** À passer à `createAuthClient` (références stables). */
  callbacks: {
    onAccountChanged: (transition: AccountTransition) => void;
    onSessionUnverified: () => void;
  };
  /** État sûr « Session à vérifier » : masquage maintenu, aucun rechargement automatique. */
  blocked: boolean;
  /** Message D-B3 affiché après le rechargement provoqué par un changement de compte. */
  noticeVisible: boolean;
  dismissNotice: () => void;
}

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — réaction du fournisseur web au verrou du client
 * (cadrage §2.5, §2.6) : masquage immédiat, purge des caches de session, rechargement gardé
 * contre les boucles, sinon état sûr.
 *
 * @param prepareReload fonction STABLE (niveau module) qui purge les caches de l'ancien compte.
 */
export function useAccountSwitchGuard(prepareReload: () => void): AccountSwitchGuard {
  const [blocked, setBlocked] = useState(false);
  const [noticeVisible, setNoticeVisible] = useState(false);

  const callbacks = useMemo(
    () => ({
      onAccountChanged: (transition: AccountTransition) => {
        maskSession(document.documentElement);
        prepareReload();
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
    [prepareReload],
  );

  useEffect(() => {
    if (consumeAccountChangedNotice(() => window.sessionStorage)) {
      setNoticeVisible(true);
    }
  }, []);

  const dismissNotice = useCallback(() => setNoticeVisible(false), []);

  return { callbacks, blocked, noticeVisible, dismissNotice };
}
