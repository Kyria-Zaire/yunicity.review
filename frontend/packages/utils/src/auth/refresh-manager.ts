import { AuthError } from "./auth-errors";

export const DEFAULT_MAX_REFRESH_ATTEMPTS = 1;

/**
 * Limits concurrent refresh calls and prevents infinite refresh loops.
 *
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 (C4) : seul le refresh COURANT peut modifier `inFlight` et
 * `attempts`. `reset()` ouvre une nouvelle époque : un refresh plus ancien qui se termine
 * ensuite ne touche plus à rien, et la fonction de refresh peut le savoir (`isCurrent`) pour
 * renoncer à ses effets.
 */
export class RefreshManager {
  private inFlight: Promise<string> | null = null;
  private attempts = 0;
  private epoch = 0;

  constructor(private readonly maxAttempts: number = DEFAULT_MAX_REFRESH_ATTEMPTS) {}

  async refresh(refreshFn: (isCurrent: () => boolean) => Promise<string>): Promise<string> {
    if (this.inFlight) {
      return this.inFlight;
    }

    if (this.attempts >= this.maxAttempts) {
      throw new AuthError(
        "REFRESH_LIMIT",
        "Session expirée. Veuillez vous reconnecter.",
        401,
      );
    }

    this.attempts += 1;
    const epoch = this.epoch;
    const isCurrent = () => this.epoch === epoch;
    const promise: Promise<string> = refreshFn(isCurrent)
      .then((token) => {
        if (isCurrent()) {
          this.attempts = 0;
        }
        return token;
      })
      .finally(() => {
        if (this.inFlight === promise) {
          this.inFlight = null;
        }
      });
    this.inFlight = promise;

    return promise;
  }

  /**
   * Nouvelle tentative explicite (retour bfcache) : remet le compteur à zéro si aucun refresh
   * n'est en cours, pour obtenir une réponse réelle du serveur plutôt que la limite locale.
   */
  resetAttempts(): void {
    if (!this.inFlight) {
      this.attempts = 0;
    }
  }

  /** Refresh en cours (et sa vérification, pour un client protégé), ou `null`. */
  pending(): Promise<string> | null {
    return this.inFlight;
  }

  /** Nouvelle époque : les refresh antérieurs ne peuvent plus modifier l'état. */
  reset(): void {
    this.epoch += 1;
    this.attempts = 0;
    this.inFlight = null;
  }
}
