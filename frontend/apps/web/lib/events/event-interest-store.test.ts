/**
 * PRD-EVENT-INTEREST-01, BUILD 2 — intentions d'intérêt d'une session (§5.2, C1 à C11, P7 §3).
 * Chaque réponse du serveur simulé est libérée par le test : l'ordre d'arrivée est imposé.
 */
import type { EventInterestState } from "@yunicity/types";
import type { EventInterestCommand, EventInterestCommandResult, EventInterestReadResult } from "@yunicity/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EVENT_INTEREST_TIMEOUT_MS, EventInterestStore } from "./event-interest-store";

const E1 = "event-1";
const E2 = "event-2";
const G1 = "generation-1";
const G2 = "generation-2";

const st = (revision: number, interested: boolean, generation = G1, event_id = E1): EventInterestState => ({
  event_id,
  interested,
  interest_count: interested ? 1 : 0,
  revision,
  generation,
});

type Sent = { command: EventInterestCommand; answer: (result: EventInterestCommandResult) => Promise<void> };
type Read = { eventId: string; answer: (result: EventInterestReadResult) => Promise<void> };

function setup() {
  const sent: Sent[] = [];
  const reads: Read[] = [];
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const store = new EventInterestStore({
    send: (command) =>
      new Promise((resolve) => {
        sent.push({ command: { ...command }, answer: async (r) => (resolve(r), flush()) });
      }),
    read: (eventId) =>
      new Promise((resolve) => {
        reads.push({ eventId, answer: async (r) => (resolve(r), flush()) });
      }),
  });
  const unsubscribe = store.subscribe(E1, () => undefined);
  store.subscribe(E2, () => undefined);
  const view = (id = E1) => store.view(id);
  /** Geste sur un état sans révision connue : lecture puis commande. */
  const start = async (wanted: boolean, read: EventInterestState) => {
    store.choose(E1, wanted);
    await reads.at(-1)!.answer({ kind: "state", state: read });
  };
  return { store, sent, reads, view, start, flush, unsubscribe };
}

const applied = (state: EventInterestState): EventInterestCommandResult => ({ kind: "applied", state });
const conflict = (state: EventInterestState): EventInterestCommandResult => ({ kind: "conflict", state });
const UNKNOWN: EventInterestCommandResult = { kind: "unknown" };
const refused = (status: number, code: string) => ({ kind: "not-written", status, code }) as const;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("geste : lire, puis commander", () => {
  it.each([true, false])("lit une fois, envoie la révision lue, confirme (%s)", async (wanted) => {
    const t = setup();
    await t.start(wanted, st(5, !wanted));
    expect(t.reads).toHaveLength(1);
    expect(t.sent.map((s) => s.command)).toEqual([{ eventId: E1, interested: wanted, revision: 5, generation: G1 }]);
    expect(t.view().status).toBe("pending");
    await t.sent[0]!.answer(applied(st(6, wanted)));
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: wanted } });
  });

  it.each([true, false])("la commande part MÊME si l'état lu est déjà celui voulu (%s)", async (wanted) => {
    const t = setup();
    await t.start(wanted, st(5, wanted));
    expect(t.sent.map((s) => s.command.interested)).toEqual([wanted]);
    // Tant que la commande n'est pas tranchée, l'état lu n'est pas annoncé comme le résultat.
    expect(t.view().status).toBe("pending");
  });

  it("état affiché issu d'une réponse : sa révision est reprise, sans nouvelle lecture", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(applied(st(6, true)));
    t.store.choose(E1, false, { fromObserved: true });
    expect(t.reads).toHaveLength(1);
    expect(t.sent[1]!.command).toEqual({ eventId: E1, interested: false, revision: 6, generation: G1 });
  });

  it("double clic : un seul envoi", async () => {
    const t = setup();
    t.store.choose(E1, true);
    t.store.choose(E1, true);
    await t.reads[0]!.answer({ kind: "state", state: st(5, false) });
    t.store.choose(E1, true);
    expect([t.reads.length, t.sent.length]).toEqual([1, 1]);
  });

  it("lecture préalable en échec : rien n'est envoyé, « non enregistré »", async () => {
    const t = setup();
    t.store.choose(E1, true);
    await t.reads[0]!.answer({ kind: "failed", status: 503, code: "EVENT_INTEREST_NOT_ENABLED" });
    expect(t.sent).toHaveLength(0);
    expect(t.view()).toMatchObject({ status: "not-saved", failure: { code: "EVENT_INTEREST_NOT_ENABLED" } });
  });

  it("lecture préalable trop longue : abandon ; sa réponse tardive n'envoie aucune commande", async () => {
    const t = setup();
    t.store.choose(E1, true);
    vi.advanceTimersByTime(EVENT_INTEREST_TIMEOUT_MS);
    await t.flush();
    expect(t.view().status).toBe("not-saved");
    await t.reads[0]!.answer({ kind: "state", state: st(5, false) });
    expect(t.sent).toHaveLength(0);
  });
});

