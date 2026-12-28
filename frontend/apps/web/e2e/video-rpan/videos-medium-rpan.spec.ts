/**
 * VIDEO-MEDIUM-RPAN-01 — commentaires du fil vidéo medium, dans un vrai navigateur.
 *
 * Contrat verrouillé ici (et seulement lui — la géométrie fine relève des mesures Q2) :
 * - 820 × 1180 : commentaires en FEUILLE ; 1023 × 768 : en PANNEAU à droite des actions ;
 * - fermeture explicite (Échap, Fermer, ✕) : focus rendu au bouton Commenter de la vidéo,
 *   y compris sous WebKit, qui ne focalise pas le bouton cliqué ;
 * - bascule feuille ↔ panneau par redimensionnement : brouillon, focus et sélection de la
 *   saisie conservés si la saisie était active ; la saisie n'est jamais forcée sinon ;
 * - fermeture explicite : brouillon effacé (D-c).
 *
 * API entièrement simulée : toute requête hors de l'origine testée est interrompue.
 * Configuration : `playwright.video-rpan.config.ts`.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const SHEET_WIDTH = { width: 820, height: 1180 } as const;
const PANEL_WIDTH = { width: 1023, height: 768 } as const;
const COMPOSER_LABEL = "Écrire un commentaire";
const DRAFT = "Bonjour Reims";

function feedItem(id: string, width: number, height: number, title: string) {
  return {
    id,
    author_user_id: "u1",
    author: { id: "u1", username: "camille", full_name: "Camille R.", avatar_url: null },
    city: "Reims",
    neighborhood_id: "n1",
    neighborhood_name: "Centre-ville",
    neighborhood_slug: "centre-ville",
    video_type: "quartier",
    title,
    description: `${title} — description simulée.`,
    cultural_place_id: null,
    cultural_place_slug: null,
    cultural_place_name: null,
    local_event_id: null,
    tribe_id: null,
    organization_id: null,
    media_url: "/e2e-media/none.mp4",
    thumbnail_url: "/e2e-media/none.png",
    duration_seconds: 24,
    media_width: width,
    media_height: height,
    mime_type: "video/mp4",
    latitude: null,
    longitude: null,
    status: "published",
    published_at: "2026-11-22T10:00:00.000Z",
    created_at: "2026-11-22T10:00:00.000Z",
    distance_meters: null,
    walk_minutes: null,
    like_count: 24,
    comment_count: 2,
    view_count: 312,
    liked_by_me: false,
  };
}

const ITEMS = [
  feedItem("vid-portrait-1", 720, 1280, "Marché de Noël"),
  feedItem("vid-paysage", 1920, 1080, "Hautes Promenades"),
  feedItem("vid-portrait-2", 720, 1280, "Place d'Erlon"),
];

const USER = {
  id: "me",
  email: "qa@example.test",
  username: "qa",
  full_name: "QA Medium",
  city: "Reims",
  avatar_url: null,
  email_verified: true,
  is_email_verified: true,
};

function comments(videoId: string) {
  return ["Yanis B.", "Marion L."].map((name, index) => ({
    id: `${videoId}-c${index}`,
    video_id: videoId,
    author_user_id: `u${index + 2}`,
    author_display_name: name,
    author_username: null,
    body: `Commentaire simulé ${index + 1}.`,
    created_at: "2026-11-22T09:00:00.000Z",
    updated_at: "2026-11-22T09:00:00.000Z",
  }));
}

/** Réponses `/api/*` simulées ; tout autre hôte est interrompu (aucune sortie réseau). */
async function simulateApi(page: Page, baseURL: string): Promise<void> {
  const origin = new URL(baseURL).origin;
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/e2e-media/")) return route.fulfill({ status: 404, body: "" });
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname.endsWith("/auth/refresh")) return json({ access_token: "e2e-token", token_type: "bearer" });
    if (url.pathname.endsWith("/me")) return json(USER);
    if (url.pathname.includes("/local-videos/feed")) return json({ city: "Reims", items: ITEMS, next_cursor: null });
    const commentsMatch = url.pathname.match(/\/local-videos\/([^/]+)\/comments$/);
    if (commentsMatch?.[1]) return json({ items: comments(commentsMatch[1]), next_cursor: null });
    return json({ items: [], unread_count: 0, next_cursor: null });
  });
}

const stage = (page: Page) => page.locator(".videos-medium-vertical-stage");
const commentsButton = (page: Page) =>
  page.locator('[data-video-slide-id="vid-portrait-1"] [data-videos-action="comments"]');
const panel = (page: Page) => page.locator('[data-videos-medium-rpan-panel="comments"]');
const sheet = (page: Page) => page.locator('[data-yunicity-overlay="bottom"] [role="dialog"]');

async function openVideos(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.goto("/videos");
  await expect(
    page.locator('[data-video-slide-id="vid-portrait-1"] [data-videos-medium-video-frame]'),
  ).toBeVisible({ timeout: 60_000 });
}

