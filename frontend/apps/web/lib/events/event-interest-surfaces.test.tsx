// @vitest-environment jsdom

/**
 * PRD-EVENT-INTEREST-01, BUILD 2 — chaque surface web émet une demande EXPLICITE et explique toute
 * issue qui n'est pas confirmée. Registre réel, session simulée ; la fiche a son propre fichier.
 */
import type { FeedPost, LocalEvent } from "@yunicity/types";
import type { EventInterestCommand, EventInterestCommandResult, EventInterestReadResult } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EVENT_ID = "00000000-0000-4000-8000-000000000104";
const GENERATION = "generation-1";

const read = vi.fn<(eventId: string) => Promise<EventInterestReadResult>>();
const send = vi.fn<(command: EventInterestCommand) => Promise<EventInterestCommandResult>>();
const openInterestSession = vi.fn(() => ({ read, send }));
const api = { events: { openInterestSession } };
const auth = { user: { id: "u1", city: "Reims" } as { id: string; city: string } | null, yunicityApi: api, sessionMarker: Symbol("s1") };
let savedEvents: LocalEvent[] = [];

vi.mock("@/lib/auth/auth-provider", () => ({ useAuth: () => auth }));
vi.mock("@/components/events/sortir/sortir-app-shell", () => ({
  SortirAppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/hooks/use-events-agenda-context", () => ({
  useEventsAgendaContext: () => ({ city: "Reims", loading: false, error: false, savedEvents, reload: vi.fn() }),
}));

const { EventInterestProvider } = await import("./event-interest-provider");
const { MyAgendaScreen } = await import("@/components/events/agenda/my-agenda-screen");
const { EventsMomentCard } = await import("@/components/events/events-moment-card");
const { NeighborhoodDetailMoments } = await import("@/components/neighborhoods/neighborhood-detail-moments");
const { FeedDesktopFeaturedEventCard } = await import("@/components/feed/desktop/feed-desktop-featured-event-card");
const { FeedCard } = await import("@/components/feed/feed-card");

const state = (revision: number, interested: boolean) => ({
  event_id: EVENT_ID,
  interested,
  interest_count: interested ? 4 : 3,
  revision,
  generation: GENERATION,
});
const readState = (revision: number, interested: boolean): EventInterestReadResult => ({ kind: "state", state: state(revision, interested) });
const applied = (revision: number, interested: boolean): EventInterestCommandResult => ({ kind: "applied", state: state(revision, interested) });
const conflict = (revision: number, interested: boolean): EventInterestCommandResult => ({ kind: "conflict", state: state(revision, interested) });

const event = (interested: boolean): LocalEvent => ({
  id: EVENT_ID,
  organization_id: null,
  title: "Concert fictif",
  description: null,
  event_type: "concert",
  city: "Reims",
  district: null,
  starts_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
  ends_at: null,
  timezone: "Europe/Paris",
  location_name: "Salle fictive",
  address: null,
  latitude: null,
  longitude: null,
  cover_image_url: null,
  moderation_status: "approved",
  is_cancelled: false,
  interested_by_me: interested,
  interest_count: 3,
  organization: null,
  created_at: "2026-01-01T00:00:00Z",
});

function post(interested: boolean): FeedPost {
  return {
    id: "p1",
    type: "event",
    author: { type: "citizen", id: "u9", display_name: "Personne fictive", username: "fictive", avatar_url: null },
    title: "Concert fictif",
    body: null,
    media_url: null,
    city: "Reims",
    like_count: 0,
    comment_count: 0,
    liked_by_me: false,
    created_at: "2026-01-01T00:00:00Z",
    event: {
      local_event_id: EVENT_ID,
      starts_at: event(interested).starts_at,
      ends_at: null,
      location_name: "Salle fictive",
      district: null,
      event_type: null,
      interested_by_me: interested,
    },
  } as unknown as FeedPost;
}

