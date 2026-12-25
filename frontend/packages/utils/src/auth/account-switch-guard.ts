import {
  isSessionGuardError,
  isSessionSupersededError,
  sessionExpiredError,
  sessionGuardError,
  sessionSupersededError,
  type SessionGuardErrorCode,
} from "./auth-errors";

/** Changement de compte détecté après un refresh (aucune donnée personnelle hors identifiants). */
export interface AccountTransition {
  previousUserId: string;
  nextUserId: string;
}

export type IdentityDecision = "established" | "same" | "changed";

/** Issue de la suspension bfcache pour les requêtes retenues. */
type SuspensionOutcome = "resume" | "fail";

/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — état de la barrière de session d'un `AuthClient` protégé
 * (cadrage §8) :
 * - référence d'identité de l'onglet (K3) ;
 * - verrou après changement de compte ou vérification impossible (§2.4, §2.5) ;
 * - suspension pendant la mise en bfcache (D-B6), avec l'état « session ou non » FIGÉ au
 *   moment de la suspension (E2) et un identifiant renouvelé à CHAQUE `pagehide` : une
 *   restauration ne libère que la suspension qu'elle a capturée ;
 * - fermeture pendant `/logout` : toute opération authentifiée échoue sans envoi ;
 * - notification unique par verrou (§2.6).
 *
 * Ne fait aucun appel réseau : `AuthClient` orchestre (et porte la génération de session),
 * ce module décide.
 */
export class AccountSwitchGuard {
  private referenceUserId: string | null = null;
  private lockCode: SessionGuardErrorCode | null = null;
  private closing = false;
  private suspensionCounter = 0;
  private suspension: {
    id: number;
    promise: Promise<SuspensionOutcome>;
    release: (outcome: SuspensionOutcome) => void;
    hadSession: boolean;
  } | null = null;

  /** Connexion ou inscription explicite : nouvelle référence, verrou, fermeture et suspension levés. */
  adoptExplicitSession(userId: string): void {
    this.referenceUserId = userId;
    this.lockCode = null;
    this.closing = false;
    this.releaseSuspension("resume");
  }

  /** `clearSession` (déconnexion, 401 final, refresh refusé) : plus aucune référence. */
  reset(): void {
    this.referenceUserId = null;
    this.lockCode = null;
    this.closing = false;
    this.releaseSuspension("resume");
  }

  /** Déconnexion commencée (`/logout` en attente) : plus aucune opération authentifiée. */
  beginClosing(): void {
    this.closing = true;
  }

  /** Compare le compte vérifié à la référence ; l'établit si l'onglet n'en avait pas. */
  decide(verifiedUserId: string): IdentityDecision {
    if (this.referenceUserId === null) {
      this.referenceUserId = verifiedUserId;
      return "established";
    }
    return this.referenceUserId === verifiedUserId ? "same" : "changed";
  }

  get reference(): string | null {
    return this.referenceUserId;
  }

  /** E2 : l'onglet avait-il une session vérifiée au moment de la suspension ? */
  get hadSessionAtSuspension(): boolean {
    return this.suspension?.hadSession ?? this.referenceUserId !== null;
  }

  /** Identifiant de la suspension en cours (renouvelé à chaque `pagehide`), ou `null`. */
  get suspensionId(): number | null {
    return this.suspension?.id ?? null;
  }

  /**
   * Verrouille le client. Retourne `true` au premier verrou seulement (notification unique).
   * Réveille les requêtes suspendues : elles constatent le verrou et échouent sans envoi.
   */
  lock(code: SessionGuardErrorCode): boolean {
    const first = this.lockCode === null;
    if (first) {
      this.lockCode = code;
    }
    this.releaseSuspension("resume");
    return first;
  }

  /** Verrou → erreur de la barrière ; fermeture (`/logout` en attente) → session remplacée. */
  throwIfLocked(): void {
    if (this.lockCode !== null) {
      throw sessionGuardError(this.lockCode);
    }
    if (this.closing) {
      throw sessionSupersededError();
    }
  }

  /**
   * Appelé de façon SYNCHRONE au `pagehide` persisté. Si une suspension est déjà en cours
   * (restauration précédente pas encore conclue), ses requêtes restent retenues mais elle
   * change d'identifiant : l'ancienne restauration ne pourra plus la libérer.
   */
  suspend(): void {
    this.suspensionCounter += 1;
    const hasSessionNow = this.referenceUserId !== null;
    if (this.suspension) {
      this.suspension.id = this.suspensionCounter;
      this.suspension.hadSession = this.suspension.hadSession || hasSessionNow;
      return;
    }
    let release: (outcome: SuspensionOutcome) => void = () => undefined;
    const promise = new Promise<SuspensionOutcome>((resolve) => {
      release = resolve;
    });
    this.suspension = { id: this.suspensionCounter, promise, release, hadSession: hasSessionNow };
  }

  /** Restauration vérifiée « même compte » de LA suspension capturée : requêtes libérées. */
  resume(expectedId: number | null): void {
    if (this.suspension && this.suspension.id === expectedId) {
      this.releaseSuspension("resume");
    }
  }

  /** E1 / E2 : absence de session confirmée — les requêtes retenues échouent sans partir. */
  failSuspended(expectedId: number | null): void {
    if (this.suspension && this.suspension.id === expectedId) {
      this.releaseSuspension("fail");
    }
  }

  /**
   * Barrière (§8.3). E1 : si le refresh attendu échoue (refus, réseau, réponse invalide), la
   * requête retenue échoue SANS PARTIR — aucun basculement vers un appel anonyme. Les erreurs
   * de la barrière et « session remplacée » sont propagées telles quelles. La génération de
   * session de l'appelant est revérifiée par `AuthClient` après cette attente.
   */
  async waitUntilUsable(pendingRefresh: () => Promise<unknown> | null): Promise<void> {
    for (;;) {
      this.throwIfLocked();
      const suspension = this.suspension;
      if (suspension) {
        if ((await suspension.promise) === "fail") {
          throw sessionExpiredError();
        }
        continue;
      }
      const refresh = pendingRefresh();
      if (!refresh) {
        return;
      }
      try {
        await refresh;
      } catch (error) {
        if (isSessionGuardError(error) || isSessionSupersededError(error)) {
          throw error;
        }
        throw sessionExpiredError();
      }
    }
  }

  private releaseSuspension(outcome: SuspensionOutcome): void {
    const suspension = this.suspension;
    this.suspension = null;
    suspension?.release(outcome);
  }
}
