// @vitest-environment jsdom

/** EVENTS-PAST-SERVER-01 (V3) — fiche réelle, client simulé : une seule lecture en vol, réellement annulée. */
import type { AuthUser, LocalEvent } from "@yunicity/types";
import type { EventInterestCommand, EventInterestCommandResult, EventInterestReadResult } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FIRST = "00000000-0000-4000-8000-000000000105";
const SECOND = "00000000-0000-4000-8000-000000000106";
const NOW = Date.parse("2026-11-12T19:00:00Z");
const MINUTE = 60_000;

type Read = { id: string; personal: boolean; signal: AbortSignal | undefined; open: boolean; answer: (event: LocalEvent) => void };
let reads: Read[];
let maxOpen: number;
const open = () => reads.filter((read) => read.open);
const last = () => reads[reads.length - 1]!;

/** Requête simulée : rompue par son signal, comme un vrai `fetch`. */
const request = (personal: boolean) => (id: string, signal?: AbortSignal) =>
  new Promise<LocalEvent>((resolve, reject) => {
    const read: Read = { id, personal, signal, open: true, answer: (event) => ((read.open = false), resolve(event)) };
    reads.push(read);
    maxOpen = Math.max(maxOpen, open().length);
    signal?.addEventListener("abort", () => {
      if (read.open) reject(new DOMException("Aborted", "AbortError"));
      read.open = false;
    });
  });

const read = vi.fn<(eventId: string) => Promise<EventInterestReadResult>>();
const send = vi.fn<(command: EventInterestCommand) => Promise<EventInterestCommandResult>>();
const empty = async () => ({ items: [], total: 0 });
const api = {
  events: {
    getEvent: request(true),
    getEventPublic: request(false),
    listEvents: empty,
    listEventsPublic: empty,
    listSavedEvents: empty,
    openInterestSession: () => ({ read, send }),
  },
  neighborhoods: { listNeighborhoods: empty },
  tribes: { listTribes: empty, listTribesPublic: empty },
  listCulturalPlaces: empty,
  fetchPublicPartnerOffers: empty,
};
const account = () => ({ id: "u1", city: "Reims" }) as AuthUser;
let auth: { user: AuthUser | null; sessionStatus: string; yunicityApi: typeof api; sessionMarker: symbol };

vi.mock("@/lib/auth/auth-provider", () => ({ useAuth: () => auth }));
vi.mock("@/components/events/event-detail-app-shell", () => ({
  EventDetailAppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const { EventInterestProvider } = await import("./event-interest-provider");
const { EventDetailScreen } = await import("@/components/events/event-detail-screen");

/** Réponse du serveur, à `left` ms de la fin. */
function eventOf(id: string, left: number): LocalEvent {
  return {
    id,
    organization_id: null,
    title: id === FIRST ? "Première fiche" : "Seconde fiche",
    description: "Événement fictif.",
    event_type: "concert",
    city: "Reims",
    district: null,
    starts_at: new Date(NOW - 60 * MINUTE).toISOString(),
    ends_at: new Date(Date.now() + left).toISOString(),
    time_status: left > 0 ? "ongoing" : "ended",
    effective_ends_at: new Date(Date.now() + left).toISOString(),
    server_time: new Date().toISOString(),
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
  };
}

const page = (id: string) => (
  <EventInterestProvider>
    <EventDetailScreen eventId={id} />
  </EventInterestProvider>
);
const wait = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
const answer = (target: Read, event: LocalEvent) =>
  act(async () => {
    target.answer(event);
  });
/** Le navigateur émet plusieurs signaux pour un seul retour. */
const comeBack = () =>
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("focus"));
  });
const endedNotices = () => screen.queryAllByText("Cet événement est terminé.").length;
const failures = () => document.querySelectorAll(".bg-red-50").length;
const participate = () => [...document.querySelectorAll("button")].filter((button) => button.textContent === "Participer");

/** Fiche ouverte et chargée, à 10 min de la fin. */
async function openPage() {
  const view = render(page(FIRST));
  await wait(0);
  await answer(last(), eventOf(FIRST, 10 * MINUTE));
  expect(participate()).toHaveLength(3);
  expect([reads.length, open().length]).toEqual([1, 0]);
  return view;
}
/** … et relecture de fin partie, sans réponse. */
async function openPageAtTheEnd() {
  const view = await openPage();
  await wait(10 * MINUTE);
  await wait(2_000);
  expect([reads.length, open().length, last().personal]).toEqual([2, 1, false]);
  return view;
}

/** Relecture en cours laissée sans réponse, puis la suivante, après chaque délai prévu. */
async function silentReads(delays: number[]) {
  for (const delay of delays) {
    await wait(10_000);
    await wait(delay);
  }
}

