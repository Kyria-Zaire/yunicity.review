import type { EventInterestState } from "@yunicity/types";
import type {
  EventInterestCommandResult,
  EventInterestFailure,
  EventInterestReadResult,
  EventInterestSession,
} from "@yunicity/utils";

/** Au-delà, l'écran cesse d'attendre. La requête, elle, peut encore aboutir au serveur. */
export const EVENT_INTEREST_TIMEOUT_MS = 10_000;

export type EventInterestStatus =
  | "idle"
  | "pending"
  /** Résultat inconnu : la commande a pu être appliquée, ou peut encore l'être. */
  | "unknown"
  /** Contexte invalidé (nouvelle génération) : plus aucune commande, état à relire. */
  | "to-check"
  /** Le serveur a un autre état que celui demandé : à la personne de choisir. */
  | "conflict"
  /** Certain : rien n'a été écrit. */
  | "not-saved";

/** Chaque opération a son quota, propre au compte : ajout et retrait partagent `write` (D9). */
type Operation = "read" | "write";

/** Échéance de l'attente demandée par le serveur, sur l'horloge `performance.now()`. */
export type EventInterestLimits = Readonly<Record<Operation, number | null>>;

export const NO_LIMITS: EventInterestLimits = { read: null, write: null };

export type EventInterestRefusal = {
  status: number;
  code: string;
  /** Échéance avant laquelle l'opération refusée ne repart pas. Absente si aucun délai n'est connu. */
  retryAt?: number;
};

export type EventInterestView = {
  status: EventInterestStatus;
  /** Dernier état reçu du serveur ; `null` : s'en tenir à celui de la page. */
  observed: { interested: boolean; interestCount: number } | null;
  /** Horloge du registre à la réception de `observed`. */
  observedAt: number;
  /** Dernier état demandé, tant qu'un avis s'y rapporte. */
  wanted: boolean | null;
  checking: boolean;
  /** Une vérification a répondu sans pouvoir trancher. */
  checked: boolean;
  failure: EventInterestRefusal | null;
  /** Augmente à chaque issue tranchée par une réponse du serveur. */
  settled: number;
};

export const INITIAL_VIEW: EventInterestView = {
  status: "idle",
  observed: null,
  observedAt: 0,
  wanted: null,
  checking: false,
  checked: false,
  failure: null,
  settled: 0,
};

type Command = {
  wanted: boolean;
  /** Lues au serveur, puis conservées telles quelles pour toute relance. */
  basis: { revision: number; generation: string } | null;
  attempts: number;
  /** Un envoi antérieur a pu aboutir, ou l'état était déjà à vérifier : un refus ne tranche pas. */
  doubtful: boolean;
};

type Entry = {
  view: EventInterestView;
  known: EventInterestState | null;
  /** Dernière intention, tant qu'aucun `200` ni `409` ne l'a tranchée. */
  command: Command | null;
  /** Identifie la vérification en cours ; tout nouveau geste la périme. */
  check: symbol | null;
  listeners: Set<() => void>;
};

const TIMED_OUT = Symbol("timed-out");

async function withinTimeout<T>(promise: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), EVENT_INTEREST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const TIMEOUT_FAILURE: EventInterestRefusal = { status: 0, code: "TIMEOUT" };

/** Refus prononcé ici, à l'identique de celui du serveur. */
const LIMITED: EventInterestFailure = { status: 429, code: "RATE_LIMITED" };

/**
 * Intentions d'intérêt d'UNE session, partagées par toutes les surfaces (PRD-EVENT-INTEREST-01).
 *
 * - Une seule intention courante par événement : le dernier geste.
 * - Une commande garde sa révision et sa génération d'origine. Seul un geste la relance.
 * - Aucune commande n'est créée par une réponse. Seule une nouvelle génération déclenche une
 *   lecture automatique, une fois.
 * - Un `429` suspend l'opération concernée pour TOUS les événements du compte, jusqu'à l'échéance
 *   annoncée. Un geste prématuré est refusé ici, sans requête ; l'échéance n'envoie rien.
 * - Rien n'est conservé hors mémoire ; le registre se ferme avec la session.
 */
export class EventInterestStore {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  private tick = 0;
  private generation: string | null = null;
  /** Change avec la génération : toute réponse à une requête antérieure est ignorée. */
  private context = 0;
  private limited: EventInterestLimits = NO_LIMITS;

  constructor(private readonly session: Pick<EventInterestSession, "read" | "send">) {}

  clock(): number {
    return this.tick;
  }

  view(eventId: string): EventInterestView {
    return this.entries.get(eventId)?.view ?? INITIAL_VIEW;
  }

  limits(): EventInterestLimits {
    return this.limited;
  }

