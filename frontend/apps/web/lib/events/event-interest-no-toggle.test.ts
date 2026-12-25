import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * PRD-EVENT-INTEREST-01, BUILD 2 — aucune source web n'emprunte plus la bascule historique, et une
 * seule couche écrit l'intérêt. Un appel réintroduit ne casserait rien localement : il échouerait
 * chez les utilisateurs le jour où le POST sera fermé.
 */
const WEB = fileURLToPath(new URL("../../", import.meta.url));
const PRODUCT_FOLDERS = ["app", "components", "hooks", "lib"];

const sources = PRODUCT_FOLDERS.flatMap((folder) =>
  readdirSync(join(WEB, folder), { recursive: true, encoding: "utf-8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
    .map((path) => join(WEB, folder, path)),
);

const matching = (pattern: RegExp) =>
  sources.filter((path) => pattern.test(readFileSync(path, "utf-8"))).map((path) => relative(WEB, path));

describe("intérêt événement — plus aucune bascule côté web", () => {
  it("parcourt bien les sources du produit", () => {
    expect(sources.length).toBeGreaterThan(300);
    expect(matching(/useEventInterest\(/).length).toBeGreaterThanOrEqual(6);
  });

  it("aucun appel à la bascule de la bibliothèque commune", () => {
    expect(matching(/\.toggle(Event)?Interest\b/)).toEqual([]);
  });

  it("aucune adresse d'intérêt construite à la main", () => {
    expect(matching(/events\/[^"'`\s]*\/interest\b/)).toEqual([]);
  });

  it("une seule session réseau, ouverte par le fournisseur", () => {
    expect(matching(/openInterestSession/).map((path) => path.replaceAll("\\", "/"))).toEqual([
      "lib/events/event-interest-provider.tsx",
    ]);
  });
});
