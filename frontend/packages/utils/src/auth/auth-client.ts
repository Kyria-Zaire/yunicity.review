import type {
  AccountDeletionRequest,
  AccountDeletionResponse,
  AccountDeletionStatus,
  AuthResponse,
  CancelAccountDeletionRequest,
  CancelAccountDeletionResponse,
  ResendCancellationRequest,
  ResendCancellationResponse,
  AuthUser,
  ForgotPasswordRequest,
  ForgotPasswordResponse,
  LoginRequest,
  RefreshResponse,
  RegisterRequest,
  RegisterResult,
  RegistrationPendingResponse,
  RegistrationStatus,
  ResendVerificationRequest,
  ResendVerificationResponse,
  ResetPasswordRequest,
  ResetPasswordResponse,
  VerifyEmailRequest,
  VerifyEmailResponse,
} from "@yunicity/types";

import { AccountSwitchGuard, type AccountTransition } from "./account-switch-guard";
import {
  ACCOUNT_CHANGED,
  SESSION_UNVERIFIED,
  isServerRefreshRefusal,
  isSessionGuardError,
  isSessionSupersededError,
  logoutUnconfirmedError,
  parseApiError,
  sessionExpiredError,
  sessionGuardError,
  sessionSupersededError,
  type AuthError,
  type SessionUnverifiedCause,
  type SessionUnverifiedReason,
} from "./auth-errors";
import { RefreshManager } from "./refresh-manager";
import { REFRESH_TIMEOUT_MS, requestRefresh } from "./refresh-request";
import { SESSION_VERIFICATION_TIMEOUT_MS, verifySessionIdentity } from "./session-verification";
import type { TokenStorage } from "../storage/token-storage";

export type AuthPlatform = "web" | "admin" | "mobile";

/**
 * Cause d'un effacement de session (client protégé), transmise à `onSessionCleared` :
 * - `explicit` : déconnexion ou effacement voulu par l'appelant ;
 * - `refused` : absence de session CONFIRMÉE par le serveur (refresh refusé, 401 au rejeu) ;
 * - `unconfirmed` : perte LOCALE sans confirmation (refresh en erreur réseau, réponse invalide,
 *   limite locale) — l'état serveur est inconnu.
 * Le client non protégé (comportement historique) appelle `onSessionCleared` sans cause.
 */
export type SessionClearReason = "explicit" | "refused" | "unconfirmed";

/** Échéance de `/logout` pour un client protégé : au-delà, issue explicite `LOGOUT_UNCONFIRMED`. */
export const LOGOUT_TIMEOUT_MS = 10_000;

/**
 * Lien d'un envoi fait HORS de `client.fetch` (PUT vidéo de secours) avec la session de son
 * départ. `start` reçoit le jeton et doit ouvrir sa requête de façon SYNCHRONE : il est appelé
 * dans la même continuation que le contrôle d'envoi réussi.
 */
export interface SessionBinding {
  /** Premier envoi : attend si nécessaire, relit le jeton, contrôle, puis `start(jeton)`. */
  send: <T>(start: (token: string | null) => Promise<T>) => Promise<T>;
  /** Unique rejeu après 401 : refresh vérifié, puis même envoi contrôlé (jeton relu). */
  replay: <T>(start: (token: string | null) => Promise<T>) => Promise<T>;
}

/** Discrimine les deux issues de `register` sans dépendre du code HTTP. */
export function isRegistrationPending(
  result: RegisterResult,
): result is RegistrationPendingResponse {
  return "verification_required" in result && result.verification_required === true;
}

export interface AuthClientConfig {
  apiBaseUrl: string;
  platform: AuthPlatform;
  storage: TokenStorage;
  maxRefreshAttempts?: number;
  onSessionCleared?: (reason?: SessionClearReason) => void;
  /**
   * AUTH-REFRESH-ACCOUNT-SWITCH-01 — désactivée par défaut (P-2) ; activée explicitement par
   * les clients web et admin. Après tout refresh, le compte est vérifié par `/auth/me` avant
   * que le jeton ne soit publié ou qu'une requête ne soit rejouée ; toute opération
   * authentifiée est liée à la génération de session de son départ.
   */
  accountSwitchProtection?: boolean;
  /** Échéance unique de la vérification (D-B7). Tests uniquement : défaut 10 s. */
  verificationTimeoutMs?: number;
  /**
   * AUTH-REFRESH-TIMEOUT-01 — échéance unique du refresh protégé (envoi → en-têtes, corps,
   * validation), distincte de `verificationTimeoutMs`. Tests uniquement : défaut 10 s. Sans effet
   * sur le chemin historique (option désactivée).
   */
  refreshTimeoutMs?: number;
  /** Échéance de `/logout` (client protégé). Tests uniquement : défaut 10 s. */
  logoutTimeoutMs?: number;
  /** Appelé une seule fois quand un refresh révèle un autre compte que celui de l'onglet. */
  onAccountChanged?: (transition: AccountTransition) => void;
  /**
   * Appelé une seule fois quand le compte ne peut pas être confirmé (état sûr). La cause (D8) est
   * facultative pour les consommateurs : `() => void` reste accepté.
   */
  onSessionUnverified?: (cause?: SessionUnverifiedCause) => void;
}