  subscribe(eventId: string, listener: () => void): () => void {
    const entry = this.entry(eventId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      const { status } = entry.view;
      if (entry.listeners.size === 0 && (status === "conflict" || status === "not-saved")) {
        entry.command = null;
        entry.view = { ...entry.view, status: "idle", wanted: null, failure: null };
      }
    };
  }

  open(): void {
    this.closed = false;
  }

  close(): void {
    this.closed = true;
    this.limited = NO_LIMITS;
  }

  /**
   * Geste de la personne : l'état VOULU. `fromObserved` : elle a sous les yeux un état reçu ici,
   * dont la révision est donc connue ; sinon on lit d'abord.
   */
  choose(eventId: string, wanted: boolean, { fromObserved = false } = {}): void {
    if (this.closed) return;
    const entry = this.entry(eventId);
    const previous = entry.command;
    if (previous?.wanted === wanted) {
      if (entry.view.status === "pending") return;
      if (previous.basis) {
        void this.transmit(eventId, entry, previous);
        return;
      }
    }
    // Changement d'avis : même révision, même si l'état affiché semble déjà le bon. C'est ce qui
    // rend la commande précédente inapplicable si elle est encore en route.
    const known = fromObserved ? entry.known : null;
    const command: Command = {
      wanted,
      basis: previous?.basis ?? (known && { revision: known.revision, generation: known.generation }),
      attempts: 0,
      doubtful: previous ? previous.doubtful || previous.attempts > 0 : entry.view.status === "to-check",
    };
    entry.command = command;
    void (command.basis ? this.transmit(eventId, entry, command) : this.readThenTransmit(eventId, entry, command));
  }

  /** Relance manuelle, strictement identique, de l'intention courante. */
  retry(eventId: string): void {
    const command = this.entries.get(eventId)?.command;
    if (command) this.choose(eventId, command.wanted);
  }

  /** « Vérifier l'état » : une lecture, jamais une écriture. */
  check(eventId: string): void {
    if (this.closed) return;
    const entry = this.entry(eventId);
    if (entry.check || entry.view.status === "pending") return;
    void this.verify(eventId, entry);
  }

  /** Fin de l'attente en cours pour ces opérations, la plus lointaine ; `null` : rien n'empêche l'envoi. */
  private suspendedUntil(...operations: Operation[]): number | null {
    const until = Math.max(...operations.map((operation) => this.limited[operation] ?? 0));
    return until > performance.now() ? until : null;
  }

  /** Le quota est celui du compte : le délai compte même si la réponse n'intéresse plus personne. */
  private noteLimit<T extends EventInterestReadResult | EventInterestCommandResult>(operation: Operation, result: T): T {
    if (this.closed || !("retryAfterSeconds" in result) || result.retryAfterSeconds === undefined) return result;
    const until = performance.now() + result.retryAfterSeconds * 1000;
    if (until > (this.limited[operation] ?? 0)) {
      this.limited = { ...this.limited, [operation]: until };
      for (const entry of this.entries.values()) for (const listener of entry.listeners) listener();
    }
    return result;
  }

  private async read(eventId: string): Promise<EventInterestReadResult> {
    return this.noteLimit("read", await this.session.read(eventId));
  }

  private refusal({ status, code }: EventInterestFailure, ...operations: Operation[]): EventInterestRefusal {
    const retryAt = status === 429 ? this.suspendedUntil(...operations) : null;
    return retryAt === null ? { status, code } : { status, code, retryAt };
  }

  /** Rien n'a été écrit par ce geste. Il ne tranche pas pour autant ce qui était déjà incertain. */
  private refuse(entry: Entry, command: Command, failure: EventInterestRefusal): void {
    const uncertain = command.basis ? "unknown" : "to-check";
    this.update(entry, { status: command.doubtful ? uncertain : "not-saved", wanted: command.wanted, failure });
  }

  private async readThenTransmit(eventId: string, entry: Entry, command: Command): Promise<void> {
    if (this.suspendedUntil("read", "write") !== null) {
      this.refuse(entry, command, this.refusal(LIMITED, "read", "write"));
      return;
    }
    this.begin(entry, command);
    const context = this.context;
    const result = await withinTimeout(this.read(eventId));
    if (this.closed || context !== this.context) return;
    if (result === TIMED_OUT || result.kind === "failed") {
      if (entry.command !== command) return;
      this.refuse(entry, command, result === TIMED_OUT ? TIMEOUT_FAILURE : this.refusal(result, "read", "write"));
      return;
    }
    if (result.kind === "superseded") {
      this.close();
      return;
    }
    if (!this.observe(eventId, entry, result.state) || entry.command !== command) return;
    const { revision, generation } = entry.known ?? result.state;
    command.basis = { revision, generation };
    // État lu, et rien n'a encore été envoyé sur cette base : plus rien d'incertain.
    command.doubtful = false;
    await this.transmit(eventId, entry, command);
  }