describe("résultat inconnu", () => {
  it("à vérifier, jamais annulé ni réussi ; aucune requête sans geste", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    expect(t.view()).toMatchObject({ status: "unknown", wanted: true, observed: { interested: false } });
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect([t.reads.length, t.sent.length]).toEqual([1, 1]);
  });

  it("relance manuelle : strictement la même commande, sans relire", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.retry(E1);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
    expect(t.reads).toHaveLength(1);
    await t.sent[1]!.answer(conflict(st(6, true)));
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: true } });
  });

  it("le même geste sur le bouton principal vaut relance identique", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.choose(E1, true);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
  });

  it("délai dépassé : à vérifier ; la réponse qui finit par arriver tranche", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    vi.advanceTimersByTime(EVENT_INTEREST_TIMEOUT_MS);
    await t.flush();
    expect(t.view().status).toBe("unknown");
    await t.sent[0]!.answer(applied(st(6, true)));
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: true } });
  });

  it("échec tardif du premier envoi : n'interrompt pas l'attente de la relance", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    vi.advanceTimersByTime(EVENT_INTEREST_TIMEOUT_MS);
    await t.flush();
    t.store.retry(E1);
    await t.sent[0]!.answer(UNKNOWN);
    expect(t.view().status).toBe("pending");
  });

  it("relance refusée (429) : toujours à vérifier, le premier envoi a pu aboutir", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.retry(E1);
    await t.sent[1]!.answer(refused(429, "RATE_LIMITED"));
    expect(t.view()).toMatchObject({ status: "unknown", failure: { code: "RATE_LIMITED" } });
  });

  it("premier envoi refusé (429) : non enregistré ; la relance garde la révision", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(refused(429, "RATE_LIMITED"));
    expect(t.view().status).toBe("not-saved");
    t.store.retry(E1);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
    expect(t.reads).toHaveLength(1);
  });
});

describe("vérifier l'état", () => {
  const unknownThenCheck = async (read: EventInterestReadResult) => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.check(E1);
    expect(t.view().checking).toBe(true);
    await t.reads[1]!.answer(read);
    expect(t.view().checking).toBe(false);
    return t;
  };

  it("un seul GET, aucune écriture", async () => {
    const t = await unknownThenCheck({ kind: "state", state: st(5, false) });
    expect([t.reads.length, t.sent.length]).toEqual([2, 1]);
  });

  it("révision inchangée : la commande peut encore arriver, l'état reste à vérifier", async () => {
    const t = await unknownThenCheck({ kind: "state", state: st(5, false) });
    expect(t.view()).toMatchObject({ status: "unknown", checked: true, observed: { interested: false } });
    t.store.retry(E1);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
  });

  it("révision dépassée, état voulu : tranché", async () => {
    const t = await unknownThenCheck({ kind: "state", state: st(6, true) });
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: true } });
  });

  it("révision dépassée, autre état : présenté comme conflit, aucune commande", async () => {
    const t = await unknownThenCheck({ kind: "state", state: st(7, false) });
    expect(t.view()).toMatchObject({ status: "conflict", observed: { interested: false } });
    expect(t.sent).toHaveLength(1);
  });

  it("échec de la vérification : toujours à vérifier, jamais « non intéressé »", async () => {
    const t = await unknownThenCheck({ kind: "failed", status: 429, code: "RATE_LIMITED" });
    expect(t.view()).toMatchObject({ status: "unknown", checked: false, failure: { code: "RATE_LIMITED" } });
  });
});

