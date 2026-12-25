import type { PassportMe } from "@yunicity/types";

import { isPassportOwnedBy } from "./passport-identity";

type PassportSessionState = "unknown" | "inactive" | "active";

/*
 * Cache de session de l'ancienne route `GET /passport/me` (PASSPORT-SESSION-ISOLATION-01).
 *
 * Une SESSION commence à chaque changement d'identifiant (`syncPassportSessionUser`, `null`
 * compris) ou à chaque réinitialisation : elle reçoit un numéro (`sessionEpoch`). Une requête
 * mémorise le numéro de la session qui l'a lancée ; à son arrivée, elle n'écrit le cache que si
 * cette session est toujours la courante. Ainsi :
 * - une réponse, un « non actif » ou une erreur d'une session close ne lit, n'écrit ni ne
 *   libère rien dans la session courante (A → B comme A → déconnexion → A) ;
 * - une requête en vol n'est partagée qu'au sein de sa propre session.
 * Le fournisseur d'authentification reste le SEUL à fixer l'identité de session.
 */

let sessionUserId: string | null = null;
let sessionEpoch = 0;
let sessionState: PassportSessionState = "unknown";
let cachedPassportMe: PassportMe | null = null;
let inFlightTryGet: { epoch: number; promise: Promise<PassportMe | null> } | null = null;

/** Ouvre une nouvelle session de cache : état oublié, requêtes en cours désormais sans effet. */
export function resetPassportSessionCache(): void {
  sessionEpoch += 1;
  sessionState = "unknown";
  cachedPassportMe = null;
  inFlightTryGet = null;
}

/** Invalide le cache si l'utilisateur connecté change. */
export function syncPassportSessionUser(userId: string | null): void {
  if (userId === sessionUserId) {
    return;
  }
  sessionUserId = userId;
  resetPassportSessionCache();
}

/** Numéro de la session courante, à mémoriser au départ d'une requête qui écrira le cache. */
export function getPassportSessionEpoch(): number {
  return sessionEpoch;
}

export function getPassportSessionCache():
  | { state: "inactive" }
  | { state: "active"; passport: PassportMe }
  | { state: "unknown" } {
  if (sessionState === "inactive") {
    return { state: "inactive" };
  }
  if (sessionState === "active" && cachedPassportMe) {
    return { state: "active", passport: cachedPassportMe };
  }
  return { state: "unknown" };
}

/**
 * `epoch` : session qui a lancé la requête (par défaut la courante). Sans effet si cette session
 * est close, ou si `epoch` vaut `null` (requête hors cache).
 */
export function markPassportSessionInactive(epoch: number | null = sessionEpoch): void {
  if (epoch !== sessionEpoch) {
    return;
  }
  sessionState = "inactive";
  cachedPassportMe = null;
}

/**
 * Voir `markPassportSessionInactive` pour `epoch`. Protection A : n'écrit que le Passport du
 * citoyen de la session (`passport.user_id`) — jamais celui d'un autre compte (refresh qui a changé
 * de jeton) ni sans citoyen synchronisé.
 */
export function markPassportSessionActive(
  passport: PassportMe,
  epoch: number | null = sessionEpoch,
): void {
  if (epoch !== sessionEpoch || !isPassportOwnedBy(passport, sessionUserId)) {
    return;
  }
  sessionState = "active";
  cachedPassportMe = passport;
}

/**
 * Déduplique les appels parallèles à tryGetPassportMe pendant le chargement initial.
 *
 * `expectedUserId` : citoyen pour lequel l'appelant demande le Passport. S'il diffère de
 * l'identité du cache (ex. : nouvel utilisateur confirmé dont la synchronisation, faite dans
 * l'effet du fournisseur, n'a pas encore eu lieu), le cache est CONTOURNÉ — ni lu, ni écrit,
 * ni requête partagée — et le résultat ne revient qu'à cet appelant (`fetcher` reçoit `null`).
 */
export function resolvePassportTryInFlight(
  fetcher: (epoch: number | null) => Promise<PassportMe | null>,
  expectedUserId?: string | null,
): Promise<PassportMe | null> {
  if (expectedUserId !== undefined && expectedUserId !== sessionUserId) {
    return fetcher(null);
  }
  const cached = getPassportSessionCache();
  if (cached.state === "inactive") {
    return Promise.resolve(null);
  }
  if (cached.state === "active") {
    return Promise.resolve(cached.passport);
  }
  if (inFlightTryGet && inFlightTryGet.epoch === sessionEpoch) {
    return inFlightTryGet.promise;
  }

  const epoch = sessionEpoch;
  const promise = fetcher(epoch).finally(() => {
    // Ne libère que SA requête : jamais celle d'une session ouverte depuis.
    if (inFlightTryGet?.promise === promise) {
      inFlightTryGet = null;
    }
  });
  inFlightTryGet = { epoch, promise };
  return promise;
}
