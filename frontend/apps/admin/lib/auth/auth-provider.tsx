"use client";

import type { AuthUser, LoginRequest } from "@yunicity/types";
import { createAdminCockpitApi, type AdminCockpitApi } from "@/lib/admin-cockpit-api";
import { createAdminActivationWavesApi } from "@/lib/admin-activation-waves-api";
import {
  MemoryTokenStorage,
  attachPageCacheGuard,
  createAdminAnalyticsApi,
  createAdminPlatformConfigApi,
  createAdminActivityApi,
  createAdminEventsApi,
  createAdminReportsApi,
  createAdminStaffApi,
  createAdminOrganizationsApi,
  createAdminPartnersApi,
  createAdminPassportsApi,
  createAuthClient,
  createPartnerLeadsApi,
  createPartnerOffersAdminApi,
  createPartnerCreatorContentAdminApi,
  createOrganizationApi,
  createPartnerOffersApi,
  createPartnersApi,
  createScanApi,
  getWebApiBaseUrl,
  humanizeAuthFailure,
  isLogoutUnconfirmedError,
  isSessionSupersededError,
  type AdminActivationWavesApi,
  type AdminAnalyticsApi,
  type AdminPlatformConfigApi,
  type AdminActivityApi,
  type AdminEventsApi,
  type AdminReportsApi,
  type AdminStaffApi,
  type AdminOrganizationsApi,
  type AdminPartnersApi,
  type AdminPassportsApi,
  type OrganizationApi,
  type PartnerLeadsApi,
  type PartnerCreatorContentAdminApi,
  type PartnerOffersAdminApi,
  type PartnerOffersApi,
  type PartnersApi,
  type ScanApi,
} from "@yunicity/utils";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { SessionGuardLayer } from "@/components/auth/session-guard-layer";

import { reloadPage } from "./reload-page";
import { useAccountSwitchGuard } from "./use-account-switch-guard";

interface AuthContextValue {
  user: AuthUser | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  /**
   * AUTH-REFRESH-TIMEOUT-01 (D7) — écran sûr affiché (client verrouillé : compte non confirmé ou
   * changé). Aucune navigation automatique ne doit alors conclure « déconnecté ».
   */
  sessionBlocked: boolean;
  error: string | null;
  partnerLeadsApi: PartnerLeadsApi;
  partnerOffersAdminApi: PartnerOffersAdminApi;
  partnerCreatorContentAdminApi: PartnerCreatorContentAdminApi;
  partnerOffersApi: PartnerOffersApi;
  organizationApi: OrganizationApi;
  scanApi: ScanApi;
  partnersApi: PartnersApi;
  adminCockpitApi: AdminCockpitApi;
  adminAnalyticsApi: AdminAnalyticsApi;
  adminPlatformConfigApi: AdminPlatformConfigApi;
  adminActivityApi: AdminActivityApi;
  adminEventsApi: AdminEventsApi;
  adminReportsApi: AdminReportsApi;
  adminStaffApi: AdminStaffApi;
  adminOrganizationsApi: AdminOrganizationsApi;
  adminPartnersApi: AdminPartnersApi;
  adminPassportsApi: AdminPassportsApi;
  adminActivationWavesApi: AdminActivationWavesApi;
  login: (payload: LoginRequest) => Promise<void>;
  logout: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const storage = useMemo(() => new MemoryTokenStorage(), []);
  const apiBaseUrl = getWebApiBaseUrl();
  const accountSwitch = useAccountSwitchGuard();
  const { onAccountChanged, onSessionUnverified } = accountSwitch.callbacks;
  const { releaseAfterExplicitTransition } = accountSwitch;

  const client = useMemo(
    () =>
      createAuthClient({
        apiBaseUrl,
        platform: "admin",
        storage,
        // AUTH-REFRESH-ACCOUNT-SWITCH-01 : activation explicite (P-2, D-B9).
        accountSwitchProtection: true,
        onAccountChanged,
        onSessionUnverified,
        onSessionCleared: (reason) => {
          setUser(null);
          // D10 : seule une déconnexion explicite terminée lève le verrou du fournisseur — jamais
          // le simple fait que `user` vaille null (session indéterminée).
          if (reason === "explicit") {
            releaseAfterExplicitTransition();
          }
        },
      }),
    [storage, apiBaseUrl, onAccountChanged, onSessionUnverified, releaseAfterExplicitTransition],
  );

