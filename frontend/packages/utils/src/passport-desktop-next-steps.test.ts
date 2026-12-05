import { describe, expect, it } from "vitest";

import { buildPassportDesktopNextSteps } from "./passport-desktop-presenter";

/** PASSPORT-STAMPS-STATES-01 — « Découvrir un lieu partenaire » neutre si tampons inconnus. */
function doneById(stampsCount: number | null) {
  const steps = buildPassportDesktopNextSteps({ stampsCount, savedEventsCount: 0, redemptionsCount: 2 });
  return Object.fromEntries(steps.map((step) => [step.id, step.done]));
}

describe("buildPassportDesktopNextSteps — tampons inconnus", () => {
  it("tampons inconnus (null) : étape « découvrir un lieu » neutre, autres étapes inchangées", () => {
    expect(doneById(null)).toEqual({ discover_place: null, join_event: false, use_offer: true });
  });

  it("zéro tampon connu : « à faire »", () => {
    expect(doneById(0).discover_place).toBe(false);
  });

  it("au moins un tampon : « validé »", () => {
    expect(doneById(2).discover_place).toBe(true);
  });
});
