import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * PASSPORT-NEXT-STEPS-1024-01 — contrat CSS de la grille « Vos prochaines étapes ».
 *
 * Verrouille la STRUCTURE des règles (jsdom ne calcule aucune mise en page) : les colonnes
 * dépendent de la largeur de la section (requête de conteneur NOMMÉE, bornée à cette section),
 * plus de la fenêtre. Le rendu réel est vérifié en navigateur (relevé du BUILD).
 */
describe("globals.css — grille des prochaines étapes Passport", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const css = readFileSync(`${here}../../app/globals.css`, "utf-8");

  /** Corps d'un bloc commençant par `head` (accolade ouvrante comprise), par comptage d'accolades. */
  function block(head: string): string {
    const start = css.indexOf(head);
    expect(start, `bloc « ${head} » introuvable`).toBeGreaterThan(-1);
    let depth = 0;
    for (let i = css.indexOf("{", start); i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      if (css[i] === "}") depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
    throw new Error("bloc non fermé");
  }

  it("la section est un conteneur de taille en ligne NOMMÉ passport-next-steps", () => {
    expect(css).toMatch(
      /\.passport-next-steps\s*\{[^}]*container:\s*passport-next-steps\s*\/\s*inline-size/,
    );
  });

  it("une seule colonne par défaut, sans débordement possible des pistes", () => {
    expect(css).toMatch(
      /\.passport-next-steps-grid\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    );
  });

  it("trois colonnes seulement quand CE conteneur atteint 45rem (seuil inclus)", () => {
    const query = block("@container passport-next-steps (min-width: 45rem) {");
    expect(query).toMatch(
      /\.passport-next-steps-grid\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/,
    );
    // Bornée à la grille des étapes : aucun autre sélecteur dans la requête.
    const selectors = [...query.matchAll(/([^{};]+)\{/g)].map((m) => m[1]!.trim()).slice(1);
    expect(selectors).toEqual([".passport-next-steps-grid"]);
  });

  it("aucune autre requête de conteneur ni autre conteneur dans la feuille", () => {
    expect(css.match(/@container\b/g)).toHaveLength(1);
    expect(css.match(/container(-type|-name)?:/g)).toHaveLength(1);
  });

  it("aucune ellipse ni masquage ajouté sur les cartes des étapes", () => {
    const rules = [...css.matchAll(/\.passport-next-steps[^{]*\{[^}]*\}/g)].map((m) => m[0]).join("\n");
    expect(rules).not.toMatch(/text-overflow|overflow:\s*hidden|line-clamp/);
  });
});