describe("conflit", () => {
  it("état voulu déjà en place : pas d'erreur", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(conflict(st(8, true)));
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: true } });
  });

  it("autre état : présenté, aucune commande ni lecture automatique ; un nouveau geste part de cet état", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(conflict(st(8, false)));
    expect(t.view()).toMatchObject({ status: "conflict", observed: { interested: false } });
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect([t.reads.length, t.sent.length]).toEqual([1, 1]);
    t.store.retry(E1); // une commande tranchée ne se relance pas
    expect(t.sent).toHaveLength(1);
    t.store.choose(E1, true, { fromObserved: true });
    expect(t.sent[1]!.command.revision).toBe(8);
  });
});

describe("changement d'avis et réponses obsolètes", () => {
  it("avant la réponse : nouvelle commande, même révision ; l'ancienne n'est plus relancée", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.choose(E1, false);
    expect(t.sent[1]!.command).toEqual({ ...t.sent[0]!.command, interested: false });
    await t.sent[1]!.answer(UNKNOWN);
    t.store.retry(E1);
    expect(t.sent[2]!.command).toEqual(t.sent[1]!.command);
  });

  it("pendant la lecture préalable : seule la dernière intention part", async () => {
    const t = setup();
    t.store.choose(E1, true);
    t.store.choose(E1, false);
    for (const read of t.reads) await read.answer({ kind: "state", state: st(5, true) });
    expect(t.sent.map((s) => s.command.interested)).toEqual([false]);
  });

  it.each<[string, EventInterestCommandResult]>([
    ["200", applied(st(6, true))],
    ["409", conflict(st(6, true))],
    ["erreur", UNKNOWN],
    ["refus", refused(429, "RATE_LIMITED")],
  ])("réponse tardive de la commande remplacée (%s) : ne termine pas l'attente et n'émet rien", async (_n, late) => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.choose(E1, false);
    await t.sent[0]!.answer(late);
    expect(t.view().status).toBe("pending");
    expect(t.sent).toHaveLength(2);
    await t.sent[1]!.answer(UNKNOWN);
    t.store.retry(E1);
    expect(t.sent[2]!.command.revision).toBe(5);
  });

  it("nouvelle commande refusée après remplacement : à vérifier, l'ancienne a pu aboutir", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.choose(E1, false);
    await t.sent[1]!.answer(refused(429, "RATE_LIMITED"));
    expect(t.view().status).toBe("unknown");
  });

  it("révision inférieure à la dernière connue : réponse ignorée", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    vi.advanceTimersByTime(EVENT_INTEREST_TIMEOUT_MS);
    await t.flush();
    t.store.retry(E1);
    await t.sent[1]!.answer(conflict(st(8, false)));
    await t.sent[0]!.answer(applied(st(6, true)));
    expect(t.view()).toMatchObject({ status: "conflict", observed: { interested: false } });
  });

  it("vérification lente : sa réponse ne conclut pas une commande relancée entre-temps", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.check(E1);
    t.store.retry(E1);
    await t.reads[1]!.answer({ kind: "state", state: st(6, true) });
    expect(t.view().status).toBe("pending");
  });
});

