"use client";

import { Button } from "@yunicity/ui/primitives";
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
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — état sûr « Session à vérifier » (§2.5) et message D-B3
 * (§2.6). Rendu en portail, directement sous `<body>`, pour rester visible quand la page est
 * masquée.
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
          className="fixed inset-0 z-[1000] flex items-center justify-center bg-yunicity-canvas p-4 focus:outline-none"
        >
          <div className="w-full max-w-sm space-y-4 text-center">
            <h2 id="session-guard-title" className="text-lg font-bold text-yunicity-ink">
              Session à vérifier
            </h2>
            <p id="session-guard-description" className="text-sm text-yunicity-ink">
              Nous n’avons pas pu confirmer le compte connecté. Rechargez la page pour continuer.
            </p>
            <Button onClick={reloadPage}>Recharger</Button>
          </div>
        </div>
      ) : (
        <div
          role="status"
          className="fixed inset-x-0 top-0 z-[1000] flex items-center justify-center gap-3 border-b border-yunicity-border bg-yunicity-canvas px-4 py-2 text-sm text-yunicity-ink shadow-sm"
        >
          <p>{ACCOUNT_CHANGED_NOTICE}</p>
          <Button variant="ghost" size="sm" onClick={onDismissNotice}>
            Fermer
          </Button>
        </div>
      )}
    </div>,
    document.body,
  );
}
