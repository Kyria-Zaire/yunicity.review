"use client";

import type { AuthUser, LoginRequest, RegisterRequest } from "@yunicity/types";
import {
  MemoryTokenStorage,
  attachPageCacheGuard,
  clearAuthorizedMediaSession,
  createAuthClient,
  createYunicityApi,
  getWebApiBaseUrl,
  humanizeAuthFailure,
  isLogoutUnconfirmedError,
  isRegistrationPending,
  isServerRefreshRefusal,
  isSessionSupersededError,
  rememberPendingVerificationEmail,
  syncPassportSessionUser,
  type YunicityApi,
} from "@yunicity/utils";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { SessionGuardLayer } from "@/components/auth/session-guard-layer";

import { reloadPage } from "./reload-page";
import { useAccountSwitchGuard } from "./use-account-switch-guard";

/** Avant un rechargement pour changement de compte : rien de l'ancien compte ne survit. */
function purgeSessionCachesBeforeReload(): void {
  try {
    clearAuthorizedMediaSession();
  } catch {
    /* ne jamais bloquer le rechargement */
  }
  syncPassportSessionUser(null);
}

/**
 * Issue d'une inscription (AUTH-01).
 *
 * `verification_required` n'est PAS un échec : le compte existe, mais aucune
 * session n'est ouverte tant que l'adresse n'est pas confirmée. Un simple
 * booléen ne saurait pas distinguer ce cas d'une inscription refusée.
 */
export type RegisterOutcome =
  | { status: "authenticated" }
  | { status: "verification_required" }
  | { status: "failed" };

/**
 * État de session établi par le fournisseur (AUTH-REFRESH-ACCOUNT-SWITCH-01) :
 * - `pending` : démarrage en cours ;
 * - `authenticated` : session confirmée (compte vérifié) ;
 * - `anonymous` : absence de session CONFIRMÉE (refus explicite du serveur, déconnexion) ;
 * - `unknown` : démarrage en erreur (réseau, 5xx, vérification impossible) — jamais un visiteur.
 */
export type SessionStatus = "pending" | "authenticated" | "anonymous" | "unknown";

/**
 * AUTH-REFRESH-TIMEOUT-01 (R13) — marque d'une session de ce fournisseur.
 *
 * Renouvelée à chaque session établie (démarrage réussi, connexion, inscription avec session) ou
 * terminée (déconnexion, session effacée, absence confirmée au retour du cache) ; inchangée pendant
 * `refreshUser` et la restauration bfcache du même compte. Deux sessions successives du même compte
 * ont donc deux marques distinctes, même si aucun consommateur n'a vu `user === null` entre elles.
 * Un `Symbol` est unique par construction : aucune collision avec une marque conservée par un cache
 * de module qui survit au remontage du fournisseur.
 */
export type SessionMarker = symbol;

