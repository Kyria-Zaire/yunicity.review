import type { EventInterestState } from "@yunicity/types";

import type { AuthClient, SessionBinding } from "./auth/auth-client";
import { isAuthError, parseApiError } from "./auth/auth-errors";

/** Commande explicite : l'état voulu, fondé sur une révision et une génération lues au serveur. */
export type EventInterestCommand = {
  eventId: string;
  interested: boolean;
  revision: number;
  generation: string;
};

/** Échec dont on sait qu'il n'a rien écrit : `status` vaut 0 quand rien n'est parti. */
export type EventInterestFailure = {
  status: number;
  code: string;
  /** Quota du compte épuisé (`429`) : attente demandée, si le serveur l'a annoncée lisiblement. */
  retryAfterSeconds?: number;
};

export type EventInterestCommandResult =
  | { kind: "applied"; state: EventInterestState }
  /** Révision ou génération dépassée : rien n'est écrit, `state` est l'état du serveur. */
  | { kind: "conflict"; state: EventInterestState }
  /** CET envoi n'a rien écrit ; il ne dit rien d'un envoi précédent. */
  | ({ kind: "not-written" } & EventInterestFailure)
  /** La commande a pu être appliquée, ou peut encore l'être. */
  | { kind: "unknown" }
  /** Session terminée ou compte changé : réponse à ignorer. */
  | { kind: "superseded" };

export type EventInterestReadResult =
  | { kind: "state"; state: EventInterestState }
  | ({ kind: "failed" } & EventInterestFailure)
  | { kind: "superseded" };

const REVISION_CONFLICT = "EVENT_INTEREST_REVISION_CONFLICT";
/** Refus `503` décidés avant toute écriture. Un autre `503` ne permet aucune conclusion. */
const REFUSED_BEFORE_WRITING = new Set([
  "EVENT_INTEREST_NOT_ENABLED",
  "EVENT_INTEREST_LIMITER_UNAVAILABLE",
]);

function parseState(body: unknown, eventId: string): EventInterestState | null {
  if (!body || typeof body !== "object") return null;
  const { event_id, interested, interest_count, revision, generation } = body as Record<string, unknown>;
  if (
    event_id !== eventId ||
    typeof interested !== "boolean" ||
    typeof interest_count !== "number" ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    typeof generation !== "string" ||
    generation === ""
  ) {
    return null;
  }
  return { event_id, interested, interest_count, revision, generation };
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function failureOf(error: unknown): EventInterestFailure {
  if (!isAuthError(error)) return { status: 0, code: "NETWORK_ERROR" };
  const { status, code, retryAfterSeconds } = error;
  return retryAfterSeconds === undefined ? { status, code } : { status, code, retryAfterSeconds };
}

/**
 * Lectures et commandes d'intérêt d'UNE session (PRD-EVENT-INTEREST-01, §5.2).
 *
 * Tout passe par le lien de session capturé à la construction : après une déconnexion ou un
 * changement de compte, plus rien ne part, même avec le même compte, et une réponse tardive est
 * rendue `superseded`. Une commande n'est JAMAIS renvoyée automatiquement, y compris après un
 * `401` : `client.fetch`, qui rejoue une fois, n'est utilisé que pour lire.
 */
export class EventInterestSession {
  private readonly binding: SessionBinding;
  /** Dernière commande refusée par un `401` : renouveler la session avant l'envoi suivant. */
  private renewFirst = false;

  constructor(
    private readonly client: AuthClient,
    private readonly interestUrl: (eventId: string) => string,
  ) {
    this.binding = client.bindSession();
  }

  async read(eventId: string): Promise<EventInterestReadResult> {
    let response: Response;
    try {
      response = await this.binding.send(() =>
        this.client.fetch(this.interestUrl(eventId), { method: "GET", cache: "no-store" }),
      );
    } catch (error) {
      return (await this.isCurrent()) ? { kind: "failed", ...failureOf(error) } : { kind: "superseded" };
    }
    const body = await readBody(response);
    if (!(await this.isCurrent())) return { kind: "superseded" };
    const state = parseState(body, eventId);
    return state ? { kind: "state", state } : { kind: "failed", status: response.status, code: "INVALID_RESPONSE" };
  }

  async send(command: EventInterestCommand): Promise<EventInterestCommandResult> {
    const query = new URLSearchParams({
      expected_revision: String(command.revision),
      expected_generation: command.generation,
    });
    let sent = false;
    let result: EventInterestCommandResult;
    try {
      if (this.renewFirst) {
        // Lecture ordinaire : elle renouvelle la session, ou la clôt si le serveur la refuse.
        await this.binding.send(() => this.client.me());
        this.renewFirst = false;
      }
      const response = await this.binding.send((token) => {
        sent = true;
        return fetch(`${this.interestUrl(command.eventId)}?${query}`, {
          method: command.interested ? "PUT" : "DELETE",
          headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          credentials: "include",
          cache: "no-store",
        });
      });
      result = await this.conclude(response, command.eventId);
    } catch (error) {
      if (sent) {
        result = { kind: "unknown" };
      } else {
        // Refus antérieur à l'envoi : son éventuel délai n'est pas celui du quota d'écriture.
        const { status, code } = failureOf(error);
        result = { kind: "not-written", status, code };
      }
    }
    if (!(await this.isCurrent())) return { kind: "superseded" };
    if (sent) this.renewFirst = result.kind === "not-written" && result.status === 401;
    return result;
  }

  private async conclude(response: Response, eventId: string): Promise<EventInterestCommandResult> {
    if (response.ok || response.status === 409) {
      const body = await readBody(response);
      const state = parseState(body, eventId);
      if (!state) return { kind: "unknown" };
      if (response.ok) return { kind: "applied", state };
      return (body as { code?: unknown }).code === REVISION_CONFLICT
        ? { kind: "conflict", state }
        : { kind: "unknown" };
    }
    const failure = failureOf(await parseApiError(response));
    const { status, code } = failure;
    // 405 : instance sans ces routes. 408 : délai d'un intermédiaire. Aucune conclusion.
    const refused = status < 500 ? status !== 405 && status !== 408 : REFUSED_BEFORE_WRITING.has(code);
    return refused ? { kind: "not-written", ...failure } : { kind: "unknown" };
  }

  /** La session capturée est-elle toujours celle du client ? Même contrôle que pour un envoi. */
  private async isCurrent(): Promise<boolean> {
    try {
      await this.binding.send(async () => undefined);
      return true;
    } catch {
      return false;
    }
  }
}
