import type {
  EventInterestToggleResponse,
  LocalEvent,
  LocalEventListResponse,
} from "@yunicity/types";

import type { AuthClient } from "./auth/auth-client";
import { ApiClientBase } from "./api-client";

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

  getEvent(eventId: string): Promise<LocalEvent> {
    return this.getJson<LocalEvent>(eventDetailSegment(eventId));
  }

  /**
   * AUTH-REFRESH-ACCOUNT-SWITCH-01 — `GET /events/{id}` (authentification OPTIONNELLE) en voie
   * publique explicite, pour un visiteur CONFIRMÉ par le fournisseur seulement.
   */
  getEventPublic(eventId: string): Promise<LocalEvent> {
    return this.getPublicJson<LocalEvent>(eventDetailSegment(eventId));
  }

  listSavedEvents(): Promise<LocalEventListResponse> {
    return this.getJson<LocalEventListResponse>("/events/me/saved");
  }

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
