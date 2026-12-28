import { describe, expect, it } from "vitest";

import { buildPassportDesktopNextSteps } from "./passport-desktop-presenter";

type Input = Parameters<typeof buildPassportDesktopNextSteps>[0];

function doneById(input: Input) {
  return Object.fromEntries(buildPassportDesktopNextSteps(input).map((step) => [step.id, step.done]));
}

const KNOWN: Input = { stampsCount: 2, eventsJoinedCount: 0, redemptionsCount: 2 };

/** PASSPORT-STAMPS-STATES-01 — « Découvrir un lieu partenaire » neutre si tampons inconnus. */
describe("buildPassportDesktopNextSteps — tampons", () => {
  // Protège un comportement déjà correct (lot PASSPORT-STAMPS-STATES-01).
  it("tampons inconnus (null) : « découvrir un lieu » neutre", () => {
    expect(doneById({ ...KNOWN, stampsCount: null }).discover_place).toBeNull();
  });

  it("zéro tampon connu : « à faire » ; au moins un : « validé »", () => {
    expect(doneById({ ...KNOWN, stampsCount: 0 }).discover_place).toBe(false);
    expect(doneById({ ...KNOWN, stampsCount: 2 }).discover_place).toBe(true);
  });
});

/** PASSPORT-NEXT-STEPS-TRUTH-01 — aucune étape ne vaut « à faire » sans donnée connue. */
describe("buildPassportDesktopNextSteps — participation et utilisation d'offre", () => {
  // Reproduit le défaut : l'ancien contrat ne connaissait pas l'inconnu (0 par défaut).
  it("participation inconnue (null) : « participer » neutre", () => {
    expect(doneById({ ...KNOWN, eventsJoinedCount: null }).join_event).toBeNull();
  });

  // Reproduit le défaut : `passportMe` absent donnait `?? 0`, donc « à faire ».
  it("utilisations inconnues (null) : « utiliser une offre » neutre", () => {
    expect(doneById({ ...KNOWN, redemptionsCount: null }).use_offer).toBeNull();
  });

  // Protège : réponse réussie à 0 = « à faire », compteur positif = « validé ».
  it("compteur d'utilisations connu : 0 → « à faire », 3 → « validé »", () => {
    expect(doneById({ ...KNOWN, redemptionsCount: 0 }).use_offer).toBe(false);
    expect(doneById({ ...KNOWN, redemptionsCount: 3 }).use_offer).toBe(true);
  });

  // Contrat générique (aucune source fiable aujourd'hui pour la participation).
  it("participation connue : 0 → « à faire », 1 → « validé »", () => {
    expect(doneById({ ...KNOWN, eventsJoinedCount: 0 }).join_event).toBe(false);
    expect(doneById({ ...KNOWN, eventsJoinedCount: 1 }).join_event).toBe(true);
  });

  it("les trois données inconnues : trois étapes neutres", () => {
    expect(doneById({ stampsCount: null, eventsJoinedCount: null, redemptionsCount: null })).toEqual({
      discover_place: null,
      join_event: null,
      use_offer: null,
    });
  });
});