describe("changement de génération", () => {
  const pendingOnBoth = async () => {
    const t = setup();
    t.store.choose(E2, true);
    await t.reads[0]!.answer({ kind: "state", state: st(3, false, G1, E2) });
    await t.start(true, st(50, false));
    return t; // sent[0] : E2, sent[1] : E1
  };

  it("409 d'une autre génération : une seule lecture, aucune écriture, tout l'ancien contexte est abandonné", async () => {
    const t = await pendingOnBoth();
    await t.sent[1]!.answer(conflict(st(2, true, G2)));
    expect(t.reads).toHaveLength(3);
    expect(t.reads[2]!.eventId).toBe(E1);
    expect(t.view()).toMatchObject({ status: "to-check", checking: true });
    expect(t.view(E2).status).toBe("to-check");
    t.store.retry(E2);
    t.store.retry(E1);
    expect(t.sent).toHaveLength(2);
    // Révision plus petite que l'ancienne : acceptée, l'ordre ne vaut qu'à génération égale.
    await t.reads[2]!.answer({ kind: "state", state: st(1, false, G2) });
    expect(t.view()).toMatchObject({ status: "conflict", observed: { interested: false } });
    expect(t.sent).toHaveLength(2);
  });

  it("réponse tardive de l'ancien contexte : ignorée, sans nouvelle invalidation", async () => {
    const t = await pendingOnBoth();
    await t.sent[1]!.answer(conflict(st(2, true, G2)));
    await t.reads[2]!.answer({ kind: "state", state: st(2, true, G2) });
    await t.sent[0]!.answer(applied(st(4, true, G1, E2)));
    expect(t.reads).toHaveLength(3);
    expect(t.view(E2)).toMatchObject({ status: "to-check", observed: { interested: false } });
    expect(t.view()).toMatchObject({ status: "idle", observed: { interested: true } });
  });

  it("lecture fraîche en échec : à vérifier, aucune répétition automatique", async () => {
    const t = await pendingOnBoth();
    await t.sent[1]!.answer(conflict(st(2, true, G2)));
    await t.reads[2]!.answer({ kind: "failed", status: 0, code: "NETWORK_ERROR" });
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect(t.view()).toMatchObject({ status: "to-check", checking: false });
    expect(t.reads).toHaveLength(3);
  });

  it("changement révélé par la lecture préalable : la commande ne part pas", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(applied(st(6, true)));
    t.store.choose(E1, false);
    await t.reads[1]!.answer({ kind: "state", state: st(0, true, G2) });
    await t.reads[2]!.answer({ kind: "state", state: st(0, true, G2) });
    expect(t.sent).toHaveLength(1);
    expect(t.view().status).toBe("conflict");
  });
});

