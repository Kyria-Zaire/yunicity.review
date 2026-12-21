import { defineConfig, devices } from "@playwright/test";

/**
 * VIDEO-MEDIUM-RPAN-01 — commentaires du fil vidéo medium (feuille / panneau R-PAN).
 *
 * Configuration séparée, sur le modèle de `playwright.media01.config.ts` : la
 * configuration principale exige la pile QA complète (API, base semée, `globalSetup`
 * authentifié). Cette spec n'en a pas besoin : elle SIMULE toutes les réponses
 * `/api/*` et interrompt toute requête sortant de l'origine testée. Elle ne crée et
 * n'écrit donc aucune donnée.
 *
 * Le serveur web n'est jamais démarré ici : la spec vise un build de production
 * (`pnpm build` puis `pnpm start`) déjà lancé, local uniquement.
 *
 *   E2E_RPAN_WEB_URL=http://127.0.0.1:3312 \
 *     pnpm exec playwright test --config=playwright.video-rpan.config.ts
 *
 * Deux moteurs : Chromium et WebKit — le focus au clic et sa restitution diffèrent
 * entre eux (WebKit ne focalise pas un bouton cliqué).
 */
const RPAN_WEB_URL = process.env.E2E_RPAN_WEB_URL ?? "http://127.0.0.1:3312";

const host = new URL(RPAN_WEB_URL).hostname;
if (host !== "localhost" && host !== "127.0.0.1") {
  throw new Error(`E2E R-PAN refuses a non-local E2E_RPAN_WEB_URL: ${RPAN_WEB_URL}`);
}

export default defineConfig({
  testDir: "./e2e/video-rpan",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  outputDir: "test-results/video-rpan",
  use: {
    baseURL: RPAN_WEB_URL,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "off",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