type Surface = [name: string, add: RegExp, saved: RegExp, element: (interested: boolean) => ReactElement];
const noop = async () => undefined;
const SURFACES: Surface[] = [
  ["cartes Moments", /^Je suis intéressé$/, /^Moment sauvegardé$/, (i) => <EventsMomentCard event={event(i)} culturalPlaces={[]} />],
  ["quartier", /intéress/i, /^Moment sauvegardé$/, (i) => <NeighborhoodDetailMoments events={[event(i)]} culturalPlaces={[]} />],
  ["événement à la une", /^Ça m'intéresse$/, /^Sauvegardé$/, (i) => <FeedDesktopFeaturedEventCard event={event(i)} />],
  ["fil", /^Ça m'intéresse$/, /^Sauvegardé$/, (i) => <FeedCard post={post(i)} onToggleLike={noop} onReport={noop} />],
];

const mount = (element: ReactElement) => render(<EventInterestProvider>{element}</EventInterestProvider>);
const click = async (name: RegExp | string) => {
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name })[0]!);
  });
};
const alertText = () => screen.getAllByRole("alert")[0]?.textContent ?? "";

beforeEach(() => {
  read.mockReset();
  send.mockReset();
  openInterestSession.mockClear();
  auth.user = { id: "u1", city: "Reims" };
  auth.sessionMarker = Symbol("s1");
});
afterEach(cleanup);

describe.each(SURFACES)("%s", (_nom, add, saved, element) => {
  it("ajouter : demande explicite d'ajout, affichée une fois confirmée", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce(applied(6, true));
    mount(element(false));
    await click(add);
    expect(send.mock.calls).toEqual([[{ eventId: EVENT_ID, interested: true, revision: 5, generation: GENERATION }]]);
    expect(screen.getByRole("button", { name: saved })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retirer sur un affichage périmé : retrait demandé, jamais une réinscription", async () => {
    read.mockResolvedValueOnce(readState(7, false)); // déjà retiré ailleurs
    send.mockResolvedValueOnce(applied(8, false));
    mount(element(true));
    await click(saved);
    expect(send.mock.calls[0]?.[0].interested).toBe(false);
    expect(screen.getByRole("button", { name: add })).toBeTruthy();
  });

  it("résultat inconnu : aucun faux succès, explication, relance identique", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "unknown" }).mockResolvedValueOnce(conflict(6, true));
    mount(element(false));
    await click(add);
    expect(alertText()).toContain("à vérifier");
    expect(screen.queryByRole("button", { name: saved })).toBeNull();
    await click("Réessayer");
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: saved })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("routes fermées : explication, état inchangé, aucun autre appel", async () => {
    read.mockResolvedValueOnce({ kind: "failed", status: 503, code: "EVENT_INTEREST_NOT_ENABLED" });
    mount(element(false));
    await click(add);
    expect(alertText()).toBe("Cette action n’est pas disponible pour le moment.");
    expect(screen.getByRole("button", { name: add })).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("sans compte : invitation à se connecter, aucune requête", async () => {
    auth.user = null;
    mount(element(false));
    await click(add);
    expect(alertText()).toBe("Connectez-vous pour enregistrer cet événement.");
    expect(openInterestSession).not.toHaveBeenCalled();
  });
});

