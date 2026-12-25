/**
 * AUTH-REFRESH-TIMEOUT-01 — requête `POST /auth/refresh` du client PROTÉGÉ, bornée par UNE
 * échéance (cadrage C1, décisions D3 et D5).
 *
 * - L'échéance démarre à l'envoi et couvre les en-têtes, la lecture complète du corps (y compris
 *   celui d'une réponse d'erreur), le décodage et la validation. La première conclusion est
 *   définitive : une réponse tardive est ignorée.
 * - À l'échéance, la requête est ANNULÉE LOCALEMENT (`AbortController`). Cela n'annule rien côté
 *   serveur : la rotation a pu avoir lieu et un `Set-Cookie` déjà reçu a pu être appliqué par le
 *   navigateur. Ce module ne prétend ni l'empêcher ni le savoir.
 * - Une réponse 2xx invalide (`access_token` absent, vide, blanc ou d'un autre type ;
 *   `refresh_token` présent mais pas une chaîne non blanche) est un échec : aucun jeton n'en sort.
 *   `refresh_token` absent ou `null` est accepté (le serveur l'omet pour le web).
 * - Les autres issues gardent leur classement historique : réponse d'erreur (401, 5xx…) ou échec
 *   réseau sont rendus tels quels à l'appelant.
 * - Aucun jeton, corps de réponse ni identifiant n'est journalisé ou rendu hors du résultat.
 *
 * Le chemin historique (option désactivée : mobile) n'utilise PAS ce module.
 */
import { parseApiError } from "./auth-errors";

export const REFRESH_TIMEOUT_MS = 10_000;

export type RefreshRequestOutcome =
  | { kind: "issued"; accessToken: string; refreshToken: string | null }
  /** Réponse d'erreur du serveur (erreur analysée) ou échec réseau : classement inchangé. */
  | { kind: "rejected"; error: unknown }
  | { kind: "failed"; reason: "timeout" | "invalid-response" };

export interface RefreshRequestInput {
  url: string;
  /** Requête sans `signal` : le module fournit le sien. */
  init: Omit<RequestInit, "signal">;
  timeoutMs: number;
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
}

function isUsableToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Jetons émis, ou `null` si la réponse ne respecte pas le contrat. */
export function readIssuedTokens(body: unknown): { accessToken: string; refreshToken: string | null } | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const accessToken: unknown = Reflect.get(body, "access_token");
  if (!isUsableToken(accessToken)) {
    return null;
  }
  const refreshToken: unknown = Reflect.get(body, "refresh_token");
  if (refreshToken === undefined || refreshToken === null) {
    return { accessToken, refreshToken: null };
  }
  return isUsableToken(refreshToken) ? { accessToken, refreshToken } : null;
}

export function requestRefresh(input: RefreshRequestInput): Promise<RefreshRequestOutcome> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;

    const settle = (outcome: RefreshRequestOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve(outcome);
    };

    const deadline = setTimeout(() => {
      settle({ kind: "failed", reason: "timeout" });
      // Annulation LOCALE : interrompt aussi la lecture du corps si elle est encore en cours.
      controller.abort();
    }, input.timeoutMs);

    void (async () => {
      let response: Response;
      try {
        response = await input.fetchImpl(input.url, { ...input.init, signal: controller.signal });
      } catch (error) {
        settle({ kind: "rejected", error });
        return;
      }
      if (!response.ok) {
        try {
          settle({ kind: "rejected", error: await parseApiError(response) });
        } catch (error) {
          settle({ kind: "rejected", error });
        }
        return;
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        // Corps illisible ou lecture interrompue : réponse invalide (après l'échéance, ignoré).
        settle({ kind: "failed", reason: "invalid-response" });
        return;
      }
      const tokens = readIssuedTokens(body);
      settle(tokens ? { kind: "issued", ...tokens } : { kind: "failed", reason: "invalid-response" });
    })();
  });
}