  private async transmit(eventId: string, entry: Entry, command: Command): Promise<void> {
    if (!command.basis) return;
    if (this.suspendedUntil("write") !== null) {
      this.refuse(entry, command, this.refusal(LIMITED, "write"));
      return;
    }
    this.begin(entry, command);
    command.attempts += 1;
    const attempt = command.attempts;
    const context = this.context;
    const isLatest = () => entry.command === command && command.attempts === attempt;

    const answer = this.session
      .send({ eventId, interested: command.wanted, ...command.basis })
      .then((sent) => this.noteLimit("write", sent));
    if ((await withinTimeout(answer)) === TIMED_OUT) {
      if (this.closed || context !== this.context) return;
      if (isLatest()) {
        command.doubtful = true;
        this.update(entry, { status: "unknown", failure: TIMEOUT_FAILURE });
      }
    }
    const result = await answer;
    if (this.closed || context !== this.context) return;
    switch (result.kind) {
      case "superseded":
        this.close();
        return;
      case "applied":
      case "conflict":
        // Tranche la commande, quel que soit l'envoi qui a répondu : sa révision est dépassée.
        // Pour une commande remplacée, ce n'est qu'un état observé.
        if (this.observe(eventId, entry, result.state) && entry.command === command) {
          this.settle(entry, command.wanted);
        }
        return;
      case "not-written":
        if (isLatest()) this.refuse(entry, command, this.refusal(result, "write"));
        return;
      case "unknown":
        command.doubtful = true;
        if (isLatest()) this.update(entry, { status: "unknown" });
    }
  }

  private async verify(eventId: string, entry: Entry): Promise<void> {
    if (this.suspendedUntil("read") !== null) {
      this.update(entry, { checked: false, failure: this.refusal(LIMITED, "read") });
      return;
    }
    const check = Symbol("check");
    entry.check = check;
    this.update(entry, { checking: true });
    const context = this.context;
    const result = await withinTimeout(this.read(eventId));
    if (this.closed || context !== this.context) return;
    const stillAsked = entry.check === check;
    if (stillAsked) {
      entry.check = null;
      this.update(entry, { checking: false });
    }
    if (result === TIMED_OUT || result.kind === "failed") {
      if (stillAsked) {
        this.update(entry, {
          checked: false,
          failure: result === TIMED_OUT ? TIMEOUT_FAILURE : this.refusal(result, "read"),
        });
      }
      return;
    }
    if (result.kind === "superseded") {
      this.close();
      return;
    }
    if (!this.observe(eventId, entry, result.state) || !stillAsked) return;
    const basis = entry.command?.basis;
    if (basis && entry.known && entry.known.revision <= basis.revision) {
      // La commande peut encore arriver : cette lecture informe, elle ne tranche pas.
      this.update(entry, { checked: true, failure: null });
      return;
    }
    this.settle(entry, entry.view.wanted);
  }

  /** Rend `false` si la réponse a révélé une autre génération : l'ancien contexte est abandonné. */
  private observe(eventId: string, entry: Entry, state: EventInterestState): boolean {
    if (this.generation !== null && state.generation !== this.generation) {
      this.invalidateContext();
      void this.verify(eventId, entry);
      return false;
    }
    this.generation = state.generation;
    if (entry.known && state.revision < entry.known.revision) return true;
    entry.known = state;
    this.tick += 1;
    this.update(entry, {
      observed: { interested: state.interested, interestCount: state.interest_count },
      observedAt: this.tick,
    });
    return true;
  }

  private invalidateContext(): void {
    this.context += 1;
    this.generation = null;
    for (const entry of this.entries.values()) {
      if (!entry.known && !entry.command) continue;
      entry.known = null;
      entry.command = null;
      entry.check = null;
      this.update(entry, { status: "to-check", checking: false, checked: false, failure: null });
    }
  }

  private begin(entry: Entry, command: Command): void {
    entry.check = null;
    this.update(entry, { status: "pending", wanted: command.wanted, checking: false, checked: false, failure: null });
  }

  private settle(entry: Entry, wanted: boolean | null): void {
    entry.command = null;
    const asWanted = wanted === null || entry.known?.interested === wanted;
    this.update(entry, {
      status: asWanted ? "idle" : "conflict",
      wanted: asWanted ? null : wanted,
      checked: false,
      failure: null,
      settled: entry.view.settled + 1,
    });
  }

  private entry(eventId: string): Entry {
    let entry = this.entries.get(eventId);
    if (!entry) {
      entry = { view: INITIAL_VIEW, known: null, command: null, check: null, listeners: new Set() };
      this.entries.set(eventId, entry);
    }
    return entry;
  }

  private update(entry: Entry, patch: Partial<EventInterestView>): void {
    entry.view = { ...entry.view, ...patch };
    for (const listener of entry.listeners) listener();
  }
}
