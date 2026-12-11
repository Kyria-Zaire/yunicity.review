import type { PassportMe, PassportQr, ProfileMe } from "@yunicity/types";

/*
 * PASSPORT-SESSION-ISOLATION-01 — protection A : contrôles d'identité des réponses Passport.
 *
 * Le contenu d'une réponse dépend du JETON envoyé, pas de l'utilisateur affiché : après un refresh
 * qui change de compte, les deux divergent (H7). Ces contrôles ne portent que sur les réponses qui
 * ont un champ propriétaire (`/profile/me`, ancien `/passport/me`) et, pour le QR, sur sa
 * concordance avec un Passport dont le propriétaire a été vérifié.
 *
 * `/me/passport`, badges et défis n'ont AUCUN champ propriétaire : rien ici ne les qualifie ;
 * ils ne doivent jamais être présentés comme vérifiés.
 */

/** Message fixe : réponse d'un autre compte détectée (aucun détail serveur, aucune donnée). */
export const PASSPORT_IDENTITY_MISMATCH_MESSAGE =
  "Votre session a changé. Rechargez la page pour afficher votre Passport.";

/** Message fixe : QR non affiché faute de Passport vérifié correspondant. */
export const PASSPORT_QR_UNVERIFIED_MESSAGE = "QR indisponible pour le moment.";

function isSameId(actual: string, expected: string | null): boolean {
  return expected !== null && expected !== "" && actual === expected;
}

/** Le profil appartient-il au citoyen attendu ? */
export function isProfileOwnedBy(profile: Pick<ProfileMe, "user_id">, userId: string | null): boolean {
  return isSameId(profile.user_id, userId);
}

/** Le Passport (ancienne route `/passport/me`) appartient-il au citoyen attendu ? */
export function isPassportOwnedBy(passport: Pick<PassportMe, "user_id">, userId: string | null): boolean {
  return isSameId(passport.user_id, userId);
}

/**
 * Le QR désigne-t-il ce Passport ? Concordance du numéro seulement : à n'utiliser qu'avec un
 * Passport dont le propriétaire a été vérifié. La charge `qr_payload` reste opaque côté client.
 */
export function isQrOfPassport(
  qr: Pick<PassportQr, "passport_number">,
  passport: Pick<PassportMe, "passport_number">,
): boolean {
  return qr.passport_number !== "" && qr.passport_number === passport.passport_number;
}