type AuthInit = RequestInit & { skipAuth?: boolean };

/**
 * Client d'authentification.
 *
 * GÉNÉRATION DE SESSION (client protégé uniquement — C1–C5) : un compteur incrémenté
 * - à toute connexion ou inscription réussie (avant l'écriture des jetons) ;
 * - au DÉBUT de la déconnexion (avant l'envoi de `/logout`), le client passant en fermeture ;
 * - à tout `clearSession`, quelle qu'en soit la cause.
 * Toute opération authentifiée (requête, refresh, vérification, restauration bfcache) capture
 * la génération à son départ et la revérifie après CHAQUE attente et avant TOUT effet :
 * écriture ou effacement de jeton, référence d'identité, verrou, notification, rejeu,
 * `clearSession`, libération de la barrière. Périmée → `SESSION_SUPERSEDED`, sans effet.
 * Les écritures du `TokenStorage` passent par une file unique qui revérifie la génération juste
 * avant chaque écriture, et aucun jeton n'est lu tant que celui de la génération courante n'est
 * pas publié de façon cohérente (barrière de publication). Une connexion ou une inscription
 * demandée pendant une déconnexion n'est envoyée qu'après elle ; `/logout` est borné et son échec
 * a une issue explicite (`LOGOUT_UNCONFIRMED`). Une déconnexion dont la réponse arrive après une
 * connexion déjà envoyée n'efface ni ne notifie rien. Sans l'option, le comportement historique
 * est conservé tel quel.
 */
export class AuthClient {
  private readonly apiPrefix: string;
  private readonly refreshManager: RefreshManager;
  private readonly storage: TokenStorage;
  private readonly platform: AuthPlatform;
  private readonly onSessionCleared?: (reason?: SessionClearReason) => void;
  private readonly guard: AccountSwitchGuard | null;
  private readonly verificationTimeoutMs: number;
  private readonly refreshTimeoutMs: number;
  private readonly logoutTimeoutMs: number;
  private readonly onAccountChanged?: (transition: AccountTransition) => void;
  private readonly onSessionUnverified?: (cause?: SessionUnverifiedCause) => void;
  /** Déconnexion en cours (client protégé), réglée qu'elle réussisse ou échoue. */
  private pendingLogout: Promise<void> | null = null;
  private sessionGeneration = 0;
  private tokenWrites: Promise<void> = Promise.resolve();
  /** Génération dont le jeton est publié de façon cohérente ; `null` pendant une écriture ou après un échec. */
  private publishedGeneration: number | null = 0;

  constructor(config: AuthClientConfig) {
    const base = config.apiBaseUrl.replace(/\/$/, "");
    this.apiPrefix = `${base}/api/v1/auth`;
    this.storage = config.storage;
    this.platform = config.platform;
    this.onSessionCleared = config.onSessionCleared;
    this.refreshManager = new RefreshManager(config.maxRefreshAttempts);
    this.guard = config.accountSwitchProtection === true ? new AccountSwitchGuard() : null;
    this.verificationTimeoutMs = config.verificationTimeoutMs ?? SESSION_VERIFICATION_TIMEOUT_MS;
    this.refreshTimeoutMs = config.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
    this.logoutTimeoutMs = config.logoutTimeoutMs ?? LOGOUT_TIMEOUT_MS;
    this.onAccountChanged = config.onAccountChanged;
    this.onSessionUnverified = config.onSessionUnverified;
  }

  /**
   * Client protégé : attend la barrière (refresh, vérification, bfcache) ; échoue si verrouillé,
   * en fermeture ou si la session a été remplacée pendant l'attente.
   */
  async getAccessToken(): Promise<string | null> {
    if (this.guard) {
      return this.readTokenFor(this.guard, this.sessionGeneration);
    }
    const token = this.storage.getAccessToken();
    return token instanceof Promise ? token : token;
  }

