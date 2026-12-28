"use client";

import { EventDesktopDetailView } from "@/components/events/desktop";
import { EventDetailAppShell } from "@/components/events/event-detail-app-shell";
import { EventDetailCancelledState } from "@/components/events/event-detail-cancelled-state";
import type { EventEndedRemoval, EventEndedRemovalStatus } from "@/components/events/event-ended-actions";
import { EventInterestNotice, EventInterestWaits } from "@/components/events/event-interest-notice";
import { EventMediumDetailView } from "@/components/events/medium";
import { EventMobileDetailView } from "@/components/events/mobile";
import { useEventDetailContext } from "@/hooks/use-event-detail-context";
import { useEventDetailTiming } from "@/hooks/use-event-detail-timing";
import { useEventInterest, type EventInterest } from "@/hooks/use-event-interest";
import { useEventReads } from "@/hooks/use-event-reads";
import { useAuth } from "@/lib/auth/auth-provider";
import { eventInterestFailureReason } from "@/lib/events/event-interest-labels";
import { useEventInterestStore } from "@/lib/events/event-interest-provider";
import {
  EVENT_DETAIL_LOADING,
  EVENT_DETAIL_NOT_FOUND,
  EVENT_DETAIL_RETRY,
  resolveEventVenuePlace,
} from "@yunicity/utils";
import { useMemo, useState } from "react";

function endedRemovalStatus({ status, interested, wanted }: EventInterest, asked: boolean): EventEndedRemovalStatus {
  switch (status) {
    case "idle":
      return asked && !interested ? "removed" : "idle";
    case "pending":
      return "pending";
    case "not-saved":
      // Un ajout refusé n'est pas un échec de retrait.
      return wanted === true ? "idle" : "error";
    default:
      return "unconfirmed";
  }
}

