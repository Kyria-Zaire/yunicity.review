import { describe, expect, it } from "vitest";

import {
  TURNSTILE_SCRIPT_URL,
  TURNSTILE_TEST_SITE_KEY_ALWAYS_PASSES,
  isRegistrationFormUsable,
  parseRegistrationStatus,
  shouldRenderTurnstile,
} from "./registration-status";

const OUVERT_PUBLIC = {
  open: true,
  mode: "public",
  temporarily_unavailable: false,
  turnstile_required: true,
  turnstile_site_key: TURNSTILE_TEST_SITE_KEY_ALWAYS_PASSES,
  closes_at: null,
};

describe("parseRegistrationStatus", () => {
  it("lit une réponse complète du backend", () => {
    const statut = parseRegistrationStatus({
      open: true,
      mode: "public",
      temporarily_unavailable: false,
      turnstile_required: true,
      turnstile_site_key: "0x000site",
      closes_at: null,
    });

    expect(statut).toEqual({
      open: true,
      mode: "public",
      temporarily_unavailable: false,
      turnstile_required: true,
      turnstile_site_key: "0x000site",
      closes_at: null,
    });
  });

  it("rejette une réponse partielle", () => {
    expect(parseRegistrationStatus({ open: true })).toBeNull();
  });

  it("rejette une réponse sans état exploitable", () => {
    expect(parseRegistrationStatus(null)).toBeNull();
    expect(parseRegistrationStatus("ouvert")).toBeNull();
    expect(parseRegistrationStatus({ mode: "public" })).toBeNull();
  });

  it("rejette les modes et types hors contrat", () => {
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, mode: "unknown" })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, temporarily_unavailable: "false" })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, turnstile_required: 1 })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, turnstile_site_key: "" })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, turnstile_required: false })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, mode: "closed" })).toBeNull();
    expect(parseRegistrationStatus({ ...OUVERT_PUBLIC, temporarily_unavailable: true })).toBeNull();
  });
});

describe("shouldRenderTurnstile", () => {
  it("monte le widget quand il est exigé et que la clé est fournie", () => {
    expect(
      shouldRenderTurnstile({
        open: true,
        temporarily_unavailable: false,
        mode: "public",
        turnstile_required: true,
        turnstile_site_key: "0x000site",
        closes_at: null,
      }),
    ).toBe(true);
  });

  it("ne l'exige pas sans site key, pour ne pas bloquer le formulaire", () => {
    expect(
      shouldRenderTurnstile({
        open: true,
        temporarily_unavailable: false,
        mode: "public",
        turnstile_required: true,
        turnstile_site_key: null,
        closes_at: null,
      }),
    ).toBe(false);
  });

  it("ne le monte pas quand le mode ne l'exige pas", () => {
    expect(
      shouldRenderTurnstile({
        open: true,
        temporarily_unavailable: false,
        mode: "pilot",
        turnstile_required: false,
        turnstile_site_key: "0x000site",
        closes_at: null,
      }),
    ).toBe(false);
  });
});

describe("isRegistrationFormUsable", () => {
  it("accepte un mode PUBLIC complètement configuré", () => {
    expect(isRegistrationFormUsable(OUVERT_PUBLIC)).toBe(true);
  });

  it("refuse quand le backend se déclare temporairement indisponible", () => {
    expect(
      isRegistrationFormUsable({ ...OUVERT_PUBLIC, temporarily_unavailable: true }),
    ).toBe(false);
  });

  it("refuse un PUBLIC sans site key plutôt que de désactiver Turnstile", () => {
    // Le piège à éviter : traiter l'absence de clé comme « pas de verification ».
    expect(
      isRegistrationFormUsable({ ...OUVERT_PUBLIC, turnstile_site_key: null }),
    ).toBe(false);
  });

  it("accepte un PILOT sans Turnstile", () => {
    expect(
      isRegistrationFormUsable({
        ...OUVERT_PUBLIC,
        mode: "pilot",
        turnstile_required: false,
        turnstile_site_key: null,
      }),
    ).toBe(true);
  });

  it("refuse quand les inscriptions sont fermées", () => {
    expect(isRegistrationFormUsable({ ...OUVERT_PUBLIC, open: false })).toBe(false);
  });
});

describe("clés et script Turnstile", () => {
  it("n'expose que des clés de test officielles, jamais une vraie", () => {
    // Les clés de test Cloudflare commencent par 1x / 2x / 3x. Une vraie site
    // key commence par 0x : sa presence ici signalerait une fuite.
    expect(TURNSTILE_TEST_SITE_KEY_ALWAYS_PASSES.startsWith("1x")).toBe(true);
    expect(TURNSTILE_TEST_SITE_KEY_ALWAYS_PASSES.startsWith("0x")).toBe(false);
  });

  it("charge le script depuis le seul hôte officiel", () => {
    expect(TURNSTILE_SCRIPT_URL.startsWith("https://challenges.cloudflare.com/")).toBe(true);
    expect(TURNSTILE_SCRIPT_URL).toContain("render=explicit");
  });
});

describe("pilote sans échéance et mode inconnu (REGISTRATION-REOPEN-01)", () => {
  const SANS_ECHEANCE = {
    open: true,
    mode: "pilot",
    temporarily_unavailable: false,
    turnstile_required: false,
    turnstile_site_key: null,
    closes_at: null,
  };

  it("accepte un PILOT ouvert sans échéance et conserve l'absence de date", () => {
    const statut = parseRegistrationStatus(SANS_ECHEANCE);
    expect(statut).toEqual(SANS_ECHEANCE);
    expect(statut && isRegistrationFormUsable(statut)).toBe(true);
    expect(statut && shouldRenderTurnstile(statut)).toBe(false);
  });

  it("une configuration PILOT fautive est rejetée : jamais de formulaire", () => {
    // `pilot` fermé est hors contrat pour l'analyseur (constat C2) : `null`, que
    // le hook traduit en écran « indisponible ». Fermant dans tous les cas.
    expect(
      parseRegistrationStatus({ ...SANS_ECHEANCE, open: false, temporarily_unavailable: true }),
    ).toBeNull();
  });

  it("un mode inconnu, annoncé fermé et indisponible, est lu sans ouvrir", () => {
    const statut = parseRegistrationStatus({
      ...SANS_ECHEANCE,
      open: false,
      mode: "closed",
      temporarily_unavailable: true,
    });
    expect(statut).not.toBeNull();
    expect(statut?.temporarily_unavailable).toBe(true);
    expect(statut && isRegistrationFormUsable(statut)).toBe(false);
  });
});
