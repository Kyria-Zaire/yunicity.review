/** Local events / city moments (TICKET-505). */

import type { FeedNeighborhoodSummary } from "./neighborhood";
import type { PartnerStatus } from "./partner";

export interface LocalEventOrganization {
  id: string;
  slug: string;
  name: string;
  city: string;
  logo_url: string | null;
  is_verified?: boolean;
  is_partner?: boolean;
  partner_status?: PartnerStatus | null;
  created_at?: string | null;
}

/** Statut décidé par le serveur au moment de sa réponse (EVENTS-PAST-SERVER-01). */
export type LocalEventTimeStatus = "upcoming" | "ongoing" | "ended";

export interface LocalEvent {
  id: string;
  organization_id: string | null;
  title: string;
  description: string | null;
  event_type: string | null;
  city: string;
  district: string | null;
  starts_at: string;
  ends_at: string | null;
  /**
   * Décidé par le serveur à `server_time`, et prioritaire sur l'heure de l'appareil. Ces trois champs
   * vont ensemble, dates en UTC ; ils sont absents d'une API antérieure à EVENTS-PAST-SERVER-01.
   */
  time_status?: LocalEventTimeStatus;
  /** Fin retenue par le serveur, toujours renseignée, même quand `ends_at` est vide. */
  effective_ends_at?: string;
  server_time?: string;
  timezone: string;
  location_name: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  cover_image_url: string | null;
  moderation_status: string;
  is_cancelled: boolean;
  interested_by_me: boolean;
  /** Présent sur les réponses API ; optionnel dans les mocks de tests. */
  interest_count?: number;
  organization: LocalEventOrganization | null;
  neighborhood_summary?: FeedNeighborhoodSummary | null;
  created_at: string;
}

export interface LocalEventListResponse {
  items: LocalEvent[];
  total: number;
  page: number;
  page_size: number;
}

export interface EventInterestToggleResponse {
  event_id: string;
  interested: boolean;
  interest_count: number;
}

/** État d'intérêt du compte connecté (PRD-EVENT-INTEREST-01). */
export interface EventInterestState extends EventInterestToggleResponse {
  /** Comparable seulement à génération égale. */
  revision: number;
  /** Opaque : se compare uniquement par égalité. */
  generation: string;
}

export interface FeedEventMeta {
  local_event_id: string;
  starts_at: string;
  ends_at: string | null;
  location_name: string;
  district: string | null;
  event_type: string | null;
  interested_by_me?: boolean;
}

export interface PartnerEventsParams {
  upcoming_only?: boolean;
  limit?: number;
  offset?: number;
}

/** Organization self-service (TICKET-505 / WEB-PARTNERS-08C). */
export interface LocalEventManagement extends LocalEvent {
  rejection_reason?: string | null;
}

export type LocalEventManagementListResponse = LocalEventListResponse;

export interface LocalEventCreatePayload {
  organization_id: string;
  title: string;
  description?: string | null;
  event_type?: string | null;
  city: string;
  district?: string | null;
  starts_at: string;
  ends_at?: string | null;
  timezone?: string;
  location_name: string;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  cover_image_url?: string | null;
}

export interface LocalEventUpdatePayload {
  title?: string;
  description?: string | null;
  event_type?: string | null;
  district?: string | null;
  starts_at?: string;
  ends_at?: string | null;
  location_name?: string;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  cover_image_url?: string | null;
}

export interface LocalEventManagementListParams {
  organization_id?: string;
  page?: number;
  page_size?: number;
}