describe("limite de débit : attente demandée par le serveur", () => {
  const LIMITED = { status: 429, code: "RATE_LIMITED" } as const;
  const limitedWrite = (retryAfterSeconds?: number) => ({ kind: "not-written", ...LIMITED, retryAfterSeconds }) as const;
  const limitedRead = (retryAfterSeconds?: number) => ({ kind: "failed", ...LIMITED, retryAfterSeconds }) as const;
  type Setup = ReturnType<typeof setup>;
  const requests = (t: Setup) => [t.reads.length, t.sent.length];
  /** Écritures refusées sur E1 : [1 lecture, 1 commande]. */
  const writeLimited = async (seconds: number) => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(limitedWrite(seconds));
    return t;
  };
  /** Lectures refusées sur E1 : [1 lecture, 0 commande]. */
  const readLimited = async (seconds: number) => {
    const t = setup();
    t.store.choose(E1, true);
    await t.reads[0]!.answer(limitedRead(seconds));
    return t;
  };

  it("délai reçu : échéance conservée et rendue à l'écran", async () => {
    const t = await writeLimited(90);
    const until = performance.now() + 90_000;
    expect(t.store.limits()).toEqual({ read: null, write: until });
    expect(t.view()).toMatchObject({ status: "not-saved", failure: { ...LIMITED, retryAt: until } });
  });

  it("tentative anticipée : aucune requête, raison et échéance conservées", async () => {
    const t = await writeLimited(90);
    const until = t.store.limits().write;
    vi.advanceTimersByTime(89_999);
    t.store.choose(E1, true);
    t.store.retry(E1);
    t.store.choose(E1, false);
    await t.flush();
    expect(requests(t)).toEqual([1, 1]);
    expect(t.view().failure).toEqual({ ...LIMITED, retryAt: until });
  });

  it("expiration : aucun envoi automatique ; le geste suivant relance à l'identique", async () => {
    const t = await writeLimited(90);
    t.store.retry(E1); // refusé ici : ne met rien en attente
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect(requests(t)).toEqual([1, 1]);
    t.store.retry(E1);
    expect(requests(t)).toEqual([1, 2]);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
  });

  it("exactement à l'échéance, un geste repart", async () => {
    const t = await writeLimited(90);
    vi.advanceTimersByTime(90_000);
    t.store.retry(E1);
    expect(t.sent).toHaveLength(2);
  });

  it.each([true, false])("écriture partagée entre événements et entre ajout et retrait (%s)", async (wanted) => {
    const t = await writeLimited(90);
    t.store.choose(E2, wanted);
    await t.flush();
    expect(requests(t)).toEqual([1, 1]); // pas même la lecture préalable, inutile
    expect(t.view(E2)).toMatchObject({ status: "not-saved", wanted, failure: { retryAt: t.store.limits().write } });
  });

  it("lecture partagée entre événements", async () => {
    const t = await readLimited(30);
    t.store.choose(E2, true);
    t.store.check(E2);
    await t.flush();
    expect(requests(t)).toEqual([1, 0]);
    expect(t.view(E2)).toMatchObject({ status: "not-saved", failure: { retryAt: t.store.limits().read } });
  });

  it("écriture limitée : « Vérifier l'état » reste possible", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.retry(E1);
    await t.sent[1]!.answer(limitedWrite(90));
    t.store.check(E1);
    expect(requests(t)).toEqual([2, 2]);
  });

  it("lecture limitée : une relance, qui ne relit pas, reste possible ; une vérification non", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.check(E1);
    await t.reads[1]!.answer(limitedRead(30));
    t.store.check(E1);
    expect(requests(t)).toEqual([2, 1]);
    expect(t.view()).toMatchObject({ status: "unknown", checking: false, failure: { retryAt: t.store.limits().read } });
    t.store.retry(E1);
    expect(requests(t)).toEqual([2, 2]);
    expect(t.sent[1]!.command).toEqual(t.sent[0]!.command);
  });

  it("lecture et écriture limitées : un geste qui doit lire puis écrire attend la plus longue", async () => {
    const t = await writeLimited(90);
    t.store.check(E2);
    await t.reads[1]!.answer(limitedRead(30));
    t.store.choose(E2, true);
    expect(t.view(E2).failure?.retryAt).toBe(t.store.limits().write);
    expect(requests(t)).toEqual([2, 1]);
  });

  it("limite reçue pendant la lecture préalable d'un autre événement : sa commande ne part pas", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.choose(E2, true);
    await t.sent[0]!.answer(limitedWrite(90));
    await t.reads[1]!.answer({ kind: "state", state: st(3, false, G1, E2) });
    expect(t.sent).toHaveLength(1);
    expect(t.view(E2)).toMatchObject({ status: "not-saved", failure: LIMITED });
    vi.advanceTimersByTime(90_000);
    t.store.retry(E2);
    expect(t.sent[1]!.command).toEqual({ eventId: E2, interested: true, revision: 3, generation: G1 });
  });

  it("résultat incertain conservé : refus du serveur, puis tentative anticipée", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.retry(E1);
    await t.sent[1]!.answer(limitedWrite(90));
    expect(t.view().status).toBe("unknown");
    t.store.retry(E1);
    expect(t.view()).toMatchObject({ status: "unknown", wanted: true, failure: LIMITED });
    expect(t.sent).toHaveLength(2);
  });

  it("changement d'avis pendant l'attente : toujours à vérifier ; la relance porte la DERNIÈRE intention, même révision", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(UNKNOWN);
    t.store.retry(E1);
    await t.sent[1]!.answer(limitedWrite(90));
    t.store.choose(E1, false);
    t.store.choose(E1, true);
    t.store.choose(E1, false);
    expect(t.view()).toMatchObject({ status: "unknown", wanted: false });
    expect(t.sent).toHaveLength(2);
    vi.advanceTimersByTime(90_000);
    t.store.retry(E1);
    expect(t.sent[2]!.command).toEqual({ eventId: E1, interested: false, revision: 5, generation: G1 });
    await t.sent[2]!.answer(limitedWrite(60));
    expect(t.view().status).toBe("unknown");
  });

  it("choix refusé alors que l'état était à vérifier (nouvelle génération) : il le reste", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(conflict(st(2, true, G2)));
    await t.reads[1]!.answer(limitedRead(30));
    expect(t.view()).toMatchObject({ status: "to-check", failure: LIMITED });
    t.store.choose(E1, true); // refusé ici
    expect(t.view().status).toBe("to-check");
    vi.advanceTimersByTime(30_000);
    t.store.choose(E1, false); // refusé par le serveur
    await t.reads[2]!.answer(limitedRead(30));
    expect(t.view().status).toBe("to-check");
    vi.advanceTimersByTime(30_000);
    t.store.choose(E1, false);
    await t.reads[3]!.answer({ kind: "state", state: st(2, true, G2) });
    // L'état est désormais connu, et rien n'est parti sous cette génération : un refus est certain.
    await t.sent[1]!.answer(limitedWrite(30));
    expect(t.view().status).toBe("not-saved");
  });

  it("nouvelle génération pendant une limite de lecture : aucune lecture automatique, ni alors ni à l'échéance", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.check(E2);
    await t.reads[1]!.answer(limitedRead(30));
    await t.sent[0]!.answer(conflict(st(2, true, G2)));
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect(t.reads).toHaveLength(2);
    expect(t.view()).toMatchObject({ status: "to-check", checking: false });
  });

  it("refus arrivé après l'abandon de l'attente : le délai compte quand même", async () => {
    const t = setup();
    t.store.choose(E1, true);
    vi.advanceTimersByTime(EVENT_INTEREST_TIMEOUT_MS);
    await t.flush();
    await t.reads[0]!.answer(limitedRead(30));
    t.store.choose(E1, true);
    expect(t.reads).toHaveLength(1);
  });

  it("un délai plus court reçu ensuite ne raccourcit pas l'attente en cours", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    t.store.choose(E2, true);
    await t.reads[1]!.answer({ kind: "state", state: st(3, false, G1, E2) });
    await t.sent[0]!.answer(limitedWrite(90));
    const until = t.store.limits().write;
    await t.sent[1]!.answer(limitedWrite(10));
    expect(t.store.limits().write).toBe(until);
  });

  it("429 sans délai lisible : aucun blocage inventé, aucune relance automatique", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(limitedWrite());
    expect(t.store.limits()).toEqual({ read: null, write: null });
    expect(t.view().failure).toEqual(LIMITED);
    vi.advanceTimersByTime(3_600_000);
    await t.flush();
    expect(requests(t)).toEqual([1, 1]);
    t.store.retry(E1);
    expect(t.sent).toHaveLength(2);
  });

  it("toutes les surfaces sont prévenues d'une nouvelle limite", async () => {
    const t = setup();
    const elsewhere = vi.fn();
    t.store.subscribe(E2, elsewhere);
    await t.start(true, st(5, false));
    const before = t.store.limits();
    expect(t.store.limits()).toBe(before);
    await t.sent[0]!.answer(limitedWrite(90));
    expect(elsewhere).toHaveBeenCalled();
    expect(t.store.limits()).not.toBe(before);
  });

  it("fin de session : la limite n'est pas conservée", async () => {
    const t = await writeLimited(90);
    t.store.close();
    expect(t.store.limits()).toEqual({ read: null, write: null });
  });
});

