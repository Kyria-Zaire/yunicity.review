import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import postcss from "postcss";
import tailwindcss from "tailwindcss";

import tailwindConfig from "../../tailwind.config";

/**
 * MEDIA-03-INTRINSIC-DIMENSIONS — le cadre est-il juste AVANT le chargement ?
 *
 * Vrai `FeedPublicationMedia`, vrai pipeline blob, vrai CSS ; médias FICTIFS dont le
 * chargement est RETARDÉ (harnais `media03-*`). Pour chaque forme (portrait, paysage,
 * carré), on compare deux cartes :
 *   - `sans` dimensions : comportement actuel (photo antérieure) ;
 *   - `avec` dimensions : ce que sert l'API pour une nouvelle photo.
 * Mesures : hauteur du cadre et position du contenu SUIVANT, pendant puis après le
 * chargement. Un « saut » est la variation de cette position.
 */

const VIEWPORTS = [
  { largeur: 390, hauteur: 844 },
  { largeur: 900, hauteur: 900 },
  { largeur: 1440, hauteur: 900 },
] as const;

/** 6 photos seules + 2 premières photos de carrousel + 1 changement de média. */
const REQUETES_INITIALES = 9;

let pageUrlCache: string | null = null;
const dossiers: string[] = [];

test.afterAll(async () => {
  for (const dossier of dossiers) await rm(dossier, { recursive: true, force: true });
});

async function pageHarnais(): Promise<string> {
  if (pageUrlCache) return pageUrlCache;
  const source = await readFile("app/globals.css", "utf8");
  const brand = await readFile("../../packages/ui/src/brand.css", "utf8");
  const aplati = source.replace(/@import\s+["']@yunicity\/ui\/brand\.css["'];?/g, brand);
  const css = (await postcss([tailwindcss(tailwindConfig)]).process(aplati, { from: "app/globals.css" }))
    .css;
  if (!css.includes("publication-media-frame") || !css.includes("publication-carousel")) {
    throw new Error("CSS des médias absent : la mesure ne voudrait rien dire.");
  }
  const sortie = await build({
    entryPoints: ["e2e/harness/media03-known-size-mount.tsx"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    tsconfig: "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"' },
    banner: { js: 'var process = { env: { NODE_ENV: "production" } };' },
    alias: {
      "@/hooks/use-yunicity-api": "./e2e/harness/media03-stubs.tsx",
      "@/lib/auth/auth-provider": "./e2e/harness/media03-stubs.tsx",
      "next/navigation": "./e2e/harness/media03-stubs.tsx",
      "next/image": "./e2e/harness/media03-stubs.tsx",
      "next/link": "./e2e/harness/media03-stubs.tsx",
    },
    logLevel: "silent",
  });
  const dossier = await mkdtemp(join(tmpdir(), "media03-shift-"));
  dossiers.push(dossier);
  const fichier = join(dossier, "harnais.html");
  await writeFile(
    fichier,
    `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}</style></head>
<body><div id="media03-root"></div><script>${sortie.outputFiles[0]!.text}</script></body></html>`,
    "utf8",
  );
  pageUrlCache = pathToFileURL(fichier).href;
  return pageUrlCache;
}

type Mesure = { cadre: number; suivant: number; orientation: string | null };

async function mesurer(page: Page): Promise<Record<string, Mesure>> {
  return page.evaluate(() => {
    const out: Record<string, { cadre: number; suivant: number; orientation: string | null }> = {};
    for (const carte of document.querySelectorAll<HTMLElement>("[data-media03-case]")) {
      const cle = carte.getAttribute("data-media03-case")!;
      const carrousel = carte.querySelector<HTMLElement>("[data-publication-carousel-orientation]");
      const cadre = carrousel
        ? carrousel.querySelector<HTMLElement>(".publication-carousel__viewport")!
        : carte.querySelector<HTMLElement>("[data-publication-media-frame]")!;
      const repere = carte.querySelector<HTMLElement>("[data-media03-after]")!;
      out[cle] = {
        cadre: Math.round(cadre.getBoundingClientRect().height),
        // Position du contenu suivant RELATIVE à la carte : indépendante du défilement.
        suivant: Math.round(repere.getBoundingClientRect().top - carte.getBoundingClientRect().top),
        orientation: carrousel
          ? carrousel.getAttribute("data-publication-carousel-orientation")
          : cadre.getAttribute("data-publication-media-orientation"),
      };
    }
    return out;
  });
}

async function etatsDesCartes(page: Page): Promise<string> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-media03-case]")]
      .map((carte) => {
        const etats = [...carte.querySelectorAll("[data-authorized-media-state]")].map((el) => {
          const etat = el.getAttribute("data-authorized-media-state");
          const img = el.querySelector("img") ?? (el instanceof HTMLImageElement ? el : null);
          return img
            ? `${etat}(complete=${img.complete},w=${img.naturalWidth},src=${img.src.slice(0, 12)})`
            : etat;
        });
        return `${carte.getAttribute("data-media03-case")}=${etats.join(",") || "aucun"}`;
      })
      .join(" | "),
  );
}

