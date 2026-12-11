import { describe, expect, it } from "vitest";

import { isPassportOwnedBy, isProfileOwnedBy, isQrOfPassport } from "./passport-identity";

/*
 * PASSPORT-SESSION-ISOLATION-01 — protection A : contrôles d'identité purs.
 * Seules les réponses qui PORTENT un champ propriétaire sont contrôlables ; aucune fonction ne
 * qualifie une réponse sans propriétaire (`/me/passport`, badges, défis).
 */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";

describe("contrôles d'identité Passport", () => {
  it("profil : accepté seulement pour le citoyen attendu", () => {
    expect(isProfileOwnedBy({ user_id: A }, A)).toBe(true);
    expect(isProfileOwnedBy({ user_id: A }, B)).toBe(false);
  });

  it("Passport : accepté seulement pour le citoyen attendu", () => {
    expect(isPassportOwnedBy({ user_id: B }, B)).toBe(true);
    expect(isPassportOwnedBy({ user_id: A }, B)).toBe(false);
  });

  it("sans citoyen attendu ou identifiant vide : jamais accepté", () => {
    expect(isProfileOwnedBy({ user_id: A }, null)).toBe(false);
    expect(isPassportOwnedBy({ user_id: A }, null)).toBe(false);
    expect(isPassportOwnedBy({ user_id: "" }, "")).toBe(false);
    expect(isProfileOwnedBy({ user_id: "" }, "")).toBe(false);
  });

  it("QR : concordance du numéro de Passport, jamais sur un numéro vide", () => {
    expect(isQrOfPassport({ passport_number: "REI-B" }, { passport_number: "REI-B" })).toBe(true);
    expect(isQrOfPassport({ passport_number: "REI-A" }, { passport_number: "REI-B" })).toBe(false);
    expect(isQrOfPassport({ passport_number: "" }, { passport_number: "" })).toBe(false);
  });
});
