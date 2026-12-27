import type { EventInterest } from "@/hooks/use-event-interest";

/** Micro-copie des issues d'une demande d'intérêt (PRD-EVENT-INTEREST-01, §5.1). */
export const EVENT_INTEREST_CHECK = "Vérifier l’état";
export const EVENT_INTEREST_CHECKING = "Vérification…";
export const EVENT_INTEREST_RETRY = "Réessayer";
export const EVENT_INTEREST_CHANGE_MIND = "J’ai changé d’avis";

export const EVENT_INTEREST_NEXT_ATTEMPT = "Nouvel essai possible dans";
export const EVENT_INTEREST_NEXT_CHECK = "Vérification possible dans";
export const EVENT_INTEREST_WAIT_OVER = "Vous pouvez réessayer.";

/** `RATE_LIMITED` quand le délai est connu : il est affiché à la suite. */
const RATE_LIMITED_WITH_DELAY = "Trop de demandes en peu de temps.";

const FAILURE_MESSAGES: Record<string, string> = {
  SIGN_IN_REQUIRED: "Connectez-vous pour enregistrer cet événement.",
  RATE_LIMITED: "Trop de demandes en peu de temps. Réessayez plus tard.",
  EVENT_INTEREST_NOT_ENABLED: "Cette action n’est pas disponible pour le moment.",
  EVENT_INTEREST_LIMITER_UNAVAILABLE: "Cette action n’est pas disponible pour le moment.",
  EVENT_NOT_FOUND: "Cet événement n’est plus disponible.",
  EVENT_CANCELLED: "Cet événement a été annulé.",
  EVENT_ENDED: "Cet événement est terminé.",
  ACCOUNT_SUSPENDED: "Votre compte ne permet pas cette action.",
  ACCOUNT_PENDING_DELETION: "Votre compte ne permet pas cette action.",
};

export function eventInterestFailureReason(failure: EventInterest["failure"]): string | undefined {
  if (!failure) return undefined;
  if (failure.code === "RATE_LIMITED" && failure.retryAt !== undefined) return RATE_LIMITED_WITH_DELAY;
  return FAILURE_MESSAGES[failure.code];
}

/** Échéances à afficher selon l'issue : `attempt` pour un nouvel essai, `check` pour une vérification. */
export function eventInterestDeadlines({
  status,
  failure,
  limits,
}: Pick<EventInterest, "status" | "failure" | "limits">): { attempt: number | null; check: number | null } {
  const refused = failure?.retryAt ?? null;
  switch (status) {
    case "not-saved":
      return { attempt: refused, check: null };
    case "unknown":
      return { attempt: limits.write, check: limits.read };
    case "to-check":
      return { attempt: refused === limits.read ? null : refused, check: limits.read };
    default:
      return { attempt: null, check: null };
  }
}

/** « 4 min 12 s », « 4 min », « 12 s » ; arrondi à la seconde supérieure. */
export function formatEventInterestWait(milliseconds: number): string {
  const total = Math.ceil(milliseconds / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return [minutes > 0 && `${minutes} min`, (seconds > 0 || minutes === 0) && `${seconds} s`].filter(Boolean).join(" ");
}

const savedState = (interested: boolean) =>
  interested ? "cet événement est enregistré" : "cet événement n’est pas enregistré";

export function eventInterestMessage(
  interest: Pick<EventInterest, "status" | "interested" | "wanted" | "checked" | "failure">,
): string | null {
  const reason = eventInterestFailureReason(interest.failure);
  switch (interest.status) {
    case "idle":
    case "pending":
      return null;
    case "not-saved":
      return reason ?? "Votre choix n’a pas été enregistré. Réessayez.";
    case "conflict":
      return `Votre choix n’a pas été appliqué, car l’état a changé entre-temps. À présent, ${savedState(interest.interested)}.`;
    case "to-check":
      return ["Votre choix est à vérifier.", reason].filter(Boolean).join(" ");
    case "unknown":
      return interest.checked
        ? `Au dernier contrôle, ${savedState(interest.interested)}. Votre demande peut encore arriver.`
        : ["Nous n’avons pas reçu de confirmation : votre choix est à vérifier.", reason].filter(Boolean).join(" ");
  }
}
