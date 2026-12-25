"use client";

import { ACCOUNT_CHANGED_NOTICE, SESSION_GUARD_OVERLAY_ATTRIBUTE } from "@yunicity/utils";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { reloadPage } from "@/lib/auth/reload-page";

interface SessionGuardLayerProps {
  blocked: boolean;
  noticeVisible: boolean;
  onDismissNotice: () => void;
}

const OVERLAY_ATTRIBUTES = { [SESSION_GUARD_OVERLAY_ATTRIBUTE]: "" };

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — état sûr et message D-B3 de l'admin. Portail direct sous
 * `<body>` : c'est le seul élément que le masquage admin (tout le contenu, P-1) laisse visible.
 */
export function SessionGuardLayer({ blocked, noticeVisible, onDismissNotice }: SessionGuardLayerProps) {
  const [mounted, setMounted] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (blocked) {
      dialogRef.current?.focus();
    }
  }, [blocked, mounted]);

  if (!mounted || (!blocked && !noticeVisible)) {
    return null;
  }

  return createPortal(
    <div {...OVERLAY_ATTRIBUTES}>
      {blocked ? (
        <div
          ref={dialogRef}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="session-guard-title"
          aria-describedby="session-guard-description"
          tabIndex={-1}
          className="fixed inset-0 z-[1000] flex items-center justify-center bg-background p-4 focus:outline-none"
        >
          <div className="w-full max-w-sm space-y-4 text-center">
            <h2 id="session-guard-title" className="text-lg font-semibold text-foreground">
              Session à vérifier
            </h2>
            <p id="session-guard-description" className="text-sm text-muted-foreground">
              Nous n’avons pas pu confirmer le compte connecté. Rechargez la page pour continuer.
            </p>
            <button
              type="button"
              onClick={reloadPage}
              className="inline-flex min-h-[44px] items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              Recharger
            </button>
          </div>
        </div>
      ) : (
        <div
          role="status"
          className="fixed inset-x-0 top-0 z-[1000] flex items-center justify-center gap-3 border-b bg-background px-4 py-2 text-sm text-foreground shadow-sm"
        >
          <p>{ACCOUNT_CHANGED_NOTICE}</p>
          <button
            type="button"
            onClick={onDismissNotice}
            className="min-h-[44px] rounded-md px-3 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Fermer
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
