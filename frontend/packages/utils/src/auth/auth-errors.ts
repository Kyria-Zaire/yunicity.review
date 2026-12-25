import type { ApiErrorBody } from "@yunicity/types";

import { LOGIN_EMAIL_NOT_VERIFIED } from "../email-verification-portal-labels";

export class AuthError extends Error {
  readonly code: string;
  readonly status: number;
  /** `429` seulement : attente demandée par le serveur, si l'en-tête est lisible. */
  readonly retryAfterSeconds?: number;

  constructor(code: string, message: string, status: number = 401, retryAfterSeconds?: number) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * `Retry-After` d'un `429`, en secondes entières. `undefined` s'il est absent, inexploitable, ou
 * masqué par CORS (API sur une autre origine) : l'appelant ne doit alors inventer aucun délai.
 */
function retryAfterSecondsOf(response: Response): number | undefined {
  if (response.status !== 429) return undefined;
  const raw = response.headers.get("Retry-After")?.trim() ?? "";
  const seconds = /^\d+$/.test(raw) ? Number(raw) : 0;
  return seconds > 0 && Number.isSafeInteger(seconds) ? seconds : undefined;
}

function formatApiErrorDetail(detail: unknown, status: number): string {
  if (typeof detail === "string" && detail.trim()) {
    return detail;
  }
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => {
        if (item && typeof item === "object" && "msg" in item) {
          return String((item as { msg?: unknown }).msg ?? "");
        }
        return typeof item === "string" ? item : "";
      })
      .filter(Boolean);
    if (messages.length > 0) {
      return messages.join(" ");
    }
  }
  if (detail && typeof detail === "object" && "msg" in detail) {
    return String((detail as { msg?: unknown }).msg);
  }
  return `Erreur API (${status})`;
}

export async function parseApiError(response: Response): Promise<AuthError> {
  const retryAfterSeconds = retryAfterSecondsOf(response);
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (body && typeof body === "object" && "error" in body) {
    const nested = (body as { error?: { code?: string; message?: string } }).error;
    if (nested && typeof nested === "object") {
      const code = nested.code ?? "UNKNOWN_ERROR";
      const message =
        typeof nested.message === "string" && nested.message.trim()
          ? nested.message
          : `Erreur API (${response.status})`;
      return new AuthError(code, message, response.status, retryAfterSeconds);
    }
  }

  const flat = body as ApiErrorBody | null;
  const code = flat?.code ?? "UNKNOWN_ERROR";
  const detail = formatApiErrorDetail(flat?.detail, response.status);
  return new AuthError(code, detail, response.status, retryAfterSeconds);
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError;
}

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — le refresh a rendu un jeton d'un AUTRE compte que celui de
 * l'onglet : le jeton n'a pas été publié et aucune requête n'est rejouée.
 */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";
/**
 * Le compte de la session n'a pas pu être confirmé : état sûr, client verrouillé. Causes : refresh
 * sans réponse dans l'échéance, réponse de refresh invalide, ou vérification `/auth/me` en échec.
 */
export const SESSION_UNVERIFIED = "SESSION_UNVERIFIED";

/**
 * AUTH-REFRESH-TIMEOUT-01 (D8) — cause structurée transmise à `onSessionUnverified`. Elle ne
 * porte QUE la raison : jamais de jeton, de corps de réponse ni d'identifiant.
 */
export type SessionUnverifiedReason = "refresh-timeout" | "refresh-invalid-response" | "verification-failed";

export interface SessionUnverifiedCause {
  reason: SessionUnverifiedReason;
}

export type SessionGuardErrorCode = typeof ACCOUNT_CHANGED | typeof SESSION_UNVERIFIED;

export function sessionGuardError(code: SessionGuardErrorCode): AuthError {
  return code === ACCOUNT_CHANGED
    ? new AuthError(ACCOUNT_CHANGED, "Le compte connecté a changé.", 401)
    : new AuthError(SESSION_UNVERIFIED, "Session à vérifier. Rechargez la page.", 401);
}

/** Erreur de la barrière de session : elle ne doit jamais provoquer de `clearSession`. */
export function isSessionGuardError(error: unknown): error is AuthError {
  return isAuthError(error) && (error.code === ACCOUNT_CHANGED || error.code === SESSION_UNVERIFIED);
}