  // Cache arrière / avant (D-B6, P-1) : tout le contenu masqué avant la mise en cache, démasqué
  // seulement après vérification « même compte ».
  useEffect(
    () =>
      attachPageCacheGuard({
        target: window,
        root: document.documentElement,
        client,
        onVerified: async () => {
          setUser(await client.me());
        },
        // E2 : aucune session avant la suspension ET refus explicite du serveur.
        onNoSession: () => setUser(null),
        // Masque maintenu : session vérifiée → rechargement ; sinon → état sûr.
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

  const partnerLeadsApi = useMemo(
    () => createPartnerLeadsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const partnerOffersAdminApi = useMemo(
    () => createPartnerOffersAdminApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const partnerCreatorContentAdminApi = useMemo(
    () => createPartnerCreatorContentAdminApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const partnerOffersApi = useMemo(
    () => createPartnerOffersApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const organizationApi = useMemo(
    () => createOrganizationApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const scanApi = useMemo(() => createScanApi(client, apiBaseUrl), [client, apiBaseUrl]);

  const partnersApi = useMemo(() => createPartnersApi(client, apiBaseUrl), [client, apiBaseUrl]);

  const adminCockpitApi = useMemo(
    () => createAdminCockpitApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminAnalyticsApi = useMemo(
    () => createAdminAnalyticsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminPlatformConfigApi = useMemo(
    () => createAdminPlatformConfigApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminActivityApi = useMemo(
    () => createAdminActivityApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminEventsApi = useMemo(
    () => createAdminEventsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminReportsApi = useMemo(
    () => createAdminReportsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminStaffApi = useMemo(
    () => createAdminStaffApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminOrganizationsApi = useMemo(
    () => createAdminOrganizationsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminPartnersApi = useMemo(
    () => createAdminPartnersApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminPassportsApi = useMemo(
    () => createAdminPassportsApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  const adminActivationWavesApi = useMemo(
    () => createAdminActivationWavesApi(client, apiBaseUrl),
    [client, apiBaseUrl],
  );

  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      try {
        await client.refreshAccessToken();
        const me = await client.me();
        if (!cancelled) {
          setUser(me);
        }
      } catch (error) {
        // Démarrage rendu caduc par une connexion explicite : ne pas effacer la nouvelle session.
        if (!cancelled && !isSessionSupersededError(error)) {
          setUser(null);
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

  const login = useCallback(
    async (payload: LoginRequest) => {
      setError(null);
      try {
        const response = await client.login(payload);
        setUser(response.user);
        // D10 : nouveau compte établi dans le même lot de rendu, démasquage après commit.
        releaseAfterExplicitTransition();
      } catch (err) {
        setError(humanizeAuthFailure(err, "Connexion impossible."));
      }
    },
    [client, releaseAfterExplicitTransition],
  );

  const logout = useCallback(async () => {
    setError(null);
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
        setError(error.message);
        return;
      }
      throw error;
    }
    setUser(null);
  }, [client]);

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAuthenticated: user !== null,
      sessionBlocked: accountSwitch.blocked,
      error,
      partnerLeadsApi,
      partnerOffersAdminApi,
      partnerCreatorContentAdminApi,
      partnerOffersApi,
      organizationApi,
      scanApi,
      partnersApi,
      adminCockpitApi,
      adminAnalyticsApi,
      adminPlatformConfigApi,
      adminActivityApi,
      adminEventsApi,
      adminReportsApi,
      adminStaffApi,
      adminOrganizationsApi,
      adminPartnersApi,
      adminPassportsApi,
      adminActivationWavesApi,
      login,
      logout,
      clearError,
    }),
    [
      user,
      isLoading,
      error,
      partnerLeadsApi,
      partnerOffersAdminApi,
      partnerCreatorContentAdminApi,
      partnerOffersApi,
      organizationApi,
      scanApi,
      partnersApi,
      adminCockpitApi,
      adminAnalyticsApi,
      adminPlatformConfigApi,
      adminActivityApi,
      adminEventsApi,
      adminReportsApi,
      adminStaffApi,
      adminOrganizationsApi,
      adminPartnersApi,
      adminPassportsApi,
      adminActivationWavesApi,
      login,
      logout,
      clearError,
      accountSwitch.blocked,
    ],
  );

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
