"use client";

import { EventMobileDetailHero } from "@/components/events/mobile/event-mobile-detail-hero";
import { EventMobileDetailInfoCard } from "@/components/events/mobile/event-mobile-detail-info-card";
import { EventMobileDetailMeta } from "@/components/events/mobile/event-mobile-detail-meta";
import {
  EventMobileAboutSection,
  EventMobileAgendaSection,
  EventMobileKnowSection,
  EventMobileLieuSection,
  EventMobileProgramSection,
  EventMobileSimilarSection,
} from "@/components/events/mobile/event-mobile-detail-sections";
import { EventMobileDetailShareSave } from "@/components/events/mobile/event-mobile-detail-share-save";
import type { EventEndedRemoval } from "@/components/events/event-ended-actions";
import type { EventDetailContextState } from "@/hooks/use-event-detail-context";
import type { EventDetailTiming } from "@/hooks/use-event-detail-timing";
import type { CulturalPlaceListItem, LocalEvent } from "@yunicity/types";
import {
  buildEventDesktopBadges,
  buildEventDesktopGalleryUrls,
  buildEventDetailBreadcrumbs,
  buildEventKnowRows,
  buildEventProgramSteps,
  splitEventDesktopCopy,
} from "@yunicity/utils";
import { useMemo, type ReactNode } from "react";

type EventMobileDetailViewProps = {
  event: LocalEvent;
  context: EventDetailContextState;
  venuePlace: CulturalPlaceListItem | null;
  toggling: boolean;
  isAuthenticated: boolean;
  onToggleInterest: () => void;
  /** « Participer » : demande toujours l'ajout, jamais une inversion. */
  onParticipate: () => void;
  interestNotice: ReactNode;
  timing: EventDetailTiming;
  endedRemoval: EventEndedRemoval;
};

export function EventMobileDetailView({
  event,
  context,
  toggling,
  isAuthenticated,
  onToggleInterest,
  onParticipate,
  interestNotice,
  timing,
  endedRemoval,
}: EventMobileDetailViewProps) {
  const badges = useMemo(() => buildEventDesktopBadges(event), [event]);
  const breadcrumbs = useMemo(() => buildEventDetailBreadcrumbs(event), [event]);
  const categoryLabel = breadcrumbs[1]?.label ?? "Sortir";
  const galleryUrls = useMemo(
    () => buildEventDesktopGalleryUrls(event, context.culturalPlaces),
    [context.culturalPlaces, event],
  );
  const programSteps = useMemo(() => buildEventProgramSteps(event), [event]);
  const knowRows = useMemo(() => buildEventKnowRows(event), [event]);
  const copy = useMemo(() => splitEventDesktopCopy(event.description), [event.description]);
  const related = context.relatedEvents.filter((item) => item.id !== event.id);

  return (
    <div
      className="web-mobile-event-detail-only min-w-0 bg-[#F4F5F7] px-4 pb-4 pt-[max(0.75rem,env(safe-area-inset-top))]"
      data-event-mobile-detail=""
    >
      <div className="space-y-4">
        <EventMobileDetailHero
          title={event.title}
          imageUrls={galleryUrls}
          categoryLabel={categoryLabel}
        />
        <EventMobileDetailMeta event={event} badges={badges} subtitle={copy.subtitle} />
        <EventMobileDetailInfoCard
          event={event}
          toggling={toggling}
          isAuthenticated={isAuthenticated}
          onToggleInterest={onToggleInterest}
          onParticipate={onParticipate}
          interestNotice={interestNotice}
          timing={timing}
          endedRemoval={endedRemoval}
        />
        <EventMobileDetailShareSave
          eventId={event.id}
          title={event.title}
          interestedByMe={event.interested_by_me}
          toggling={toggling}
          isAuthenticated={isAuthenticated}
          onToggleInterest={onToggleInterest}
          isEnded={timing.status === "ended"}
        />
        <EventMobileAboutSection preview={copy.preview} fullText={copy.rest} />
        <EventMobileProgramSection steps={programSteps} />
        <EventMobileLieuSection event={event} />
        <EventMobileKnowSection rows={knowRows} />
        <EventMobileAgendaSection />
        <EventMobileSimilarSection events={related} />
      </div>
    </div>
  );
}