beforeEach(() => {
  reads = [];
  maxOpen = 0;
  read.mockReset();
  send.mockReset();
  auth = { user: account(), sessionStatus: "authenticated", yunicityApi: api, sessionMarker: Symbol("s1") };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("serveur muet", () => {
  it("quatre relectures automatiques, l'une après l'autre, puis plus aucune", async () => {
    await openPageAtTheEnd();
    await silentReads([5_000, 15_000, 60_000]);
    await wait(10_000);
    await wait(60 * MINUTE);
    expect([reads.length, open().length, maxOpen]).toEqual([1 + 4, 0, 1]);
    expect(send).not.toHaveBeenCalled();
  });

  it("huit retours au premier plan : une lecture chacun, une seule en vol, aucune après la sortie", async () => {
    const view = await openPageAtTheEnd();
    await silentReads([5_000, 15_000, 60_000]);
    for (let step = 0; step < 8; step += 1) {
      await wait(10_000);
      comeBack();
      await wait(2_000);
      expect(open()).toHaveLength(1);
    }
    expect([reads.length, maxOpen]).toEqual([1 + 4 + 8, 1]);
    view.unmount();
    expect(open()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("la relecture est annulée à 10 s, pas avant, puis reprise au délai prévu", async () => {
    await openPageAtTheEnd();
    await wait(9_999);
    expect(last().signal?.aborted).toBe(false);
    await wait(1);
    expect(last().signal?.aborted).toBe(true);
    await wait(4_999);
    expect(reads).toHaveLength(2);
    await wait(1);
    expect([reads.length, open().length]).toEqual([3, 1]);
  });
});

describe("retours au premier plan", () => {
  async function fourthReadPending() {
    await openPageAtTheEnd();
    await silentReads([5_000, 15_000, 60_000]);
    expect([reads.length, open().length]).toEqual([5, 1]);
  }

  it("retours pendant la dernière relecture : une seule relecture de plus, après elle", async () => {
    await fourthReadPending();
    comeBack();
    await wait(3_000);
    comeBack();
    await wait(6_999);
    expect(reads).toHaveLength(5);
    await wait(1);
    await wait(2_000);
    expect([reads.length, open().length]).toEqual([6, 1]);
    await wait(10_000);
    await wait(60 * MINUTE);
    expect([reads.length, maxOpen]).toEqual([6, 1]);
  });

  it("retour pendant une relecture qui confirme la fin : aucune autre", async () => {
    await fourthReadPending();
    comeBack();
    await answer(last(), eventOf(FIRST, 0));
    expect(endedNotices()).toBe(3);
    await wait(MINUTE);
    expect(reads).toHaveLength(5);
  });
});

describe("sortie, changement de fiche ou de session", () => {
  it("fiche quittée pendant son chargement : lecture annulée", async () => {
    const view = render(page(FIRST));
    await wait(0);
    expect(open()).toHaveLength(1);
    view.unmount();
    expect([open().length, last().signal?.aborted]).toEqual([0, true]);
  });

  it("fiche quittée pendant une relecture : lecture annulée", async () => {
    const view = await openPageAtTheEnd();
    view.unmount();
    expect([open().length, last().signal?.aborted]).toEqual([0, true]);
  });

  it("autre fiche : relecture annulée, réponse tardive ignorée", async () => {
    const { rerender } = await openPageAtTheEnd();
    const stale = last();
    rerender(page(SECOND));
    await wait(0);
    expect([stale.signal?.aborted, open().map(({ id }) => id), maxOpen]).toEqual([true, [SECOND], 1]);
    await answer(stale, eventOf(FIRST, 0));
    expect(endedNotices()).toBe(0);
    await answer(last(), eventOf(SECOND, 60 * MINUTE));
    expect(screen.getAllByText("Seconde fiche").length).toBeGreaterThan(0);
    expect([endedNotices(), failures()]).toEqual([0, 0]);
  });

  it("session renouvelée pendant une relecture : seule la nouvelle lecture reste, puis la fin est revérifiée", async () => {
    const { rerender } = await openPageAtTheEnd();
    const stale = last();
    auth = { ...auth, user: account() };
    rerender(page(FIRST));
    await wait(0);
    expect([stale.signal?.aborted, open().length, last().personal, maxOpen]).toEqual([true, 1, true, 1]);
    comeBack();
    await wait(30_000);
    expect([reads.length, maxOpen]).toEqual([3, 1]);
    await answer(last(), eventOf(FIRST, MINUTE));
    await wait(MINUTE);
    await wait(2_000);
    expect([reads.length, open().length, last().personal]).toEqual([4, 1, false]);
    await answer(last(), eventOf(FIRST, 0));
    expect(endedNotices()).toBe(3);
  });

  it("deux changements de session pendant le chargement : la lecture dépassée est annulée, sans message d'erreur", async () => {
    const { rerender } = render(page(FIRST));
    await wait(0);
    auth = { ...auth, user: account() };
    rerender(page(FIRST));
    await wait(0);
    expect(reads.map((item) => item.open)).toEqual([false, true]);
    expect([maxOpen, failures()]).toEqual([1, 0]);
    await answer(last(), eventOf(FIRST, 10 * MINUTE));
    expect([participate().length, failures()]).toEqual([3, 0]);
  });

  it("session remise en vérification : lecture annulée aussitôt, puis jamais deux en vol", async () => {
    const { rerender } = await openPageAtTheEnd();
    const stale = last();
    auth = { ...auth, sessionStatus: "pending" };
    rerender(page(FIRST));
    await wait(0);
    expect([stale.signal?.aborted, open().length]).toEqual([true, 0]);
    await wait(6_000);
    auth = { ...auth, sessionStatus: "authenticated" };
    rerender(page(FIRST));
    await wait(0);
    expect([open().length, last().personal, maxOpen]).toEqual([1, true, 1]);
  });
});

describe("ajout refusé (`EVENT_ENDED`) pendant une relecture", () => {
  it("la relecture est annulée et la fiche reste terminée", async () => {
    await openPageAtTheEnd();
    const stale = last();
    const state = { event_id: FIRST, interested: false, interest_count: 3, revision: 5, generation: "g1" };
    read.mockResolvedValueOnce({ kind: "state", state });
    send.mockResolvedValueOnce({ kind: "not-written", status: 422, code: "EVENT_ENDED" });
    await act(async () => {
      fireEvent.click(participate()[0]!);
    });
    expect([stale.signal?.aborted, open().length, endedNotices()]).toEqual([true, 0, 3]);
    await wait(MINUTE);
    expect([reads.length, send.mock.calls.length]).toEqual([2, 1]);
  });
});