  async register(payload: RegisterRequest): Promise<RegisterResult> {
    await this.afterPendingLogout();
    const response = await this.request<RegisterResult>("/register", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
    // Compte en attente de confirmation : aucun jeton n'a été émis, il n'y a
    // donc rien à stocker. Appeler applyAuthResponse ici enregistrerait
    // `undefined` comme jeton d'accès et laisserait l'application se croire
    // connectée.
    if (isRegistrationPending(response)) {
      return response;
    }
    await this.applyAuthResponse(response);
    return response;
  }

  async login(payload: LoginRequest): Promise<AuthResponse> {
    await this.afterPendingLogout();
    const response = await this.request<AuthResponse>("/login", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
    await this.applyAuthResponse(response);
    return response;
  }

  async logout(): Promise<void> {
    const guard = this.guard;
    if (!guard) {
      try {
        await this.sendLogout(null);
      } finally {
        await this.clearSession();
      }
      return;
    }
    const done = this.protectedLogout(guard);
    const settled = done.then(
      () => undefined,
      () => undefined,
    );
    this.pendingLogout = settled;
    try {
      await done;
    } finally {
      if (this.pendingLogout === settled) {
        this.pendingLogout = null;
      }
    }
  }

  async me(): Promise<AuthUser> {
    return this.request<AuthUser>("/me", { method: "GET" });
  }

  async forgotPassword(payload: ForgotPasswordRequest): Promise<ForgotPasswordResponse> {
    return this.request<ForgotPasswordResponse>("/forgot-password", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  async resetPassword(payload: ResetPasswordRequest): Promise<ResetPasswordResponse> {
    return this.request<ResetPasswordResponse>("/reset-password", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  /**
   * État d'ouverture des inscriptions (AUTH-04A).
   *
   * Le backend est autoritaire : ce que cette route annonce est ce que
   * `/register` appliquera. Une erreur ou une réponse invalide doit rester
   * fail-closed côté appelant : elle ne constitue jamais une autorisation.
   */
  async registrationStatus(): Promise<RegistrationStatus> {
    return this.request<RegistrationStatus>("/registration-status", {
      method: "GET",
      skipAuth: true,
    });
  }

  /**
   * Ouvre le délai de grâce (AUTH-02A). AUCUNE donnée n'est supprimée : le
   * compte devient inaccessible et peut être réactivé par le lien reçu.
   */
  async requestAccountDeletion(
    payload: AccountDeletionRequest,
  ): Promise<AccountDeletionResponse> {
    return this.request<AccountDeletionResponse>("/account/deletion", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  /**
   * Consomme le lien d'annulation. NON authentifiée : l'accès est justement
   * coupé, c'est le jeton qui porte l'autorisation.
   */
  async cancelAccountDeletion(
    payload: CancelAccountDeletionRequest,
  ): Promise<CancelAccountDeletionResponse> {
    return this.request<CancelAccountDeletionResponse>("/account/deletion/cancel", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  /** Réémet le lien d'annulation. Réponse générique, quelle que soit l'issue. */
  async resendCancellationLink(
    payload: ResendCancellationRequest,
  ): Promise<ResendCancellationResponse> {
    return this.request<ResendCancellationResponse>("/account/deletion/resend", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  async accountDeletionStatus(): Promise<AccountDeletionStatus> {
    return this.request<AccountDeletionStatus>("/account/deletion", { method: "GET" });
  }

  async verifyEmail(payload: VerifyEmailRequest): Promise<VerifyEmailResponse> {
    return this.request<VerifyEmailResponse>("/verify-email", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  async resendVerification(
    payload: ResendVerificationRequest,
  ): Promise<ResendVerificationResponse> {
    return this.request<ResendVerificationResponse>("/resend-verification", {
      method: "POST",
      body: JSON.stringify(payload),
      skipAuth: true,
    });
  }

  /**
   * Client protégé : refresh **puis** vérification du compte, dans la même promesse partagée
   * (un seul `/auth/me` pour N requêtes en 401), liée à la génération de son départ. Le jeton
   * n'est publié que si le compte est celui de l'onglet et la génération toujours courante.
   */
  async refreshAccessToken(): Promise<string> {
    const guard = this.guard;
    if (!guard) {
      return this.refreshManager.refresh(() => this.legacyRefresh());
    }
    guard.throwIfLocked();
    const generation = this.sessionGeneration;
    return this.refreshManager.refresh((isRefreshCurrent) =>
      this.protectedRefresh(guard, generation, isRefreshCurrent),
    );
  }

  /** bfcache (D-B6) : appelé de façon SYNCHRONE au `pagehide` persisté. Sans effet si non protégé. */
  suspendForPageCache(): void {
    this.guard?.suspend();
  }

  /**
   * Au `pageshow` persisté : refresh + vérification (une vraie réponse serveur : le compteur
   * local de tentatives est remis à zéro), liés à la génération ET à la suspension capturées
   * au départ. Une restauration périmée (nouvelle suspension, nouvelle session) échoue avec
   * `SESSION_SUPERSEDED` sans rien libérer.
   * - « même compte » ou première vérification → `"verified"`, requêtes retenues libérées ;
   * - E2 : aucune session AVANT la suspension ET refus explicite du serveur → `"no-session"` ;
   *   les requêtes authentifiées retenues échouent sans partir (E1) ;
   * - tout le reste → exception ; requêtes retenues non envoyées.
   */
  async resumeAfterPageCache(): Promise<"verified" | "no-session"> {
    const guard = this.guard;
    if (!guard) {
      this.refreshManager.resetAttempts();
      await this.refreshAccessToken();
      return "verified";
    }
    const generation = this.sessionGeneration;
    const suspensionId = guard.suspensionId;
    const hadSession = guard.hadSessionAtSuspension;
    // Périmée si la session a changé, ou si une suspension PLUS RÉCENTE existe (nouveau
    // `pagehide`). Une suspension libérée dans la même génération (verrou, issue de cette
    // restauration) ne rend pas la restauration périmée.
    const stillCurrent = () => {
      const current = guard.suspensionId;
      return this.sessionGeneration === generation && (current === null || current === suspensionId);
    };
    this.refreshManager.resetAttempts();
    try {
      await this.refreshAccessToken();
    } catch (error) {
      if (!stillCurrent()) {
        throw sessionSupersededError();
      }
      if (!hadSession && isServerRefreshRefusal(error)) {
        guard.failSuspended(suspensionId);
        return "no-session";
      }
      throw error;
    }
    if (!stillCurrent()) {
      throw sessionSupersededError();
    }
    guard.resume(suspensionId);
    return "verified";
  }

  /**
   * E1 — appel EXPLICITEMENT public, réservé aux routes dont le contrat serveur confirme
   * l'absence d'authentification ET de personnalisation : aucun jeton (même fourni par
   * l'appelant), aucun cookie, aucune lecture ni écriture du cache HTTP (aucune réponse
   * personnalisée mise en cache ne peut être servie), aucun refresh ni rejeu après 401.
   * Jamais retenu par la barrière ni par le verrou.
   */
  async fetchPublic(input: string, init: RequestInit = {}): Promise<Response> {
    const headers = this.mergeHeaders(init.headers, this.buildHeaders({
      json: this.shouldUseJsonContentType(init.body),
      skipAuth: true,
    }));
    headers.delete("Authorization");
    const response = await this.rawFetch(input, {
      ...init,
      headers,
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) {
      throw await parseApiError(response);
    }
    return response;
  }

  /**
   * Lie un envoi fait HORS de `client.fetch` (PUT vidéo de secours) à la session courante et le
   * fait passer par le MÊME point d'envoi contrôlé que `client.fetch`. Client non protégé :
   * comportement historique (jeton lu, puis jeton rendu par le refresh pour le rejeu).
   */
  bindSession(): SessionBinding {
    const guard = this.guard;
    if (!guard) {
      return {
        send: async (start) => start(await this.getAccessToken()),
        replay: async (start) => start(await this.refreshAccessToken()),
      };
    }
    const generation = this.sessionGeneration;
    return {
      send: (start) => this.sendWhenAllowed(guard, generation, start),
      replay: async (start) => {
        // Session déjà remplacée : ni refresh sous la nouvelle session, ni envoi.
        this.assertCurrent(generation);
        await this.refreshAccessToken();
        return this.sendWhenAllowed(guard, generation, start);
      },
    };
  }

  /** Vrai si l'onglet a un compte de référence (connexion ou première vérification). */
  hasVerifiedSession(): boolean {
    return this.guard?.reference != null;
  }

  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    return this.authenticatedFetch(input, init);
  }

  /** `reason` (client protégé) : cause transmise à `onSessionCleared` ; défaut : effacement voulu. */
  async clearSession(reason: SessionClearReason = "explicit"): Promise<void> {
    const guard = this.guard;
    if (!guard) {
      return this.legacyClearSession();
    }
    const generation = this.nextGeneration();
    guard.reset();
    this.refreshManager.reset();
    await this.enqueueTokenWrite(generation, async () => {
      await this.storage.setAccessToken(null);
      if (this.storage.setRefreshToken) {
        await this.storage.setRefreshToken(null);
      }
      if (this.storage.clear) {
        await this.storage.clear();
      }
    });
    // Une connexion survenue pendant l'effacement ne doit pas être annoncée comme effacée.
    if (this.sessionGeneration === generation) {
      this.onSessionCleared?.(reason);
    }
  }

  // ─── Génération de session (client protégé) ──────────────────────────────────────────

  /** Nouvelle génération : toute opération authentifiée en cours devient périmée. */
  private nextGeneration(): number {
    this.sessionGeneration += 1;
    return this.sessionGeneration;
  }

  private assertCurrent(generation: number, isRefreshCurrent: () => boolean = () => true): void {
    if (this.sessionGeneration !== generation || !isRefreshCurrent()) {
      throw sessionSupersededError();
    }
  }

  /** Attend `promise`, puis revérifie la génération qu'elle réussisse OU échoue. */
  private async whileCurrent<T>(
    generation: number,
    promise: Promise<T>,
    isRefreshCurrent: () => boolean = () => true,
  ): Promise<T> {
    try {
      const value = await promise;
      this.assertCurrent(generation, isRefreshCurrent);
      return value;
    } catch (error) {
      this.assertCurrent(generation, isRefreshCurrent);
      throw error;
    }
  }

  /**
   * File unique des écritures du `TokenStorage` : la génération est revérifiée juste avant
   * l'écriture ; une écriture périmée est abandonnée et ne peut jamais atterrir après celle
   * d'une session plus récente, même si le stockage est asynchrone.
   */
  private enqueueTokenWrite(generation: number, write: () => Promise<void>): Promise<void> {
    const run = async () => {
      if (this.sessionGeneration !== generation) {
        return;
      }
      // Écriture commencée : le stockage n'est plus cohérent avec aucune génération. Un échec
      // laisse la publication incohérente (`null`) : la barrière ne se lève pas.
      this.publishedGeneration = null;
      await write();
      this.publishedGeneration = generation;
    };
    const next = this.tokenWrites.then(run);
    this.tokenWrites = next.catch(() => undefined);
    return next;
  }

  private async readTokenFor(guard: AccountSwitchGuard, generation: number): Promise<string | null> {
    await guard.waitUntilUsable(() => this.refreshManager.pending());
    this.assertCurrent(generation);
    await this.awaitPublication(generation);
    const token = await this.storage.getAccessToken();
    this.assertCurrent(generation);
    return token;
  }

  /**
   * POINT D'ENVOI UNIQUE du client protégé (`client.fetch` : premier envoi et rejeu ; PUT vidéo :
   * premier envoi et rejeu). Attend la barrière, RELIT le jeton, puis contrôle de façon
   * synchrone ; `start` est appelé dans la MÊME continuation que le contrôle réussi — aucune
   * attente entre les deux. Si une attente est nécessaire, on recommence depuis le début : le
   * jeton lu avant l'attente n'est jamais réutilisé.
   */
  private async sendWhenAllowed<T>(
    guard: AccountSwitchGuard,
    generation: number,
    start: (token: string | null) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      const token = await this.readTokenFor(guard, generation);
      if (this.sendableNow(guard, generation)) {
        return start(token);
      }
    }
  }

  /**
   * Contrôle SYNCHRONE au point d'envoi. Lève si l'envoi est interdit : session remplacée ou
   * déconnexion commencée (`SESSION_SUPERSEDED`), verrou (`ACCOUNT_CHANGED` /
   * `SESSION_UNVERIFIED`). Rend `false` s'il faut attendre : suspension bfcache, refresh en cours
   * ou publication du jeton incohérente.
   */
  private sendableNow(guard: AccountSwitchGuard, generation: number): boolean {
    this.assertCurrent(generation);
    guard.throwIfLocked();
    return (
      guard.suspensionId === null &&
      this.refreshManager.pending() === null &&
      this.publishedGeneration === generation
    );
  }

  /**
   * Barrière de publication : le jeton n'est lu qu'une fois celui de CETTE génération publié de
   * façon cohérente — connexion dont l'écriture est retardée, file occupée par une écriture plus
   * ancienne. Publication en échec → l'opération échoue sans partir : jamais avec l'ancien jeton.
   */
  private async awaitPublication(generation: number): Promise<void> {
    while (this.publishedGeneration !== generation) {
      const tail = this.tokenWrites;
      await tail;
      this.assertCurrent(generation);
      if (tail === this.tokenWrites && this.publishedGeneration !== generation) {
        throw sessionExpiredError();
      }
    }
  }

  /**
   * Déconnexion du client protégé. `/logout` est borné (`logoutTimeoutMs`) : jamais d'attente
   * silencieuse infinie. Échec, refus ou délai dépassé → session locale effacée, puis
   * `LOGOUT_UNCONFIRMED` (l'état serveur et cookie n'est pas affirmé). Session remplacée pendant
   * `/logout` (connexion déjà envoyée avant la déconnexion) → ni effacement ni notification.
   */
  private async protectedLogout(guard: AccountSwitchGuard): Promise<void> {
    // Déconnexion commencée : tout ce qui est en cours devient périmé, et plus aucune
    // opération authentifiée ne part pendant que `/logout` attend.
    const generation = this.nextGeneration();
    this.refreshManager.reset();
    guard.beginClosing();
    try {
      await this.whileCurrent(generation, this.sendLogout(this.logoutTimeoutMs));
    } catch (error) {
      if (this.sessionGeneration !== generation) {
        throw error;
      }
      await this.clearSession("explicit");
      throw logoutUnconfirmedError();
    }
    await this.clearSession("explicit");
  }

  /**
   * Option (a) : une connexion ou une inscription demandée pendant une déconnexion n'est envoyée
   * qu'après la FIN de celle-ci (réponse, échec ou délai) — la réponse de `/logout` ne peut plus
   * effacer le cookie posé par la connexion, dans CE client. Client non protégé : aucune attente.
   */
  private async afterPendingLogout(): Promise<void> {
    while (this.guard && this.pendingLogout) {
      await this.pendingLogout;
    }
  }

  private async protectedRefresh(
    guard: AccountSwitchGuard,
    generation: number,
    isRefreshCurrent: () => boolean,
  ): Promise<string> {
    const refreshBody = await this.buildRefreshBody();
    // AUTH-REFRESH-TIMEOUT-01 : une seule échéance (C1, D5) ; annulation LOCALE seulement (C8).
    const outcome = await this.whileCurrent(
      generation,
      requestRefresh({
        url: `${this.apiPrefix}/refresh`,
        init: {
          method: "POST",
          headers: this.buildHeaders({ json: true, skipAuth: true }),
          body: refreshBody ? JSON.stringify(refreshBody) : undefined,
          credentials: this.useCookies() ? "include" : "same-origin",
        },
        timeoutMs: this.refreshTimeoutMs,
        fetchImpl: (input, init) => this.rawFetch(input, init),
      }),
      isRefreshCurrent,
    );
    // Ici la génération est revérifiée (C6) : un refresh périmé n'a ni verrou ni notification.
    if (outcome.kind === "rejected") {
      throw outcome.error;
    }
    if (outcome.kind === "failed") {
      // D1 / D3 : indéterminé, jamais visiteur — verrou + écran sûr, aucun jeton publié.
      throw await this.lockUnverified(
        guard,
        generation,
        outcome.reason === "timeout" ? "refresh-timeout" : "refresh-invalid-response",
      );
    }
    await this.verifyRefreshedIdentity(guard, outcome.accessToken, generation, isRefreshCurrent);
    await this.enqueueTokenWrite(generation, async () => {
      await this.storage.setAccessToken(outcome.accessToken);
      if (outcome.refreshToken && this.storage.setRefreshToken) {
        await this.storage.setRefreshToken(outcome.refreshToken);
      }
    });
    this.assertCurrent(generation, isRefreshCurrent);
    return outcome.accessToken;
  }

  /**
   * Verrou `SESSION_UNVERIFIED` (notification unique avec sa cause), puis effacement du jeton
   * d'accès de CETTE génération. Rend l'erreur à lever. L'appelant a revérifié la génération.
   */
  private async lockUnverified(
    guard: AccountSwitchGuard,
    generation: number,
    reason: SessionUnverifiedReason,
  ): Promise<AuthError> {
    if (guard.lock(SESSION_UNVERIFIED)) {
      this.onSessionUnverified?.({ reason });
    }
    await this.enqueueTokenWrite(generation, async () => {
      await this.storage.setAccessToken(null);
    });
    return sessionGuardError(SESSION_UNVERIFIED);
  }

  /**
   * Vérifie le compte du jeton fraîchement obtenu. La génération est revérifiée AVANT tout
   * effet (référence, verrou, notification, effacement du jeton) : un ancien refresh ne peut ni
   * verrouiller ni notifier une session plus récente.
   */
  private async verifyRefreshedIdentity(
    guard: AccountSwitchGuard,
    accessToken: string,
    generation: number,
    isRefreshCurrent: () => boolean,
  ): Promise<void> {
    const outcome = await verifySessionIdentity({
      url: `${this.apiPrefix}/me`,
      accessToken,
      headers: this.buildHeaders({ skipAuth: true }),
      credentials: this.useCookies() ? "include" : "same-origin",
      timeoutMs: this.verificationTimeoutMs,
      fetchImpl: (input, init) => this.rawFetch(input, init),
    });
    this.assertCurrent(generation, isRefreshCurrent);
    if (outcome.kind === "failed") {
      throw await this.lockUnverified(guard, generation, "verification-failed");
    }
    const previousUserId = guard.reference;
    if (guard.decide(outcome.userId) === "changed" && previousUserId !== null) {
      if (guard.lock(ACCOUNT_CHANGED)) {
        this.onAccountChanged?.({ previousUserId, nextUserId: outcome.userId });
      }
      await this.enqueueTokenWrite(generation, async () => {
        await this.storage.setAccessToken(null);
      });
      throw sessionGuardError(ACCOUNT_CHANGED);
    }
  }

  private async protectedFetch(guard: AccountSwitchGuard, input: string, init: AuthInit): Promise<Response> {
    const generation = this.sessionGeneration;
    // Appelé par `sendWhenAllowed` dans la continuation du contrôle réussi : `fetch` part aussitôt.
    const send = (accessToken: string | null) =>
      this.whileCurrent(
        generation,
        this.rawFetch(input, {
          ...init,
          headers: this.mergeHeaders(init.headers, this.buildHeaders({
            json: this.shouldUseJsonContentType(init.body),
            accessToken,
          })),
          credentials: this.useCookies() ? "include" : "same-origin",
        }),
      );
    let response = await this.sendWhenAllowed(guard, generation, send);

    if (response.status !== 401) {
      if (!response.ok) {
        throw await parseApiError(response);
      }
      return response;
    }

    let refreshed = false;
    try {
      await this.refreshAccessToken();
      refreshed = true;
      // Unique rejeu HTTP : même point d'envoi contrôlé, jeton RELU après le refresh.
      response = await this.sendWhenAllowed(guard, generation, send);
    } catch (error) {
      // Changement de compte / vérification impossible : jamais de rejeu ni de `clearSession`
      // (le fournisseur recharge ou affiche l'état sûr ; K4).
      if (isSessionGuardError(error)) {
        throw error;
      }
      // Session remplacée pendant l'attente : surtout pas de `clearSession` de la nouvelle (C3).
      if (isSessionSupersededError(error) || this.sessionGeneration !== generation) {
        throw sessionSupersededError();
      }
      // Requête annulée par l'appelant, refresh réussi : la session est intacte.
      if (refreshed && init.signal?.aborted) {
        throw error;
      }
      // Seul un refus explicite du serveur confirme l'absence de session ; une erreur réseau (ou
      // toute autre cause) n'est qu'une perte LOCALE : le fournisseur ne doit pas conclure « visiteur ».
      await this.clearSession(isServerRefreshRefusal(error) ? "refused" : "unconfirmed");
      throw sessionExpiredError();
    }

    if (!response.ok) {
      if (response.status === 401) {
        // 401 au rejeu avec un jeton fraîchement vérifié : refus confirmé par le serveur.
        await this.clearSession("refused");
      }
      throw await parseApiError(response);
    }

    return response;
  }

  // ─── Comportement historique (option désactivée : mobile, clients non protégés) ─────────

  private async legacyRefresh(): Promise<string> {
    const refreshBody = await this.buildRefreshBody();
    const response = await this.rawFetch(`${this.apiPrefix}/refresh`, {
      method: "POST",
      headers: this.buildHeaders({ json: true, skipAuth: true }),
      body: refreshBody ? JSON.stringify(refreshBody) : undefined,
      credentials: this.useCookies() ? "include" : "same-origin",
    });

    if (!response.ok) {
      throw await parseApiError(response);
    }

    const data = (await response.json()) as RefreshResponse;
    await this.storage.setAccessToken(data.access_token);
    if (data.refresh_token && this.storage.setRefreshToken) {
      await this.storage.setRefreshToken(data.refresh_token);
    }
    return data.access_token;
  }

  private async legacyClearSession(): Promise<void> {
    this.refreshManager.reset();
    await this.storage.setAccessToken(null);
    if (this.storage.setRefreshToken) {
      await this.storage.setRefreshToken(null);
    }
    if (this.storage.clear) {
      await this.storage.clear();
    }
    this.onSessionCleared?.();
  }

  private async legacyAuthenticatedFetch(input: string, init: AuthInit): Promise<Response> {
    const accessToken = init.skipAuth ? null : await this.getAccessToken();
    let response = await this.rawFetch(input, {
      ...init,
      headers: this.mergeHeaders(init.headers, this.buildHeaders({
        json: this.shouldUseJsonContentType(init.body),
        skipAuth: init.skipAuth,
        accessToken,
      })),
      credentials: this.useCookies() ? "include" : "same-origin",
    });

    if (response.status !== 401 || init.skipAuth) {
      if (!response.ok) {
        throw await parseApiError(response);
      }
      return response;
    }

    let refreshed = false;
    try {
      const newToken = await this.refreshAccessToken();
      refreshed = true;
      response = await this.rawFetch(input, {
        ...init,
        headers: this.mergeHeaders(init.headers, this.buildHeaders({
          json: this.shouldUseJsonContentType(init.body),
          accessToken: newToken,
        })),
        credentials: this.useCookies() ? "include" : "same-origin",
      });
    } catch (error) {
      // Requête annulée par l'appelant, refresh réussi : la session est intacte.
      if (refreshed && init.signal?.aborted) {
        throw error;
      }
      await this.clearSession();
      throw sessionExpiredError();
    }

    if (!response.ok) {
      if (response.status === 401) {
        await this.clearSession();
      }
      throw await parseApiError(response);
    }

    return response;
  }

  // ─── Commun ─────────────────────────────────────────────────────────────────────────────

  /** `timeoutMs` nul : chemin historique, sans échéance ni signal. */
  private async sendLogout(timeoutMs: number | null): Promise<void> {
    const refreshBody = await this.buildRefreshBody();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let signal: AbortSignal | null = null;
    if (timeoutMs !== null) {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), timeoutMs);
      signal = controller.signal;
    }
    try {
      await this.request<void>("/logout", {
        method: "POST",
        body: refreshBody ? JSON.stringify(refreshBody) : undefined,
        skipAuth: true,
        allowEmpty: true,
        ...(signal ? { signal } : {}),
      });
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async applyAuthResponse(response: AuthResponse): Promise<void> {
    const guard = this.guard;
    if (!guard) {
      await this.storage.setAccessToken(response.access_token);
      if (response.refresh_token && this.storage.setRefreshToken) {
        await this.storage.setRefreshToken(response.refresh_token);
      }
      this.refreshManager.reset();
      return;
    }
    // Connexion explicite : nouvelle génération AVANT toute écriture, nouvelle référence, sans
    // `ACCOUNT_CHANGED` (T14b) ; tout ce qui était en cours devient périmé.
    const generation = this.nextGeneration();
    this.refreshManager.reset();
    guard.adoptExplicitSession(response.user.id);
    await this.enqueueTokenWrite(generation, async () => {
      await this.storage.setAccessToken(response.access_token);
      if (response.refresh_token && this.storage.setRefreshToken) {
        await this.storage.setRefreshToken(response.refresh_token);
      }
    });
  }

  private async buildRefreshBody(): Promise<{ refresh_token: string } | null> {
    if (this.platform === "mobile" && this.storage.getRefreshToken) {
      const refresh = await this.storage.getRefreshToken();
      if (refresh) {
        return { refresh_token: refresh };
      }
    }
    return null;
  }

  private useCookies(): boolean {
    return this.platform === "web" || this.platform === "admin";
  }

  private shouldUseJsonContentType(body: BodyInit | null | undefined): boolean {
    return typeof body === "string";
  }

  private buildHeaders(options: {
    json?: boolean;
    skipAuth?: boolean;
    accessToken?: string | null;
  }): Headers {
    const headers = new Headers();
    headers.set("Accept", "application/json");
    if (options.json) {
      headers.set("Content-Type", "application/json");
    }
    if (this.platform === "mobile") {
      headers.set("X-Client-Platform", "mobile");
    }
    if (!options.skipAuth && options.accessToken) {
      headers.set("Authorization", `Bearer ${options.accessToken}`);
    }
    return headers;
  }

  private async request<T>(
    path: string,
    init: RequestInit & { skipAuth?: boolean; allowEmpty?: boolean },
  ): Promise<T> {
    const response = await this.authenticatedFetch(`${this.apiPrefix}${path}`, init);
    if (init.allowEmpty || response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }

  /** `skipAuth` et client non protégé : chemin historique. Client protégé : génération. */
  private async authenticatedFetch(input: string, init: AuthInit): Promise<Response> {
    if (this.guard && !init.skipAuth) {
      return this.protectedFetch(this.guard, input, init);
    }
    return this.legacyAuthenticatedFetch(input, init);
  }

  private mergeHeaders(
    initHeaders: HeadersInit | undefined,
    built: Headers,
  ): Headers {
    const merged = new Headers(initHeaders);
    built.forEach((value: string, key: string) => {
      merged.set(key, value);
    });
    return merged;
  }

  private async rawFetch(input: string, init: RequestInit): Promise<Response> {
    return fetch(input, init);
  }
}

export function createAuthClient(config: AuthClientConfig): AuthClient {
  return new AuthClient(config);
}