async function attendreFinDesChargements(page: Page) {
  await page.waitForFunction(() => window.media03Pending === 0, undefined, { timeout: 20_000 });
  try {
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("[data-media03-case]")].every((carte) =>
          carte.querySelector("[data-authorized-media-state='ready']"),
        ),
      undefined,
      { timeout: 20_000 },
    );
  } catch (error) {
    throw new Error(`chargement inachevé : ${await etatsDesCartes(page)}`, { cause: error });
  }
  // Laisse React appliquer l'orientation mesurée (setState après onLoad).
  await page.waitForTimeout(150);
}

test.describe("MEDIA-03 — cadre juste avant chargement (médias fictifs, chargement retardé)", () => {
  for (const { largeur, hauteur } of VIEWPORTS) {
    test(`${largeur} px`, async ({ page }) => {
      await page.setViewportSize({ width: largeur, height: hauteur });
      await page.goto(await pageHarnais());
      await page.waitForFunction(() => window.media03Pret === true, undefined, { timeout: 20_000 });
      await page.waitForFunction(
        (n) => window.media03Pending >= n,
        REQUETES_INITIALES,
        { timeout: 20_000 },
      );

      const pendant = await mesurer(page);
      await page.evaluate(() => window.media03Release());
      await attendreFinDesChargements(page);
      const apres = await mesurer(page);

      // Changement de média dans la même carte : nouveau média EN ATTENTE.
      await page.evaluate(() => window.media03Swap());
      await page.waitForFunction(() => window.media03Pending >= 1, undefined, { timeout: 10_000 });
      const swapPendant = (await mesurer(page)).changement!;
      await page.evaluate(() => window.media03Release());
      await attendreFinDesChargements(page);
      const swapApres = (await mesurer(page)).changement!;

      const lignes = [
        `viewport ${largeur} x ${hauteur}`,
        "cas                      cadre pendant -> apres   saut suivant   orientation pendant -> apres",
        ...Object.keys(pendant).map((cle) => {
          const a = pendant[cle]!;
          const b = apres[cle]!;
          return (
            `${cle.padEnd(24)} ${String(a.cadre).padStart(6)} -> ${String(b.cadre).padEnd(6)}` +
            ` ${String(b.suivant - a.suivant).padStart(8)}       ${String(a.orientation).padEnd(9)} -> ${b.orientation}`
          );
        }),
        `changement (apres swap)  ${String(swapPendant.cadre).padStart(6)} -> ${String(swapApres.cadre).padEnd(6)}` +
          ` ${String(swapApres.suivant - swapPendant.suivant).padStart(8)}       ${String(swapPendant.orientation).padEnd(9)} -> ${swapApres.orientation}`,
      ].join("\n");
      await test.info().attach(`media03-${largeur}px`, { body: lignes, contentType: "text/plain" });
      console.log(`[MEDIA-03 ${largeur}px]\n${lignes}`);

      // 1. AVEC dimensions : aucun saut, orientation juste dès le chargement.
      for (const forme of ["portrait", "paysage", "carre"]) {
        const a = pendant[`seule-${forme}-avec`]!;
        const b = apres[`seule-${forme}-avec`]!;
        expect(Math.abs(b.suivant - a.suivant), `${forme} avec : saut`).toBeLessThanOrEqual(1);
        expect(a.orientation, `${forme} avec : orientation avant chargement`).toBe(b.orientation);
      }
      // 2. Ratios INCHANGÉS : une fois chargée, une photo a le même cadre avec ou sans
      //    dimensions servies — seule la date de la décision change.
      for (const forme of ["portrait", "paysage", "carre"]) {
        expect(
          Math.abs(apres[`seule-${forme}-avec`]!.cadre - apres[`seule-${forme}-sans`]!.cadre),
          `${forme} : cadre final différent`,
        ).toBeLessThanOrEqual(1);
      }
      // 3. Carrousel : hauteur fixe dans les deux cas ; orientation connue d'emblée avec.
      for (const cle of ["carrousel-sans", "carrousel-avec"]) {
        expect(Math.abs(apres[cle]!.suivant - pendant[cle]!.suivant), `${cle} : saut`).toBeLessThanOrEqual(1);
      }
      expect(pendant["carrousel-avec"]!.orientation).toBe("landscape");
      expect(pendant["carrousel-sans"]!.orientation).toBe("unknown");
      // 4. Changement de média : le nouveau média part de SES dimensions, sans saut.
      expect(swapPendant.orientation).toBe("portrait");
      expect(Math.abs(swapApres.suivant - swapPendant.suivant), "changement : saut").toBeLessThanOrEqual(1);
    });
  }
});
