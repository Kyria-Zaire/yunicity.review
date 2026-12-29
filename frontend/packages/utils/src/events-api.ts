import type {
  EventInterestToggleResponse,
  LocalEvent,
  LocalEventListResponse,
} from "@yunicity/types";

import type { AuthClient } from "./auth/auth-client";
import { ApiClientBase } from "./api-client";
import { EventInterestSession } from "./event-interest-session";

type EventsListParams = { city?: string; page?: number };

function eventsListSegment(params?: EventsListParams): string {
  const search = new URLSearchParams();
  if (params?.city) {
    search.set("city", params.city);
  }
  if (params?.page) {
    search.set("page", String(params.page));
  }
  const qs = search.toString();
  return `/events${qs ? `?${qs}` : ""}`;
}

function eventDetailSegment(eventId: string): string {
  return `/events/${encodeURIComponent(eventId)}`;
}

export class EventsApi extends ApiClientBase {
  listEvents(params?: EventsListParams): Promise<LocalEventListResponse> {
    return this.getJson<LocalEventListResponse>(eventsListSegment(params));
  }

  /**
   * AUTH-REFRESH-ACCOUNT-SWITCH-01 — `GET /events` (authentification OPTIONNELLE) en voie publique
   * explicite : à n'appeler QUE lorsque le fournisseur a confirmé l'absence de session (refus du
   * serveur). Aucun jeton ni cookie, aucun cache ; jamais un repli après un échec.
   */
  listEventsPublic(params?: EventsListParams): Promise<LocalEventListResponse> {
    return this.getPublicJson<LocalEventListResponse>(eventsListSegment(params));
  }

  getEvent(eventId: string, signal?: AbortSignal): Promise<LocalEvent> {
    return this.getJson<LocalEvent>(eventDetailSegment(eventId), { signal });
  }

  /**
   * AUTH-REFRESH-ACCOUNT-SWITCH-01 — `GET /events/{id}` (authentification OPTIONNELLE) en voie
   * publique explicite, pour un visiteur CONFIRMÉ par le fournisseur seulement.
   */
  getEventPublic(eventId: string, signal?: AbortSignal): Promise<LocalEvent> {
    return this.getPublicJson<LocalEvent>(eventDetailSegment(eventId), { signal });
  }

  listSavedEvents(): Promise<LocalEventListResponse> {
    return this.getJson<LocalEventListResponse>("/events/me/saved");
  }

  /** Lectures et commandes d'intérêt liées à la session courante (PRD-EVENT-INTEREST-01). */
  openInterestSession(): EventInterestSession {
    return new EventInterestSession(this.client, (eventId) =>
      this.apiPath(`${eventDetailSegment(eventId)}/interest`),
    );
  }

  /**
   * Bascule historique : inverse l'état du serveur, sans dire lequel est voulu.
   * @deprecated Application mobile de ce dépôt seulement. Le web utilise `openInterestSession`.
   */
  toggleInterest(eventId: string): Promise<EventInterestToggleResponse> {
    return this.postJson<EventInterestToggleResponse>(
      `/events/${encodeURIComponent(eventId)}/interest`,
      {},
    );
  }
}

export function createEventsApi(client: AuthClient, apiBaseUrl: string): EventsApi {
  return new EventsApi(client, apiBaseUrl);
}