function newSessionMarker(): SessionMarker {
  return Symbol("yunicity-session");
}

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  sessionStatus: SessionStatus;
  /** R13 — marque de la session courante (voir `SessionMarker`). */
  sessionMarker: SessionMarker;
  isAuthenticated: boolean;
  /**
   * AUTH-REFRESH-TIMEOUT-01 (D9) — verrou « Session à vérifier » posé : l'écran sûr est affiché
   * par ce fournisseur ; les routes protégées restent sur l'URL courante, sans redirection.
   */
  sessionBlocked: boolean;
  error: string | null;
  yunicityApi: YunicityApi;
  login: (payload: LoginRequest) => Promise<boolean>;
  register: (payload: RegisterRequest) => Promise<RegisterOutcome>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [sessionStatus, setSessionStatus] = useState<SessionStatus>("pending");
  const [sessionMarker, setSessionMarker] = useState<SessionMarker>(newSessionMarker);
  const [error, setError] = useState<string | null>(null);

  const storage = useMemo(() => new MemoryTokenStorage(), []);

  const apiBaseUrl = getWebApiBaseUrl();
  const accountSwitch = useAccountSwitchGuard(purgeSessionCachesBeforeReload);
  const { onAccountChanged, onSessionUnverified } = accountSwitch.callbacks;
  const { releaseAfterExplicitTransition } = accountSwitch;

  const client = useMemo(
    () =>
      createAuthClient({
        apiBaseUrl,
        platform: "web",
        storage,
        // AUTH-REFRESH-ACCOUNT-SWITCH-01 : activation explicite (P-2).
        accountSwitchProtection: true,
        onAccountChanged,
        onSessionUnverified,
        onSessionCleared: (reason) => {
          // Point central : logout, 401 final, refresh refusé, session révoquée.
          try {
            clearAuthorizedMediaSession();
          } catch {
            /* ne jamais bloquer la déconnexion */
          }
          syncPassportSessionUser(null);
          setUser(null);
          // R13 : session terminée.
          setSessionMarker(newSessionMarker());
          // Seules une déconnexion explicite et une absence CONFIRMÉE par le serveur font de
          // l'utilisateur un visiteur. Une perte LOCALE (refresh en erreur réseau…) — ou toute cause
          // non reconnue — laisse l'identité indéterminée : jamais de bascule publique automatique.
          setSessionStatus(reason === "explicit" || reason === "refused" ? "anonymous" : "unknown");
          // D10 : déconnexion explicite terminée localement — le client vient d'effacer SON verrou ;
          // le fournisseur lève le sien dans le même rendu, après le retrait des données ci-dessus.
          if (reason === "explicit") {
            releaseAfterExplicitTransition();
          }
        },
      }),
    [apiBaseUrl, storage, onAccountChanged, onSessionUnverified, releaseAfterExplicitTransition],
  );

  const yunicityApi = useMemo(
    () => createYunicityApi(client, apiBaseUrl),
    [apiBaseUrl, client],
  );

  const refreshUser = useCallback(async () => {
    const me = await client.me();
    setUser(me);
    setSessionStatus("authenticated");
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      try {
        await client.refreshAccessToken();
        const me = await client.me();
        if (!cancelled) {
          setUser(me);
          // R13 : session établie au démarrage.
          setSessionMarker(newSessionMarker());
          setSessionStatus("authenticated");
        }
      } catch (error) {
        // Démarrage rendu caduc par une connexion explicite : ne pas effacer la nouvelle session.
        if (!cancelled && !isSessionSupersededError(error)) {
          setUser(null);
          // Seul un refus explicite du serveur confirme l'absence de session ; toute autre erreur
          // laisse l'identité indéterminée (jamais « visiteur » par défaut).
          setSessionStatus(isServerRefreshRefusal(error) ? "anonymous" : "unknown");
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [client]);

  /**
   * Cache arrière / avant (D-B6) : au `pagehide` persisté, masquage des zones sensibles et
   * suspension du client AVANT la mise en cache ; au `pageshow` persisté, refresh + vérification
   * du compte, démasquage seulement si c'est le même. Changement de compte → rechargement gardé ;
   * vérification impossible → état sûr ; refresh refusé → rechargement (page déconnectée propre).
   */
  useEffect(
    () =>
      attachPageCacheGuard({
        target: window,
        root: document.documentElement,
        client,
        onVerified: async () => {
          setUser(await client.me());
          setSessionStatus("authenticated");
        },
        // E2 : aucune session avant la suspension ET refus explicite du serveur.
        onNoSession: () => {
          setUser(null);
          // R13 : session terminée (absence confirmée au retour du cache).
          setSessionMarker(newSessionMarker());
          setSessionStatus("anonymous");
        },
        // Masque maintenu : session vérifiée → rechargement ; sinon (réseau, réponse
        // invalide, 5xx) → état sûr « Session à vérifier ».
        onRestoreFailed: () => {
          if (client.hasVerifiedSession()) {
            reloadPage();
            return;
          }
          onSessionUnverified();
        },
      }),
    [client, onSessionUnverified],
  );

  useEffect(() => {
    syncPassportSessionUser(user?.id ?? null);
  }, [user?.id]);

  /** Switch de compte A→B sans passer par clearSession (ex. login direct). */
  const previousUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const previous = previousUserIdRef.current;
    const next = user?.id ?? null;
    if (previous === undefined) {
      previousUserIdRef.current = next;
      return;
    }
    if (previous && next && previous !== next) {
      try {
        clearAuthorizedMediaSession();
      } catch {
        /* ignore */
      }
    }
    previousUserIdRef.current = next;
  }, [user?.id]);

  const login = useCallback(
    async (payload: LoginRequest) => {
      setError(null);
      try {
        const response = await client.login(payload);
        // Connexion (y compris A→B) : nouvelle génération média, pas de Blob hérité.
        try {
          clearAuthorizedMediaSession();
        } catch {
          /* ignore */
        }
        setUser(response.user);
        // R13 : nouvelle session, même si le compte est le même que la précédente.
        setSessionMarker(newSessionMarker());
        setSessionStatus("authenticated");
        // D10 : connexion réussie (le client a adopté le nouveau compte et levé son verrou) — le
        // masque ne tombe qu'une fois le nouveau compte rendu. Échec : aucun déverrouillage.
        releaseAfterExplicitTransition();
        return true;
      } catch (err) {
        setError(humanizeAuthFailure(err, "Connexion impossible."));
        return false;
      }
    },
    [client, releaseAfterExplicitTransition],
  );

  const register = useCallback(
    async (payload: RegisterRequest): Promise<RegisterOutcome> => {
      setError(null);
      try {
        const response = await client.register(payload);
        if (isRegistrationPending(response)) {
          // Aucun jeton n'a ete emis : renseigner `user` ici rendrait
          // `isAuthenticated` vrai sans session, et toute requete authentifiee
          // echouerait ensuite en 401.
          // L'adresse vient du FORMULAIRE, jamais de la reponse : la reponse uniforme
          // ne porte plus `user` (AUTH-REGISTER-ENUMERATION-01), et une API anterieure
          // qui le renverrait encore ne doit pas etre lue.
          rememberPendingVerificationEmail(payload.email.trim());
          return { status: "verification_required" };
        }
        try {
          clearAuthorizedMediaSession();
        } catch {
          /* ignore */
        }
        setUser(response.user);
        // R13 : session adoptée à l'inscription.
        setSessionMarker(newSessionMarker());
        setSessionStatus("authenticated");
        // D10 (inscription) : session réellement adoptée par le client (jetons posés, verrou client
        // levé) — même ordre que la connexion : nouveau compte rendu, puis démasquage. En attente
        // de confirmation (retour plus haut) ou en échec : aucun déverrouillage.
        releaseAfterExplicitTransition();
        return { status: "authenticated" };
      } catch (err) {
        setError(humanizeAuthFailure(err, "Inscription impossible."));
        return { status: "failed" };
      }
    },
    [client, releaseAfterExplicitTransition],
  );

  const logout = useCallback(async () => {
    setError(null);
    // Même primitive que onSessionCleared (idempotente) — avant credentials.
    try {
      clearAuthorizedMediaSession();
    } catch {
      /* ne jamais bloquer la déconnexion */
    }
    try {
      await client.logout();
    } catch (error) {
      // Connexion survenue pendant `/logout` : la nouvelle session reste intacte.
      if (isSessionSupersededError(error)) {
        return;
      }
      // Déconnecté localement, état serveur non confirmé : on le dit, sans rien affirmer de plus.
      if (isLogoutUnconfirmedError(error)) {
        setUser(null);
        setSessionMarker(newSessionMarker());
        setSessionStatus("anonymous");
        setError(error.message);
        return;
      }
      throw error;
    }
    setUser(null);
    // R13 : session terminée.
    setSessionMarker(newSessionMarker());
    setSessionStatus("anonymous");
  }, [client]);

  const value: AuthContextValue = {
    user,
    isLoading,
    sessionStatus,
    sessionMarker,
    isAuthenticated: user !== null,
    sessionBlocked: accountSwitch.blocked,
    error,
    yunicityApi,
    login,
    register,
    logout,
    refreshUser,
    clearError: () => setError(null),
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
      <SessionGuardLayer
        blocked={accountSwitch.blocked}
        noticeVisible={accountSwitch.noticeVisible}
        onDismissNotice={accountSwitch.dismissNotice}
      />
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth doit être utilisé dans AuthProvider");
  }
  return context;
}