async function expectSheet(page: Page): Promise<void> {
  await expect(sheet(page)).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(stage(page)).toHaveAttribute("data-videos-medium-comments-presentation", "sheet");
}

async function expectPanel(page: Page): Promise<void> {
  await expect(panel(page)).toBeVisible();
  await expect(sheet(page)).toHaveCount(0);
  await expect(stage(page)).toHaveAttribute("data-videos-medium-comments-presentation", "panel");
}

async function expectFocusInside(page: Page, container: Locator): Promise<void> {
  await expect
    .poll(() => container.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
}

async function selectionOf(field: Locator) {
  return field.evaluate((element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
      throw new Error("la saisie n'est ni un input ni un textarea");
    }
    return [element.selectionStart, element.selectionEnd, element.selectionDirection];
  });
}

async function selectBackward(field: Locator, start: number, end: number): Promise<void> {
  await field.evaluate(
    (element, [from, to]) => {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
        throw new Error("la saisie n'est ni un input ni un textarea");
      }
      element.setSelectionRange(from, to, "backward");
    },
    [start, end] as const,
  );
}

test.beforeEach(async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("baseURL absent : voir playwright.video-rpan.config.ts");
  await simulateApi(page, baseURL);
});

test("820 × 1180 : feuille ; Échap puis Fermer rendent le focus à Commenter", async ({ page }) => {
  await openVideos(page, SHEET_WIDTH);

  await commentsButton(page).click();
  await expectSheet(page);
  await expectFocusInside(page, sheet(page));
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(commentsButton(page)).toBeFocused();

  await commentsButton(page).click();
  await expectSheet(page);
  await sheet(page).getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(commentsButton(page)).toBeFocused();
});

test("1023 × 768 : panneau à droite du fil ; ✕ puis Échap rendent le focus à Commenter", async ({ page }) => {
  await openVideos(page, PANEL_WIDTH);

  await commentsButton(page).click();
  await expectPanel(page);
  await expect(panel(page).getByRole("heading", { name: /Commentaires/ })).toBeFocused();
  const [panelBox, feedBox, stageBox] = await Promise.all([
    panel(page).boundingBox(),
    stage(page).locator("[data-videos-medium-feed-frame]").boundingBox(),
    stage(page).boundingBox(),
  ]);
  if (!panelBox || !feedBox || !stageBox) throw new Error("panneau, fil ou stage sans boîte");
  expect(panelBox.x).toBeGreaterThanOrEqual(feedBox.x + feedBox.width);
  expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await panel(page).getByRole("button", { name: "Fermer les commentaires" }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(commentsButton(page)).toBeFocused();

  await commentsButton(page).click();
  await expectPanel(page);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(commentsButton(page)).toBeFocused();
});

test("bascule panneau ↔ feuille, saisie active : brouillon, focus et sélection conservés", async ({ page }) => {
  await openVideos(page, PANEL_WIDTH);
  await commentsButton(page).click();
  await expectPanel(page);
  const panelComposer = panel(page).getByLabel(COMPOSER_LABEL);
  await panelComposer.fill(DRAFT);
  await selectBackward(panelComposer, 2, 7);

  await page.setViewportSize(SHEET_WIDTH);
  await expectSheet(page);
  const sheetComposer = sheet(page).getByLabel(COMPOSER_LABEL);
  await expect(sheetComposer).toBeFocused();
  await expect(sheetComposer).toHaveValue(DRAFT);
  await expect.poll(() => selectionOf(sheetComposer)).toEqual([2, 7, "backward"]);

  await page.setViewportSize(PANEL_WIDTH);
  await expectPanel(page);
  await expect(panelComposer).toBeFocused();
  await expect(panelComposer).toHaveValue(DRAFT);
  await expect.poll(() => selectionOf(panelComposer)).toEqual([2, 7, "backward"]);

  // Fermeture explicite : retour au déclencheur, brouillon effacé (D-c).
  await panel(page).getByRole("button", { name: "Fermer les commentaires" }).click();
  await expect(commentsButton(page)).toBeFocused();
  await commentsButton(page).click();
  await expectPanel(page);
  await expect(panelComposer).toHaveValue("");
});

test("bascule sans saisie active : la saisie n'est pas forcée, Fermer reste Fermer", async ({ page }) => {
  await openVideos(page, PANEL_WIDTH);
  await commentsButton(page).click();
  await expectPanel(page);
  await expect(panel(page).getByRole("heading", { name: /Commentaires/ })).toBeFocused();

  await page.setViewportSize(SHEET_WIDTH);
  await expectSheet(page);
  await expectFocusInside(page, sheet(page));
  await expect(sheet(page).getByLabel(COMPOSER_LABEL)).not.toBeFocused();
  await expect(sheet(page).getByRole("button", { name: "Fermer", exact: true })).toBeFocused();

  await page.setViewportSize(PANEL_WIDTH);
  await expectPanel(page);
  await expect(panel(page).getByRole("button", { name: "Fermer les commentaires" })).toBeFocused();
  await expect(panel(page).getByLabel(COMPOSER_LABEL)).not.toBeFocused();
});
