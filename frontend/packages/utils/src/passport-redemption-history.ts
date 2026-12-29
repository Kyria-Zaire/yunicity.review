import type { PassportRedemptionHistoryItem } from "@yunicity/types";

import { formatPassportMobileActivityDate } from "./passport-mobile-presenter";

/**
 * PASSPORT-HISTORY-REDEMPTIONS-01 — « Avantages utilisés » du Passport actif.
 *
 * Ces utilisations sont distinctes des tampons (« Activité récente ») : une ligne ne
 * porte ni tampon, ni gain, ni effet de progression. Une ligne dit « Utilisé », jamais
 * « Validé par le partenaire » : d'anciennes utilisations ont été enregistrées sans
 * validation partenaire (auto-consommation retirée le 05/11).
 */
export const PASSPORT_REDEMPTIONS_TITLE = "Avantages utilisés";
export const PASSPORT_REDEMPTIONS_SCOPE = "Avec votre Passport actif.";
export const PASSPORT_REDEMPTIONS_HELP =
  "Un avantage utilisé peut aussi vous valoir un tampon : ce sont deux choses distinctes.";
export const PASSPORT_REDEMPTIONS_LOADING = "Chargement de vos avantages utilisés…";
export const PASSPORT_REDEMPTIONS_EMPTY_TITLE = "Aucun avantage utilisé pour le moment.";
export const PASSPORT_REDEMPTIONS_EMPTY_BODY =
  "Présentez votre QR Passport chez un partenaire : l'avantage apparaît ici une fois enregistré.";
export const PASSPORT_REDEMPTIONS_EMPTY_CTA = "Voir les offres";
export const PASSPORT_REDEMPTIONS_ERROR = "Impossible de charger vos avantages utilisés.";
export const PASSPORT_REDEMPTIONS_RETRY = "Réessayer";
export const PASSPORT_REDEMPTIONS_USED = "Utilisé";
export const PASSPORT_REDEMPTIONS_DATE_UNKNOWN = "Date non disponible";
export const PASSPORT_REDEMPTIONS_LOAD_MORE = "Afficher plus";
export const PASSPORT_REDEMPTIONS_LOADING_MORE = "Chargement de la suite…";
export const PASSPORT_REDEMPTIONS_LOAD_MORE_ERROR = "Impossible de charger la suite.";

/** Taille d'une page côté web (le serveur accepte 1 à 50). */
export const PASSPORT_REDEMPTIONS_PAGE_SIZE = 10;

/** Même libellé de date qu'« Activité récente » ; aucune date inventée si elle manque. */
export function formatPassportRedemptionDate(redeemedAt: string | null, now = new Date()): string {
  if (!redeemedAt) {
    return PASSPORT_REDEMPTIONS_DATE_UNKNOWN;
  }
  return formatPassportMobileActivityDate(redeemedAt, now);
}

/**
 * Ajoute une page à la liste déjà affichée, dans l'ordre du serveur. Une ligne déjà
 * présente n'est pas dupliquée (une même utilisation n'apparaît qu'une fois).
 */
export function appendPassportRedemptionPage(
  current: readonly PassportRedemptionHistoryItem[],
  incoming: readonly PassportRedemptionHistoryItem[],
): PassportRedemptionHistoryItem[] {
  const seen = new Set(current.map((item) => item.id));
  const merged = [...current];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}
