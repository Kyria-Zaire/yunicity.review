// @vitest-environment jsdom

/** PRD-EVENT-INTEREST-01, BUILD 2 — fiche événement, trois formats montés ensemble. */
import type { LocalEvent } from "@yunicity/types";
import type { EventInterestCommand, EventInterestCommandResult, EventInterestReadResult } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EventDetailContextState } from "@/hooks/use-event-detail-context";

const EVENT_ID = "00000000-0000-4000-8000-000000000104";
const HOUR = 3_600_000;
const read = vi.fn<(eventId: string) => Promise<EventInterestReadResult>>();
const send = vi.fn<(command: EventInterestCommand) => Promise<EventInterestCommandResult>>();
const sync = vi.fn<EventDetailContextState["syncPlanningAfterInterest"]>(async () => undefined);
const api = { events: { openInterestSession: () => ({ read, send }) } };
const auth = { user: { id: "u1" }, yunicityApi: api, sessionMarker: Symbol("s1") };
let context: EventDetailContextState;

vi.mock("@/lib/auth/auth-provider", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-event-detail-context", () => ({ useEventDetailContext: () => context }));
vi.mock("@/components/events/event-detail-app-shell", () => ({
  EventDetailAppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EventInterestProvider } = await import("./event-interest-provider");
const { EventDetailScreen } = await import("@/components/events/event-detail-screen");

const state = (revision: number, interested: boolean, generation = "g1") => ({
  event_id: EVENT_ID,
  interested,
  interest_count: interested ? 4 : 3,
  revision,
  generation,
});
const readState = (revision: number, interested: boolean): EventInterestReadResult => ({ kind: "state", state: state(revision, interested) });
const applied = (revision: number, interested: boolean): EventInterestCommandResult => ({ kind: "applied", state: state(revision, interested) });

function show({ interested, ended = false }: { interested: boolean; ended?: boolean }) {
  const start = Date.now() + (ended ? -72 * HOUR : 72 * HOUR);
  const event = {
    id: EVENT_ID,
    organization_id: null,
    title: "Concert fictif",
    description: "Événement fictif.",
    event_type: "concert",
    city: "Reims",
    district: null,
    starts_at: new Date(start).toISOString(),
    ends_at: new Date(start + 2 * HOUR).toISOString(),
    timezone: "Europe/Paris",
    location_name: "Lieu fictif",
    address: null,
    latitude: null,
    longitude: null,
    cover_image_url: null,
    moderation_status: "approved",
    is_cancelled: false,
    interested_by_me: interested,
    interest_count: 3,
    organization: null,
    neighborhood_summary: null,
    created_at: "2026-01-01T00:00:00Z",
  } satisfies LocalEvent;
  context = {
    loading: false,
    error: false,
    isCancelled: false,
    isNotFound: false,
    event,
    city: "Reims",
    relatedEvents: [],
    nearbyPlaces: [],
    neighborhoods: [],
    neighborhoodContext: null,
    tribes: [],
    passportOffers: [],
    savedEvents: [],
    culturalPlaces: [],
    syncPlanningAfterInterest: sync,
    reload: () => undefined,
  };
  rerender = render(page()).rerender;
}

const page = () => (
  <EventInterestProvider>
    <EventDetailScreen eventId={EVENT_ID} />
  </EventInterestProvider>
);
let rerender: (element: ReactElement) => void;
/** Un autre compte ouvre une session ; la fiche est relue pour lui. */
function switchAccount(id: string) {
  auth.user = { id };
  auth.sessionMarker = Symbol(id);
  context = { ...context, event: context.event && { ...context.event, interested_by_me: false } };
  rerender(page());
}

/** Lecture directe : `getByRole` recalcule tous les noms accessibles des trois formats à chaque appel. */
const buttons = (name: string) =>
  [...document.querySelectorAll("button")].filter(
    (button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim() === name,
  );
const click = async (name: string) => {
  const button = buttons(name)[0]!;
  button.focus();
  await act(async () => {
    fireEvent.click(button);
  });
};
const command = (interested: boolean, revision: number) => ({ eventId: EVENT_ID, interested, revision, generation: "g1" });

beforeEach(() => {
  auth.user = { id: "u1" };
  read.mockReset();
  send.mockReset();
  sync.mockClear();
});
afterEach(cleanup);

describe("événement à venir", () => {
  it("« Ça m'intéresse » : ajout confirmé aux trois formats, agenda synchronisé une fois", async () => {
    show({ interested: false });
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce(applied(6, true));
    await click("Ça m'intéresse");
    expect(send.mock.calls).toEqual([[command(true, 5)]]);
    expect(buttons("Intéressé·e")).toHaveLength(3);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.calls[0]?.[0]).toBe(true);
    expect(sync.mock.calls[0]?.[1]).toMatchObject({ id: EVENT_ID, interested_by_me: true, interest_count: 4 });
  });

  it("« Participer » demande toujours l'ajout, même si l'événement est déjà enregistré", async () => {
    show({ interested: true });
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce(applied(6, true));
    await click("Participer");
    expect(send.mock.calls).toEqual([[command(true, 5)]]);
    expect(buttons("Intéressé·e")).toHaveLength(3);
  });

  it("second geste après confirmation : dernière révision reçue, sans nouvelle lecture", async () => {
    show({ interested: false });
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce(applied(6, true)).mockResolvedValueOnce(applied(7, false));
    await click("Ça m'intéresse");
    await click("Intéressé·e");
    expect(send.mock.calls[1]).toEqual([command(false, 6)]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(buttons("Ça m'intéresse")).toHaveLength(3);
  });

  it("résultat inconnu : état affiché inchangé, un avis par format, agenda non synchronisé", async () => {
    show({ interested: false });
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "unknown" });
    await click("Ça m'intéresse");
    expect(buttons("Ça m'intéresse")).toHaveLength(3);
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(buttons("J’ai changé d’avis")).toHaveLength(3);
    expect(sync).not.toHaveBeenCalled();
  });

  it("autre génération : choix à vérifier, une seule lecture automatique, aucune commande renvoyée", async () => {
    show({ interested: false });
    read.mockResolvedValueOnce(readState(5, false)).mockResolvedValueOnce({ kind: "state", state: state(0, false, "g2") });
    send.mockResolvedValueOnce({ kind: "conflict", state: state(0, false, "g2") });
    await click("Ça m'intéresse");
    expect([read.mock.calls.length, send.mock.calls.length]).toEqual([2, 1]);
    expect(buttons("Ça m'intéresse")).toHaveLength(3);
  });
});

describe("événement terminé", () => {
  const removed = () => screen.queryAllByText("Retiré de votre agenda.");

  it("retrait demandé même si l'état lu dit déjà « non intéressé »", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(7, false));
    send.mockResolvedValueOnce(applied(8, false));
    await click("Retirer de mon agenda");
    expect(send.mock.calls).toEqual([[command(false, 7)]]);
    expect(removed()).toHaveLength(3);
  });

  it("résultat inconnu : recours proposés, sauf l'ajout, interdit sur un événement terminé", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce({ kind: "unknown" });
    await click("Retirer de mon agenda");
    expect(removed()).toHaveLength(0);
    expect(buttons("Vérifier l’état")).toHaveLength(3);
    expect(buttons("Réessayer")).toHaveLength(3);
    expect(buttons("J’ai changé d’avis")).toHaveLength(0);
  });

  it.each([
    ["Réessayer", () => send.mockResolvedValueOnce(applied(6, false))],
    ["Vérifier l’état", () => read.mockResolvedValueOnce(readState(6, false))],
  ])("confirmation obtenue par « %s » : retrait annoncé, focus sur le message", async (action, answer) => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce({ kind: "unknown" });
    await click("Retirer de mon agenda");
    answer();
    await click(action);
    expect(removed()).toHaveLength(3);
    expect(document.activeElement?.textContent).toContain("Retiré de votre agenda.");
  });

  it("« Vérifier » lit « retiré » à la même révision : ce n'est pas encore une confirmation", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(7, false)).mockResolvedValueOnce(readState(7, false));
    send.mockResolvedValueOnce({ kind: "unknown" });
    await click("Retirer de mon agenda");
    await click("Vérifier l’état");
    expect(removed()).toHaveLength(0);
    expect(screen.getAllByRole("alert")[0]?.textContent).toContain("peut encore arriver");
    expect(buttons("Réessayer")).toHaveLength(3);
  });

  it("autre compte sur la même fiche : le « Retiré » du premier n'est pas repris", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce(applied(6, false));
    await click("Retirer de mon agenda");
    expect(removed()).toHaveLength(3);
    switchAccount("u2");
    expect(removed()).toHaveLength(0);
  });

  it("refus expliqué : la raison est affichée, le bouton reste", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce({ kind: "failed", status: 429, code: "RATE_LIMITED" });
    await click("Retirer de mon agenda");
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(screen.getAllByRole("alert")[0]?.textContent).toContain("Trop de demandes");
    expect(buttons("Retirer de mon agenda")).toHaveLength(3);
  });

  it("limite de débit : délai affiché, retrait anticipé sans requête", async () => {
    show({ interested: true, ended: true });
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce({ kind: "not-written", status: 429, code: "RATE_LIMITED", retryAfterSeconds: 600 });
    await click("Retirer de mon agenda");
    await click("Retirer de mon agenda");
    expect(screen.getAllByRole("alert")[0]?.textContent).toMatch(/^Trop de demandes en peu de temps\. Nouvel essai possible dans (10 min|9 min 59 s)\.$/);
    expect([read.mock.calls.length, send.mock.calls.length]).toEqual([1, 1]);
    expect(removed()).toHaveLength(0);
  });
});