describe("Mon agenda", () => {
  beforeEach(() => {
    savedEvents = [event(true)];
  });
  const removeButtons = () => screen.queryAllByRole("button", { name: "Retirer de mon agenda" });

  it("« Retirer » émet le retrait même si l'état lu indique déjà « non intéressé »", async () => {
    read.mockResolvedValueOnce(readState(7, false));
    let answer: (result: EventInterestCommandResult) => void = () => undefined;
    send.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mount(<MyAgendaScreen />);
    expect(removeButtons()).toHaveLength(3);
    await click("Retirer de mon agenda");
    expect(send.mock.calls).toEqual([[{ eventId: EVENT_ID, interested: false, revision: 7, generation: GENERATION }]]);
    // Rien n'est annoncé avant la réponse.
    expect(removeButtons()).toHaveLength(3);
    await act(async () => answer(applied(8, false)));
    expect(removeButtons()).toHaveLength(0);
    expect(screen.queryByText("Concert fictif")).toBeNull();
  });

  it("résultat inconnu : la sortie reste affichée, avec ses trois recours", async () => {
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce({ kind: "unknown" });
    mount(<MyAgendaScreen />);
    await click("Retirer de mon agenda");
    expect(removeButtons()).toHaveLength(3);
    expect(alertText()).toContain("à vérifier");
    for (const name of ["Vérifier l’état", "Réessayer", "J’ai changé d’avis"]) {
      expect(screen.getAllByRole("button", { name })).toHaveLength(3);
    }
  });

  it("« Vérifier l'état » lit seulement ; retrait constaté : la sortie disparaît", async () => {
    read.mockResolvedValueOnce(readState(5, true)).mockResolvedValueOnce(readState(6, false));
    send.mockResolvedValueOnce({ kind: "unknown" });
    mount(<MyAgendaScreen />);
    await click("Retirer de mon agenda");
    await click("Vérifier l’état");
    expect([read.mock.calls.length, send.mock.calls.length]).toEqual([2, 1]);
    expect(removeButtons()).toHaveLength(0);
  });

  it("« J'ai changé d'avis » : ajout avec la même révision, la sortie reste", async () => {
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce({ kind: "unknown" }).mockResolvedValueOnce(applied(6, true));
    mount(<MyAgendaScreen />);
    await click("Retirer de mon agenda");
    await click("J’ai changé d’avis");
    expect(send.mock.calls[1]?.[0]).toEqual({ eventId: EVENT_ID, interested: true, revision: 5, generation: GENERATION });
    expect(removeButtons()).toHaveLength(3);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("conflit : l'état du serveur est présenté, sans nouvel envoi", async () => {
    read.mockResolvedValueOnce(readState(5, true));
    send.mockResolvedValueOnce(conflict(8, true));
    mount(<MyAgendaScreen />);
    await click("Retirer de mon agenda");
    expect(alertText()).toContain("À présent, cet événement est enregistré");
    expect(removeButtons()).toHaveLength(3);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("limite de débit", () => {
  const LIMITED = { status: 429, code: "RATE_LIMITED" } as const;
  const OTHER_ID = "00000000-0000-4000-8000-000000000105";
  const OPEN_EVENT = event(false);
  const OTHER_EVENT = { ...event(false), id: OTHER_ID, title: "Autre concert fictif" };
  const ADD = /^Je suis intéressé$/;
  const card = (e: LocalEvent) => <EventsMomentCard event={e} culturalPlaces={[]} />;
  const wait = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const requests = () => [read.mock.calls.length, send.mock.calls.length];
  const button = (name: string) => screen.getByRole("button", { name });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("délai affiché et décompté ; à l'échéance, un geste est attendu", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "not-written", ...LIMITED, retryAfterSeconds: 72 });
    mount(card(OPEN_EVENT));
    await click(ADD);
    expect(alertText()).toBe("Trop de demandes en peu de temps. Nouvel essai possible dans 1 min 12 s.");
    // Le décompte n'est pas relu à chaque seconde par un lecteur d'écran.
    expect(screen.getByRole("timer").getAttribute("aria-live")).toBe("off");
    await wait(12_000);
    expect(alertText()).toContain("dans 1 min.");
    await click(ADD);
    expect(requests()).toEqual([1, 1]);
    await wait(59_000);
    expect(alertText()).toContain("dans 1 s.");
    await wait(1_000);
    expect(alertText()).toBe("Trop de demandes en peu de temps. Vous pouvez réessayer.");
    await wait(3_600_000);
    expect(requests()).toEqual([1, 1]);
    send.mockResolvedValueOnce(applied(6, true));
    await click(ADD);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("autre événement : même attente, expliquée sur sa carte, sans requête", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "not-written", ...LIMITED, retryAfterSeconds: 72 });
    mount(<>{card(OPEN_EVENT)}{card(OTHER_EVENT)}</>);
    await click(ADD);
    await wait(10_500); // 61,5 s restantes : arrondi à la seconde supérieure
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: ADD })[1]!);
    });
    expect(requests()).toEqual([1, 1]);
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "Trop de demandes en peu de temps. Nouvel essai possible dans 1 min 2 s.",
      "Trop de demandes en peu de temps. Nouvel essai possible dans 1 min 2 s.",
    ]);
  });

  it("résultat incertain : reste à vérifier ; seule l'opération limitée est indisponible", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "unknown" }).mockResolvedValueOnce({ kind: "not-written", ...LIMITED, retryAfterSeconds: 30 });
    mount(card(OPEN_EVENT));
    await click(ADD);
    await click("Réessayer");
    expect(alertText()).toContain("à vérifier");
    expect(alertText()).toContain("Nouvel essai possible dans 30 s.");
    for (const name of ["Réessayer", "J’ai changé d’avis"]) expect(button(name).getAttribute("aria-disabled")).toBe("true");
    expect(button("Vérifier l’état").getAttribute("aria-disabled")).toBe("false");
    await click("Réessayer");
    expect(requests()).toEqual([1, 2]);

    read.mockResolvedValueOnce({ kind: "failed", ...LIMITED, retryAfterSeconds: 50 });
    await click("Vérifier l’état");
    expect(alertText()).toContain("Vérification possible dans 50 s.");
    expect(alertText()).toContain("Nouvel essai possible dans 30 s.");
    expect(button("Vérifier l’état").getAttribute("aria-disabled")).toBe("true");
    await click("Vérifier l’état");
    expect(requests()).toEqual([2, 2]);

    await wait(30_000);
    expect(button("Réessayer").getAttribute("aria-disabled")).toBe("false");
    expect(button("Vérifier l’état").getAttribute("aria-disabled")).toBe("true");
    expect(alertText()).toContain("à vérifier");
    await wait(20_000);
    expect(button("Vérifier l’état").getAttribute("aria-disabled")).toBe("false");
    expect(alertText()).not.toContain("possible dans");
    expect(requests()).toEqual([2, 2]);
  });

  it("bouton indisponible pendant l'attente : sans effet, l'intention à relancer ne change pas", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send
      .mockResolvedValueOnce({ kind: "unknown" })
      .mockResolvedValueOnce({ kind: "not-written", ...LIMITED, retryAfterSeconds: 30 })
      .mockResolvedValueOnce(applied(6, true));
    mount(card(OPEN_EVENT));
    await click(ADD);
    await click("Réessayer");
    await click("J’ai changé d’avis");
    await wait(30_000);
    await click("Réessayer");
    expect(send.mock.calls.map(([command]) => command)).toEqual(
      Array(3).fill({ eventId: EVENT_ID, interested: true, revision: 5, generation: GENERATION }),
    );
  });

  it("délai illisible : limite expliquée, sans délai inventé", async () => {
    read.mockResolvedValueOnce({ kind: "failed", ...LIMITED });
    mount(card(OPEN_EVENT));
    await click(ADD);
    expect(alertText()).toBe("Trop de demandes en peu de temps. Réessayez plus tard.");
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("nouvelle session : l'attente de l'ancienne ne s'applique pas", async () => {
    read.mockResolvedValueOnce(readState(5, false)).mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "not-written", ...LIMITED, retryAfterSeconds: 72 }).mockResolvedValueOnce(applied(6, true));
    const tree = () => <EventInterestProvider>{card(OPEN_EVENT)}</EventInterestProvider>;
    const { rerender } = render(tree());
    await click(ADD);
    auth.user = { id: "u2", city: "Reims" };
    auth.sessionMarker = Symbol("s2");
    rerender(<EventInterestProvider>{card({ ...OPEN_EVENT })}</EventInterestProvider>);
    expect(screen.queryByRole("alert")).toBeNull();
    await click(ADD);
    expect(requests()).toEqual([2, 2]);
  });
});

