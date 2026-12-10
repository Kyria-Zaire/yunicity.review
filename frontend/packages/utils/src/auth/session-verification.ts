/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — vérification du compte titulaire d'un jeton fraîchement
 * obtenu (cadrage §8.2, D-B7).
 *
 * - Appel interne : ne passe ni par `authenticatedFetch` ni par `RefreshManager` → aucune
 *   récursion possible (un 401 ici est un échec, jamais un nouveau refresh).
 * - UNE échéance, démarrée à l'envoi, couvre en-têtes, lecture complète du corps, décodage et
 *   validation. La première conclusion est définitive : une réponse tardive est ignorée.
 * - Aucun jeton, identifiant ni adresse n'est journalisé.
 */

export const SESSION_VERIFICATION_TIMEOUT_MS = 10_000;

export type SessionVerificationOutcome =
  | { kind: "verified"; userId: string }
  | { kind: "failed"; reason: "status" | "invalid-body" | "network" | "timeout" };

export interface VerifySessionIdentityInput {
  url: string;
  accessToken: string;
  headers: Headers;
  credentials: RequestCredentials;
  timeoutMs: number;
  fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
}

function readUserId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const id: unknown = Reflect.get(body, "id");
  return typeof id === "string" && id.trim().length > 0 ? id : null;
}

export function verifySessionIdentity(input: VerifySessionIdentityInput): Promise<SessionVerificationOutcome> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;

    const settle = (outcome: SessionVerificationOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve(outcome);
    };

    const deadline = setTimeout(() => {
      settle({ kind: "failed", reason: "timeout" });
      // Interrompt aussi la lecture du corps si elle est encore en cours.
      controller.abort();
    }, input.timeoutMs);

    const headers = new Headers(input.headers);
    headers.set("Authorization", `Bearer ${input.accessToken}`);

    void (async () => {
      let response: Response;
      try {
        response = await input.fetchImpl(input.url, {
          method: "GET",
          headers,
          credentials: input.credentials,
          signal: controller.signal,
        });
      } catch {
        settle({ kind: "failed", reason: "network" });
        return;
      }
      if (response.status !== 200) {
        settle({ kind: "failed", reason: "status" });
        return;
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        settle({ kind: "failed", reason: "invalid-body" });
        return;
      }
      const userId = readUserId(body);
      settle(userId ? { kind: "verified", userId } : { kind: "failed", reason: "invalid-body" });
    })();
  });
}
