// @vitest-environment jsdom

/** EVENTS-PAST-SERVER-01 — le serveur fait autorité sur la fin, quelle que soit l'heure de l'appareil. */
import type { LocalEvent } from "@yunicity/types";
import type { EventInterestCommand, EventInterestCommandResult, EventInterestReadResult } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EventDetailContextState } from "@/hooks/use-event-detail-context";

const EVENT_ID = "00000000-0000-4000-8000-000000000105";
const NOW = Date.parse("2026-11-12T19:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const read = vi.fn<(eventId: string) => Promise<EventInterestReadResult>>();
const send = vi.fn<(command: EventInterestCommand) => Promise<EventInterestCommandResult>>();
const getEventPublic = vi.fn<(eventId: string) => Promise<LocalEvent>>();
const api = { events: { openInterestSession: () => ({ read, send }), getEventPublic } };
const auth = { user: { id: "u1" }, yunicityApi: api, sessionMarker: Symbol("s1") };
let context: EventDetailContextState;

vi.mock("@/lib/auth/auth-provider", () => ({ useAuth: () => auth }));
vi.mock("@/hooks/use-yunicity-api", () => ({ useYunicityApi: () => api }));
vi.mock("@/hooks/use-event-detail-context", () => ({ useEventDetailContext: () => context }));
vi.mock("@/components/events/event-detail-app-shell", () => ({
  EventDetailAppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EventInterestProvider } = await import("./event-interest-provider");
const { EventDetailScreen } = await import("@/components/events/event-detail-screen");

/** Écart de l'appareil avec le serveur : son heure est `serveur + skew`. */
let skew = 0;
const serverNow = () => Date.now() - skew;
/** Ce que le serveur répondrait maintenant, à `left` ms de la fin. */
function serverTiming(left: number) {
  return {
    time_status: left > 0 ? ("ongoing" as const) : ("ended" as const),
    effective_ends_at: new Date(serverNow() + left).toISOString(),
    server_time: new Date(serverNow()).toISOString(),
  };
}
const ended = () => eventOf(serverTiming(0));

function eventOf(overrides: Partial<LocalEvent>): LocalEvent {
  return {
    id: EVENT_ID,
    organization_id: null,
    title: "Concert fictif",
    description: "Événement fictif.",
    event_type: "concert",
    city: "Reims",
    district: null,
    starts_at: new Date(NOW - HOUR).toISOString(),
    ends_at: new Date(NOW + 10 * MINUTE).toISOString(),
    ...serverTiming(10 * MINUTE),
    timezone: "Europe/Paris",
    location_name: "Lieu fictif",
    address: null,
    latitude: null,
    longitude: null,
    cover_image_url: null,
    moderation_status: "approved",
    is_cancelled: false,
    interested_by_me: false,
    interest_count: 3,
    organization: null,
    neighborhood_summary: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const page = () => (
  <EventInterestProvider>
    <EventDetailScreen eventId={context.event?.id ?? EVENT_ID} />
  </EventInterestProvider>
);
let rerender: (element: ReactElement) => void;

function show(overrides: Partial<LocalEvent> = {}) {
  context = {
    loading: false,
    error: false,
    isCancelled: false,
    isNotFound: false,
    event: eventOf(overrides),
    city: "Reims",
    relatedEvents: [],
    nearbyPlaces: [],
    neighborhoods: [],
    neighborhoodContext: null,
    tribes: [],
    passportOffers: [],
    savedEvents: [],
    culturalPlaces: [],
    syncPlanningAfterInterest: async () => undefined,
    reload: () => undefined,
  };
  rerender = render(page()).rerender;
}
/** La page reçoit une autre lecture : fiche rechargée, ou autre fiche. */
function receive(event: LocalEvent) {
  context = { ...context, event };
  rerender(page());
}

const state = (revision: number, interested: boolean) => ({
  event_id: EVENT_ID,
  interested,
  interest_count: interested ? 4 : 3,
  revision,
  generation: "g1",
});
const REFUSED: EventInterestCommandResult = { kind: "not-written", status: 422, code: "EVENT_ENDED" };

const buttons = (name: string) =>
  [...document.querySelectorAll("button")].filter(
    (button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim() === name,
  );
const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(buttons(name)[0]!);
  });
};
const wait = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
const endedNotices = () => screen.queryAllByText("Cet événement est terminé.").length;
const gets = () => getEventPublic.mock.calls.length;
/** Retour au premier plan : le navigateur émet plusieurs signaux à la fois. */
const comeBack = () =>
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
  });
/** Heure de l'appareil modifiée, fiche ouverte. */
const moveDeviceClock = (milliseconds: number) => {
  skew += milliseconds;
  vi.setSystemTime(Date.now() + milliseconds);
};

beforeEach(() => {
  read.mockReset();
  send.mockReset();
  getEventPublic.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  skew = 0;
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const SKEWS = [
  ["à l'heure", 0],
  ["en retard de 2 h", -2 * HOUR],
  ["en avance de 2 h", 2 * HOUR],
] as const;

describe.each(SKEWS)("appareil %s", (_label, offset) => {
  beforeEach(() => {
    skew = offset;
    vi.setSystemTime(NOW + offset);
  });

  it("« terminé » à la lecture : retrait seul, aucune relecture", async () => {
    show({ ...serverTiming(0), interested_by_me: true });
    expect(endedNotices()).toBe(3);
    expect(screen.getAllByText("Terminé").length).toBeGreaterThan(0);
    expect(buttons("Participer")).toHaveLength(0);
    expect(buttons("Retirer de mon agenda")).toHaveLength(3);
    await wait(HOUR);
    comeBack();
    await wait(HOUR);
    expect(gets()).toBe(0);
  });

  it("fin atteinte fiche ouverte : une seule relecture, à la fin du serveur, sans écriture", async () => {
    getEventPublic.mockImplementation(async () => ended());
    show();
    await wait(10 * MINUTE - 1);
    expect(screen.getAllByText("En cours").length).toBeGreaterThan(0);
    expect(buttons("Participer")).toHaveLength(3);
    expect(gets()).toBe(0);
    await wait(1);
    await wait(3_000);
    expect(getEventPublic.mock.calls.map(([id]) => id)).toEqual([EVENT_ID]);
    expect(endedNotices()).toBe(3);
    expect(buttons("Participer")).toHaveLength(0);
    await wait(HOUR);
    expect(gets()).toBe(1);
    expect([read.mock.calls.length, send.mock.calls.length]).toEqual([0, 0]);
  });

  it("à venir : le compte à rebours suit l'heure du serveur", () => {
    show({
      ...serverTiming(3 * HOUR),
      time_status: "upcoming",
      starts_at: new Date(NOW + 30 * MINUTE).toISOString(),
      ends_at: null,
    });
    expect(screen.getAllByText("Commence dans 30 min").length).toBeGreaterThan(0);
  });
});

describe("heure de l'appareil modifiée fiche ouverte", () => {
  it("avancée : une relecture, puis la fiche se recale et attend la vraie fin", async () => {
    show();
    getEventPublic.mockImplementationOnce(async () => eventOf(serverTiming(8 * MINUTE)));
    moveDeviceClock(2 * HOUR);
    comeBack();
    await wait(3_000);
    expect(gets()).toBe(1);
    expect(buttons("Participer")).toHaveLength(3);
    await wait(7 * MINUTE);
    comeBack();
    await wait(30_000);
    expect(gets()).toBe(1);
    getEventPublic.mockImplementationOnce(async () => ended());
    await wait(30_000);
    await wait(6_000);
    expect(gets()).toBe(2);
    expect(endedNotices()).toBe(3);
  });

  it("reculée : la relecture a lieu quand même à la fin", async () => {
    getEventPublic.mockImplementation(async () => ended());
    show();
    moveDeviceClock(-2 * HOUR);
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(gets()).toBe(1);
    expect(endedNotices()).toBe(3);
  });
});

describe("relecture sans résultat", () => {
  const FROZEN = {
    time_status: "ongoing" as const,
    effective_ends_at: new Date(NOW + 10 * MINUTE).toISOString(),
    server_time: new Date(NOW + 9 * MINUTE).toISOString(),
  };
  const failures: [string, () => Promise<LocalEvent>][] = [
    ["réseau en échec", () => Promise.reject(new Error("réseau"))],
    ["« pas encore terminé », fin sans cesse décalée mais passée", async () => eventOf({ ...serverTiming(0), time_status: "ongoing" })],
    ["« pas encore terminé », horloge du serveur arrêtée avant la fin", async () => eventOf(FROZEN)],
    ["aucune réponse", () => new Promise<LocalEvent>(() => undefined)],
  ];

  it.each(failures)("%s : quatre lectures au plus, puis une par retour au premier plan", async (_label, answer) => {
    getEventPublic.mockImplementation(answer);
    show();
    await wait(10 * MINUTE);
    for (let step = 0; step < 60; step += 1) await wait(MINUTE);
    expect(gets()).toBe(4);
    expect(endedNotices()).toBe(0);
    comeBack();
    for (let step = 0; step < 10; step += 1) await wait(MINUTE);
    expect(gets()).toBe(5);
    getEventPublic.mockImplementation(async () => ended());
    comeBack();
    await wait(3_000);
    expect(gets()).toBe(6);
    expect(endedNotices()).toBe(3);
    expect(send).not.toHaveBeenCalled();
  });

  it("échec passager : la reprise automatique suffit", async () => {
    getEventPublic.mockRejectedValueOnce(new Error("réseau")).mockImplementation(async () => ended());
    show();
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(endedNotices()).toBe(0);
    await wait(10_000);
    expect(gets()).toBe(2);
    expect(endedNotices()).toBe(3);
  });

  it("retour au premier plan avant la fin : aucune lecture", async () => {
    show();
    for (let step = 0; step < 5; step += 1) {
      comeBack();
      await wait(MINUTE);
    }
    expect(gets()).toBe(0);
  });
});

describe("réponses et fiches successives", () => {
  it("fin repoussée par l'organisateur : la fiche attend la nouvelle fin", async () => {
    show();
    getEventPublic.mockImplementationOnce(async () => eventOf(serverTiming(HOUR)));
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(buttons("Participer")).toHaveLength(3);
    await wait(HOUR - MINUTE);
    expect(gets()).toBe(1);
    getEventPublic.mockImplementationOnce(async () => ended());
    await wait(MINUTE);
    await wait(3_000);
    expect(gets()).toBe(2);
    expect(endedNotices()).toBe(3);
  });

  it("autre fiche ouverte entre-temps : la réponse de la première est ignorée", async () => {
    let answer: (event: LocalEvent) => void = () => undefined;
    getEventPublic.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    show();
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(gets()).toBe(1);
    receive(eventOf({ id: "00000000-0000-4000-8000-000000000106", ...serverTiming(HOUR) }));
    await act(async () => answer(ended()));
    expect(endedNotices()).toBe(0);
    expect(buttons("Participer")).toHaveLength(3);
    await wait(30 * MINUTE);
    expect(gets()).toBe(1);
  });

  it("fin du serveur différente de la règle locale : celle du serveur s'applique", async () => {
    getEventPublic.mockImplementation(async () => ended());
    // Sans heure de fin, la règle locale donnerait minuit à Paris, dans 4 h.
    show({ ends_at: null, ...serverTiming(5 * MINUTE) });
    await wait(5 * MINUTE);
    await wait(3_000);
    expect(endedNotices()).toBe(3);
  });

  it("API antérieure, sans ces champs : règle locale, sans requête", async () => {
    show({ time_status: undefined, effective_ends_at: undefined, server_time: undefined });
    expect(buttons("Participer")).toHaveLength(3);
    await wait(10 * MINUTE);
    expect(endedNotices()).toBe(3);
    comeBack();
    await wait(MINUTE);
    expect(gets()).toBe(0);
  });
});

describe("ajout refusé par le serveur (`EVENT_ENDED`)", () => {
  it("la fiche bascule sur « terminé », sans annoncer d'échec de retrait", async () => {
    show();
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce(REFUSED);
    await click("Participer");
    expect(send).toHaveBeenCalledTimes(1);
    expect(endedNotices()).toBe(3);
    expect(buttons("Participer")).toHaveLength(0);
    expect(buttons("Retirer de mon agenda")).toHaveLength(0);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("déjà enregistré : le retrait reste possible et la fiche reste « terminée »", async () => {
    show({ interested_by_me: true });
    read.mockResolvedValueOnce({ kind: "state", state: state(5, true) });
    send.mockResolvedValueOnce(REFUSED).mockResolvedValueOnce({ kind: "applied", state: state(6, false) });
    await click("Participer");
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    await click("Retirer de mon agenda");
    expect(send.mock.calls[1]?.[0]).toEqual({ eventId: EVENT_ID, interested: false, revision: 5, generation: "g1" });
    expect(endedNotices()).toBe(3);
    expect(screen.getAllByText("Retiré de votre agenda.")).toHaveLength(3);
  });

  it("une nouvelle lecture valide prime sur ce refus", async () => {
    show();
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce(REFUSED);
    await click("Participer");
    expect(endedNotices()).toBe(3);
    receive(eventOf(serverTiming(HOUR)));
    expect(endedNotices()).toBe(0);
    expect(screen.queryByText(/Cet événement est terminé/)).toBeNull();
    expect(buttons("Participer")).toHaveLength(3);
  });

  it("refus ancien effacé pendant une relecture : la réponse compte toujours", async () => {
    let answer: (event: LocalEvent) => void = () => undefined;
    show();
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce(REFUSED);
    await click("Participer");
    receive(eventOf(serverTiming(MINUTE)));
    getEventPublic.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await wait(MINUTE);
    await wait(3_000);
    expect(gets()).toBe(1);
    send.mockImplementationOnce(() => new Promise(() => undefined));
    await click("Participer");
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => answer(ended()));
    expect(endedNotices()).toBe(3);
  });

  it("une lecture partie avant ce refus ne l'annule pas", async () => {
    let answer: (event: LocalEvent) => void = () => undefined;
    getEventPublic.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    show();
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(gets()).toBe(1);
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce(REFUSED);
    await click("Participer");
    await act(async () => answer(eventOf(serverTiming(MINUTE))));
    expect(endedNotices()).toBe(3);
  });

  it("ajout déjà incertain, relance refusée : vérification seule", async () => {
    show();
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce({ kind: "unknown" }).mockResolvedValueOnce(REFUSED);
    await click("Participer");
    expect(buttons("Réessayer")).toHaveLength(3);
    await click("Réessayer");
    expect(endedNotices()).toBe(3);
    expectCheckOnly();
  });

  it("ajout incertain, puis fin atteinte : vérification seule, et elle permet le retrait", async () => {
    getEventPublic.mockImplementation(async () => ended());
    show();
    read.mockResolvedValueOnce({ kind: "state", state: state(5, false) });
    send.mockResolvedValueOnce({ kind: "unknown" });
    await click("Participer");
    await wait(10 * MINUTE);
    await wait(3_000);
    expect(endedNotices()).toBe(3);
    expectCheckOnly();
    read.mockResolvedValueOnce({ kind: "state", state: state(6, true) });
    await click("Vérifier l’état");
    expect(send).toHaveBeenCalledTimes(1);
    expect(buttons("Retirer de mon agenda")).toHaveLength(3);
  });

  function expectCheckOnly() {
    expect(buttons("Vérifier l’état")).toHaveLength(3);
    expect(buttons("Réessayer")).toHaveLength(0);
    expect(buttons("J’ai changé d’avis")).toHaveLength(0);
  }
});
