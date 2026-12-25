"use client";

import { MyAgendaDesktopView } from "@/components/events/agenda/my-agenda-desktop-view";
import { MyAgendaMediumView } from "@/components/events/agenda/my-agenda-medium-view";
import { MyAgendaMobileView } from "@/components/events/agenda/my-agenda-mobile-view";
import { SortirAppShell } from "@/components/events/sortir/sortir-app-shell";
import { useEventsAgendaContext } from "@/hooks/use-events-agenda-context";
import { useAuth } from "@/lib/auth/auth-provider";
import {
  MY_AGENDA_ERROR,
  MY_AGENDA_LOADING,
  MY_AGENDA_RETRY,
  buildMyAgendaGroups,
  countMyAgendaItems,
} from "@yunicity/utils";
import { useCallback, useMemo, useState } from "react";

const NONE_REMOVED: string[] = [];

export function MyAgendaScreen() {
  const { user } = useAuth();
  const agenda = useEventsAgendaContext(user?.city ?? "Reims");
  // Retraits confirmés par le serveur, valables pour la liste chargée : une nouvelle liste fait foi.
  const [removed, setRemoved] = useState<{ from: unknown; ids: string[] }>({ from: null, ids: [] });
  const removedIds = removed.from === agenda.savedEvents ? removed.ids : NONE_REMOVED;

  const savedEvents = useMemo(
    () => agenda.savedEvents.filter((event) => !removedIds.includes(event.id)),
    [agenda.savedEvents, removedIds],
  );
  const isGuest = !user;

  const groups = useMemo(
    () => buildMyAgendaGroups(savedEvents, agenda.city),
    [agenda.city, savedEvents],
  );
  const totalCount = useMemo(() => countMyAgendaItems(groups), [groups]);

  const handleRemoved = useCallback(
    (eventId: string) =>
      setRemoved((current) => ({
        from: agenda.savedEvents,
        ids: current.from === agenda.savedEvents ? [...current.ids, eventId] : [eventId],
      })),
    [agenda.savedEvents],
  );

  if (agenda.loading) {
    return (
      <SortirAppShell>
        <p className="web-mobile-sortir-only px-4 py-12 text-center text-sm text-neutral-500" role="status">
          {MY_AGENDA_LOADING}
        </p>
        <p className="sortir-tablet-desktop-only px-4 py-12 text-center text-sm text-neutral-500" role="status">
          {MY_AGENDA_LOADING}
        </p>
        <p className="sortir-desktop-shell-only px-4 py-12 text-center text-sm text-neutral-500" role="status">
          {MY_AGENDA_LOADING}
        </p>
      </SortirAppShell>
    );
  }

  if (agenda.error && !isGuest) {
    return (
      <SortirAppShell>
        <div className="mx-auto max-w-lg space-y-3 px-4 py-16 text-center">
          <p className="text-sm text-red-700">{MY_AGENDA_ERROR}</p>
          <button
            type="button"
            onClick={() => agenda.reload()}
            className="rounded-full bg-yunicity-primary px-4 py-2 text-sm font-medium text-white"
          >
            {MY_AGENDA_RETRY}
          </button>
        </div>
      </SortirAppShell>
    );
  }

  const shared = {
    city: agenda.city,
    groups,
    totalCount,
    isGuest,
    onRemoved: handleRemoved,
  };

  return (
    <SortirAppShell>
      <MyAgendaMobileView {...shared} />
      <MyAgendaMediumView {...shared} />
      <MyAgendaDesktopView {...shared} />
    </SortirAppShell>
  );
}