describe("session", () => {
  const card = (interested = false) => (
    <EventInterestProvider>
      <EventsMomentCard event={interested ? SAVED_EVENT : OPEN_EVENT} culturalPlaces={[]} />
    </EventInterestProvider>
  );
  const OPEN_EVENT = event(false);
  const SAVED_EVENT = event(true);

  it("nouvelle session du MÊME compte : intention abandonnée, réponse tardive ignorée", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    let answer: (result: EventInterestCommandResult) => void = () => undefined;
    send.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { rerender } = render(card());
    await click(/^Je suis intéressé$/);
    auth.sessionMarker = Symbol("s2");
    rerender(card());
    await act(async () => answer(applied(6, true)));
    expect(openInterestSession).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: /^Je suis intéressé$/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("autre compte : l'avis du premier compte n'est jamais montré ni relançable", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "unknown" });
    const { rerender } = render(card());
    await click(/^Je suis intéressé$/);
    expect(screen.getByRole("alert")).toBeTruthy();
    auth.user = { id: "u2", city: "Reims" };
    auth.sessionMarker = Symbol("s2");
    rerender(card());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Réessayer" })).toBeNull();
  });

  it("profil relu dans la même session : l'intention est conservée", async () => {
    read.mockResolvedValueOnce(readState(5, false));
    send.mockResolvedValueOnce({ kind: "unknown" });
    const { rerender } = render(card());
    await click(/^Je suis intéressé$/);
    auth.user = { id: "u1", city: "Reims" };
    rerender(card());
    expect(screen.getByRole("alert")).toBeTruthy();
  });
});
