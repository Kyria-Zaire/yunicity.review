export {
  AuthClient,
  createAuthClient,
  isRegistrationPending,
  type AuthClientConfig,
  type AuthPlatform,
  type SessionClearReason,
} from "./auth-client";
export {
  ACCOUNT_CHANGED,
  AuthError,
  SESSION_UNVERIFIED,
  humanizeAuthFailure,
  isAuthError,
  isLogoutUnconfirmedError,
  isServerRefreshRefusal,
  isSessionGuardError,
  isSessionSupersededError,
  LOGOUT_UNCONFIRMED,
  parseApiError,
  SESSION_SUPERSEDED,
  type SessionUnverifiedCause,
  type SessionUnverifiedReason,
} from "./auth-errors";
export type { AccountTransition } from "./account-switch-guard";
export {
  ACCOUNT_CHANGED_NOTICE,
  SESSION_GUARD_OVERLAY_ATTRIBUTE,
  SESSION_MASK_ATTRIBUTE,
  SESSION_SENSITIVE_ATTRIBUTE,
  attachPageCacheGuard,
  consumeAccountChangedNotice,
  decideAccountSwitchReload,
  maskSession,
  unmaskSession,
} from "./session-guard-browser";
export { emptyAuthSession, type AuthSessionState } from "./auth-session";
export { DEFAULT_MAX_REFRESH_ATTEMPTS, RefreshManager } from "./refresh-manager";
export { REFRESH_TIMEOUT_MS } from "./refresh-request";
