"use client";

import { SessionGuardLayer } from "@/components/auth/session-guard-layer";
import { YunicityBrandLoader } from "@/components/brand";
import { useAuth } from "@/lib/auth/auth-provider";
import { buildCurrentAppPath, buildLoginUrlWithNext } from "@yunicity/utils";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

const SESSION_LOADER_MESSAGE = "Chargement de la session…";

/** L'écran sûr rendu ici n'affiche jamais le message de changement de compte. */
const ignoreNoticeDismiss = (): void => undefined;

export function ProtectedRoute({ children }: { children: ReactNode }) {
  return <ProtectedRouteInner>{children}</ProtectedRouteInner>;
}

/**
 * AUTH-REFRESH-TIMEOUT-01 (D9) — une route protégée ne renvoie vers `/login` que pour un visiteur
 * CONFIRMÉ (`anonymous`, sans verrou) :
 * - `pending` : attente ;
 * - `authenticated` : la page ;
 * - `anonymous` confirmé : redirection vers `/login` avec le chemin de retour ;
 * - `unknown` ou verrou `SESSION_UNVERIFIED` : l'URL courante est conservée, écran sûr, aucune
 *   redirection — « Recharger » recharge donc la page protégée elle-même.
 * Le verrou est vérifié avant `authenticated` (D10) : sous verrou, aucun enfant protégé n'est rendu.
 */
function ProtectedRouteInner({ children }: { children: ReactNode }) {
  const { isAuthenticated, isLoading, sessionStatus, sessionBlocked } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [isClient, setIsClient] = useState(false);
  const confirmedVisitor =
    !isLoading && !isAuthenticated && sessionStatus === "anonymous" && !sessionBlocked;

  useEffect(() => {
    setIsClient(true);
  }, []);

  useEffect(() => {
    if (!isClient || !confirmedVisitor) {
      return;
    }
    const search = window.location.search.startsWith("?")
      ? window.location.search.slice(1)
      : window.location.search;
    const returnPath = buildCurrentAppPath(pathname, search);
    router.replace(buildLoginUrlWithNext(returnPath));
  }, [confirmedVisitor, isClient, pathname, router]);

  if (!isClient) {
    return <YunicityBrandLoader message={SESSION_LOADER_MESSAGE} />;
  }

  // D10 : le verrou passe AVANT tout contenu authentifié — un utilisateur encore présent dans le
  // contexte ne le contourne pas. Le fournisseur affiche l'écran sûr.
  if (sessionBlocked) {
    return null;
  }

  if (isLoading) {
    return <YunicityBrandLoader message={SESSION_LOADER_MESSAGE} />;
  }

  if (isAuthenticated) {
    return <>{children}</>;
  }

  if (confirmedVisitor) {
    return null;
  }

  // Indéterminé sans verrou (réseau, 5xx au démarrage) : la route affiche elle-même l'écran sûr,
  // sans aucun contenu protégé.
  return <SessionGuardLayer blocked noticeVisible={false} onDismissNotice={ignoreNoticeDismiss} />;
}
