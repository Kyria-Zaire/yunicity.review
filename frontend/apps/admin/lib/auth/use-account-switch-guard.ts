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
  /** État sûr « Session à vérifier » : tout le contenu reste masqué (P-1). */
  blocked: boolean;
  /** Message D-B3 affiché après le rechargement provoqué par un changement de compte. */
  noticeVisible: boolean;
  dismissNotice: () => void;
}

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — réaction du fournisseur admin au verrou du client
 * (cadrage §2.5, §2.6, D-B9). Même mécanique que le web (`apps/web/lib/auth`), sans cache
 * applicatif à purger : le rechargement complet suffit.
 */
export function useAccountSwitchGuard(): AccountSwitchGuard {
  const [blocked, setBlocked] = useState(false);
  const [noticeVisible, setNoticeVisible] = useState(false);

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

  return { callbacks, blocked, noticeVisible, dismissNotice };
}
