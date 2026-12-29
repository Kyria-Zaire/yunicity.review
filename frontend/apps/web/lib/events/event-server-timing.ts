import type { LocalEvent, LocalEventTimeStatus } from "@yunicity/types";

/**
 * Fin d'un événement telle que le serveur l'a annoncée, et moment où l'appareil l'a appris
 * (EVENTS-PAST-SERVER-01). L'heure absolue de l'appareil n'est jamais comparée à celle du serveur :
 * seul le temps écoulé depuis la réponse compte.
 */
export type EventServerTiming = {
  status: LocalEventTimeStatus;
  endMs: number;
  serverMs: number;
  receivedMonotonicMs: number;
  receivedWallMs: number;
};

/** `null` si l'API est antérieure à ces champs, ou s'ils sont illisibles. */
export function readEventServerTiming(event: LocalEvent | null): EventServerTiming | null {
  if (!event?.time_status || !event.effective_ends_at || !event.server_time) return null;
  const endMs = Date.parse(event.effective_ends_at);
  const serverMs = Date.parse(event.server_time);
  if (!Number.isFinite(endMs) || !Number.isFinite(serverMs)) return null;
  return {
    status: event.time_status,
    endMs,
    serverMs,
    receivedMonotonicMs: performance.now(),
    receivedWallMs: Date.now(),
  };
}

/**
 * Heure du serveur, estimée. `performance.now()` ignore un changement d'heure de l'appareil mais
 * peut s'arrêter pendant sa mise en veille, que l'horloge civile, elle, mesure : on retient la plus
 * grande durée. Au pire, une relecture part trop tôt, et la réponse recale l'estimation.
 */
export function estimateServerNowMs(timing: EventServerTiming): number {
  const elapsed = Math.max(
    performance.now() - timing.receivedMonotonicMs,
    Date.now() - timing.receivedWallMs,
  );
  return timing.serverMs + elapsed;
}