export function EventDetailScreen({ eventId }: { eventId: string }) {
  const { user } = useAuth();
  const reads = useEventReads();
  const context = useEventDetailContext(eventId, reads);
  const store = useEventInterestStore();
  // Retrait demandé ici, rattaché à l'événement et à la session (aucune fuite d'une fiche ou d'un compte à l'autre).
  const [removalAsked, setRemovalAsked] = useState<{ eventId: string; store: unknown } | null>(null);

  const loaded = context.event;
  const interest = useEventInterest(
    store,
    {
      eventId: loaded?.id ?? null,
      interested: loaded?.interested_by_me ?? false,
      interestCount: loaded?.interest_count,
      origin: loaded,
    },
    (interested, interestCount) => {
      if (!loaded) return;
      void context.syncPlanningAfterInterest(interested, {
        ...loaded,
        interested_by_me: interested,
        interest_count: interestCount,
      });
    },
  );
  const endRefusal = interest.failure?.code === "EVENT_ENDED" ? interest.failure : null;
  const timing = useEventDetailTiming(loaded, endRefusal, reads);
  const { interested, interestCount } = interest;
  const event = useMemo(
    () => loaded && { ...loaded, interested_by_me: interested, interest_count: interestCount },
    [loaded, interested, interestCount],
  );

  const venuePlace = useMemo(
    () => (event ? resolveEventVenuePlace(event, context.culturalPlaces) : null),
    [context.culturalPlaces, event],
  );

  const participate = () => interest.choose(true);
  const toggleInterest = () => interest.choose(!interest.interested);
  // Une lecture plus récente a démenti la fin : ce motif de refus n'a plus cours.
  const endRefusalOutdated = endRefusal !== null && timing.status !== "ended";
  const interestNotice = (
    <EventInterestNotice interest={endRefusalOutdated ? { ...interest, failure: null } : interest} />
  );

  /**
   * EVENTS-PAST-01 — retrait d'un événement terminé. Le succès n'est annoncé que si le
   * serveur confirme `interested: false` ; toute autre issue est expliquée.
   */
  const endedRemoval: EventEndedRemoval = {
    status: endedRemovalStatus(interest, removalAsked?.eventId === eventId && removalAsked.store === store),
    onRemove: () => {
      setRemovalAsked({ eventId, store });
      interest.choose(false);
    },
    reason: eventInterestFailureReason(interest.failure),
    wait: <EventInterestWaits interest={interest} />,
    notice: <EventInterestNotice interest={interest} canAdd={false} />,
  };

  const desktopMain = (
    <div className="web-desktop-event-detail-only">
      {context.loading ? (
        <p className="px-1 py-12 text-neutral-500" role="status">
          {EVENT_DETAIL_LOADING}
        </p>
      ) : null}

      {context.isCancelled ? (
        <div className="px-1 py-8">
          <EventDetailCancelledState />
        </div>
      ) : null}

      {!context.isCancelled && (context.error || context.isNotFound || (!context.loading && !event)) ? (
        <div className="rounded-2xl border border-red-100 bg-red-50 px-4 py-6 text-center">
          <p className="text-red-800">{EVENT_DETAIL_NOT_FOUND}</p>
          <button
            type="button"
            onClick={() => context.reload()}
            className="mt-3 text-sm font-semibold text-yunicity-primary hover:underline"
          >
            {EVENT_DETAIL_RETRY}
          </button>
        </div>
      ) : null}

      {event && !context.isCancelled ? (
        <EventDesktopDetailView
          event={event}
          context={context}
          toggling={interest.busy}
          isAuthenticated={Boolean(user)}
          onToggleInterest={toggleInterest}
          onParticipate={participate}
          interestNotice={interestNotice}
          timing={timing}
          endedRemoval={endedRemoval}
        />
      ) : null}
    </div>
  );

  const mediumMain = (
    <div className="web-medium-event-detail-only">
      {context.loading ? (
        <p className="px-1 py-12 text-neutral-500" role="status">
          {EVENT_DETAIL_LOADING}
        </p>
      ) : null}

      {context.isCancelled ? (
        <div className="px-1 py-8">
          <EventDetailCancelledState />
        </div>
      ) : null}

      {!context.isCancelled && (context.error || context.isNotFound || (!context.loading && !event)) ? (
        <div className="rounded-2xl border border-red-100 bg-red-50 px-4 py-6 text-center">
          <p className="text-red-800">{EVENT_DETAIL_NOT_FOUND}</p>
          <button
            type="button"
            onClick={() => context.reload()}
            className="mt-3 text-sm font-semibold text-yunicity-primary hover:underline"
          >
            {EVENT_DETAIL_RETRY}
          </button>
        </div>
      ) : null}

      {event && !context.isCancelled ? (
        <EventMediumDetailView
          event={event}
          context={context}
          toggling={interest.busy}
          isAuthenticated={Boolean(user)}
          onToggleInterest={toggleInterest}
          onParticipate={participate}
          interestNotice={interestNotice}
          timing={timing}
          endedRemoval={endedRemoval}
        />
      ) : null}
    </div>
  );

  const mobileMain = (
    <>
      {context.loading ? (
        <p className="web-mobile-event-detail-only px-4 py-12 text-center text-sm text-neutral-500" role="status">
          {EVENT_DETAIL_LOADING}
        </p>
      ) : null}

      {context.isCancelled ? (
        <div className="web-mobile-event-detail-only px-4 py-8">
          <EventDetailCancelledState />
        </div>
      ) : null}

      {!context.isCancelled && (context.error || context.isNotFound || (!context.loading && !event)) ? (
        <div className="web-mobile-event-detail-only px-4 py-8">
          <div className="rounded-2xl border border-red-100 bg-red-50 px-4 py-6 text-center">
            <p className="text-red-800">{EVENT_DETAIL_NOT_FOUND}</p>
            <button
              type="button"
              onClick={() => context.reload()}
              className="mt-3 text-sm font-semibold text-yunicity-primary hover:underline"
            >
              {EVENT_DETAIL_RETRY}
            </button>
          </div>
        </div>
      ) : null}

      {event && !context.isCancelled ? (
        <EventMobileDetailView
          event={event}
          context={context}
          venuePlace={venuePlace}
          toggling={interest.busy}
          isAuthenticated={Boolean(user)}
          onToggleInterest={toggleInterest}
          onParticipate={participate}
          interestNotice={interestNotice}
          timing={timing}
          endedRemoval={endedRemoval}
        />
      ) : null}
    </>
  );

  return (
    <EventDetailAppShell>
      {mobileMain}
      {mediumMain}
      {desktopMain}
    </EventDetailAppShell>
  );
}
