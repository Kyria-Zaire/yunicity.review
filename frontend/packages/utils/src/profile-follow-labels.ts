/**
 * CITIZEN-FOLLOW-01 — libellés du suivi entre citoyens.
 *
 * Aucun libellé ne promet de contenu (« vous verrez ses publications ») ni de
 * notification : dans ce lot, suivre n'a pas d'effet au-delà de l'état du bouton.
 */
export const PROFILE_FOLLOW = "Suivre";
export const PROFILE_FOLLOWING = "Suivi";
export const PROFILE_FOLLOW_LOAD_ERROR = "Impossible de charger le suivi.";
export const PROFILE_FOLLOW_ACTION_ERROR = "Action impossible. Réessayez.";
export const PROFILE_FOLLOW_RATE_LIMITED = "Trop d'actions. Réessayez dans quelques minutes.";
export const PROFILE_FOLLOW_RETRY = "Réessayer";

/**
 * Nom accessible du bouton. Il COMMENCE par le texte visible (WCAG 2.5.3, « label in
 * name » : une commande vocale « Suivi » doit l'atteindre) puis précise l'action d'un clic.
 */
export function profileFollowActionLabel(following: boolean, displayName: string): string {
  return following
    ? `${PROFILE_FOLLOWING} — ne plus suivre ${displayName}`
    : `${PROFILE_FOLLOW} ${displayName}`;
}