/**
 * Génération de session (C1–C5) : l'opération est née sous une session qui a depuis été
 * remplacée (connexion explicite, déconnexion, `clearSession`) ou sous une suspension bfcache
 * remplacée. Elle échoue SANS modifier la session courante et sans rien envoyer de plus.
 */
export const SESSION_SUPERSEDED = "SESSION_SUPERSEDED";

export function sessionSupersededError(): AuthError {
  return new AuthError(SESSION_SUPERSEDED, "Session remplacée.", 409);
}

export function isSessionSupersededError(error: unknown): error is AuthError {
  return isAuthError(error) && error.code === SESSION_SUPERSEDED;
}

/**
 * Déconnexion (client protégé) dont `/logout` a échoué, été refusé ou dépassé son délai : la
 * session LOCALE est effacée, mais l'état côté serveur (révocation, cookie) est INCONNU. Le
 * message ne l'affirme ni dans un sens ni dans l'autre.
 */
export const LOGOUT_UNCONFIRMED = "LOGOUT_UNCONFIRMED";

export function logoutUnconfirmedError(): AuthError {
  return new AuthError(
    LOGOUT_UNCONFIRMED,
    "Vous êtes déconnecté sur cet appareil, mais la fermeture de la session n'a pas pu être confirmée par le serveur.",
    503,
  );
}

export function isLogoutUnconfirmedError(error: unknown): error is AuthError {
  return isAuthError(error) && error.code === LOGOUT_UNCONFIRMED;
}

/** Session terminée ou refresh en échec : l'appel authentifié n'est pas (ou plus) envoyé. */
export function sessionExpiredError(): AuthError {
  return new AuthError("UNAUTHORIZED", "Session expirée. Veuillez vous reconnecter.", 401);
}

/**
 * E2 — refus EXPLICITE du serveur au refresh (401 de `/auth/refresh`) : confirme l'absence de
 * session. Ne le sont PAS : erreur réseau, réponse illisible, 5xx, limite locale
 * (`REFRESH_LIMIT`, aucun appel serveur), erreurs de la barrière.
 */
export function isServerRefreshRefusal(error: unknown): boolean {
  return (
    isAuthError(error) &&
    error.status === 401 &&
    error.code !== "REFRESH_LIMIT" &&
    !isSessionGuardError(error)
  );
}

/** Messages UI pour erreurs auth attendues (login/register). */
export function humanizeAuthFailure(err: unknown, fallback: string): string {
  if (!isAuthError(err)) {
    return fallback;
  }
  if (err.code === "INVALID_CREDENTIALS") {
    return "Email ou mot de passe incorrect. Vérifiez vos identifiants ou créez un compte.";
  }
  if (err.code === "RATE_LIMITED") {
    return "Trop de tentatives. Réessayez dans quelques minutes.";
  }
  if (err.code === "EMAIL_ALREADY_EXISTS") {
    return "Un compte existe déjà avec cet email. Connectez-vous ou utilisez un autre email.";
  }
  if (err.code === "EMAIL_NOT_VERIFIED") {
    return LOGIN_EMAIL_NOT_VERIFIED;
  }
  if (err.code === "PROFILE_MEDIA_INVALID_TYPE") {
    return "Format non supporté. Utilisez JPG, PNG ou WEBP.";
  }
  if (err.code === "PROFILE_MEDIA_TOO_LARGE") {
    return err.message;
  }
  if (err.code === "PROFILE_MEDIA_INVALID_CONTENT") {
    return err.message;
  }
  if (err.code === "PROFILE_MEDIA_EMPTY") {
    return "Fichier vide. Choisissez une autre image.";
  }
  if (err.code === "STORY_MEDIA_INVALID_TYPE") {
    return "Format non supporté. Utilisez JPG, PNG, WEBP ou MP4.";
  }
  if (err.code === "STORY_MEDIA_TOO_LARGE") {
    return err.message;
  }
  if (err.code === "STORY_MEDIA_INVALID_CONTENT") {
    return err.message;
  }
  if (err.code === "STORY_MEDIA_EMPTY") {
    return "Fichier vide. Choisissez une autre photo ou vidéo.";
  }
  if (err.code === "UNKNOWN_ERROR" && err.status === 422) {
    return err.message || fallback;
  }
  return err.message || fallback;
}