describe("fin de session", () => {
  it.each(["dispose", "superseded"] as const)("aucune requête, aucune réponse prise en compte (%s)", async (how) => {
    const t = setup();
    await t.start(true, st(5, false));
    if (how === "dispose") {
      t.store.close();
      await t.sent[0]!.answer(applied(st(6, true)));
    } else {
      await t.sent[0]!.answer({ kind: "superseded" });
    }
    expect(t.view().observed?.interested).toBe(false);
    t.store.retry(E1);
    t.store.choose(E1, false);
    t.store.check(E1);
    expect([t.reads.length, t.sent.length]).toEqual([1, 1]);
  });
});

describe("abonnement", () => {
  it("prévient l'abonné ; la vue ne change d'identité que si elle change", async () => {
    const t = setup();
    const listener = vi.fn();
    t.store.subscribe(E1, listener);
    const before = t.view();
    expect(t.view()).toBe(before);
    t.store.choose(E1, true);
    expect(listener).toHaveBeenCalled();
    expect(t.view()).not.toBe(before);
  });

  it("plus personne n'affiche l'événement : un avis tranché s'efface, un résultat inconnu reste", async () => {
    const t = setup();
    await t.start(true, st(5, false));
    await t.sent[0]!.answer(conflict(st(8, false)));
    t.unsubscribe();
    expect(t.view().status).toBe("idle");

    const u = setup();
    await u.start(true, st(5, false));
    await u.sent[0]!.answer(UNKNOWN);
    u.unsubscribe();
    expect(u.view().status).toBe("unknown");
  });
});
