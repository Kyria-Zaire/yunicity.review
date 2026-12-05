import { describe, expect, it } from "vitest";

import {
  MEDIUM_RPAN_PANEL_GAP_PX,
  MEDIUM_RPAN_PANEL_WIDTH_PX,
  computeMediumPanelLayout,
  decideMediumCommentsPresentation,
  mediumPlayerHeight,
  resolveMediumCommentsPresentation,
} from "@/lib/videos/medium-comments-presentation";

const PORTRAIT_9_16 = { width: 720, height: 1280 };

describe("VIDEO-MEDIUM-RPAN-01 — règle R-PAN (PRD §5.6)", () => {
  it.each([
    ["M3 820 × 1180", 732, 708, "sheet"],
    ["M6 1023 × 768", 921, 524, "panel"],
    ["S3 844 × 390", 756, 228, "sheet"],
  ] as const)("référence %s → %s", (_name, contentWidth, playerHeight, expected) => {
    expect(
      resolveMediumCommentsPresentation({ contentWidth, playerHeight, orientation: "portrait" }),
    ).toBe(expected);
  });

  it("bornes de largeur 793 / 794", () => {
    const at = (contentWidth: number) =>
      resolveMediumCommentsPresentation({ contentWidth, playerHeight: 524, orientation: "portrait" });
    expect(at(793)).toBe("sheet");
    expect(at(794)).toBe("panel");
  });

  it("bornes de hauteur 479 / 480", () => {
    const at = (playerHeight: number) =>
      resolveMediumCommentsPresentation({ contentWidth: 921, playerHeight, orientation: "portrait" });
    expect(at(479)).toBe("sheet");
    expect(at(480)).toBe("panel");
  });

  it("vidéo paysage → feuille, même à 1023 × 768 (décision de Kyria)", () => {
    expect(
      resolveMediumCommentsPresentation({ contentWidth: 921, playerHeight: 524, orientation: "landscape" }),
    ).toBe("sheet");
  });

  it("orientation inconnue → feuille", () => {
    expect(
      resolveMediumCommentsPresentation({ contentWidth: 921, playerHeight: 524, orientation: null }),
    ).toBe("sheet");
  });

  it("hauteur du lecteur = stage − 2 × 6", () => {
    expect(mediumPlayerHeight(536)).toBe(524);
    expect(mediumPlayerHeight(492)).toBe(480);
    expect(mediumPlayerHeight(4)).toBe(0);
  });
});

describe("VIDEO-MEDIUM-RPAN-01 — place de la vidéo et du panneau", () => {
  it("1023 × 768 : stage 881 × 536 → vidéo 295 × 524, panneau 380 × 524 centrés (M6)", () => {
    const layout = computeMediumPanelLayout(881, 536, PORTRAIT_9_16);
    expect(layout).toEqual({
      feedLeft: 51,
      feedWidth: 375,
      videoLeft: 57,
      video: { width: 295, height: 524 },
      panelLeft: 444,
      panelTop: 6,
      panelWidth: 380,
      panelHeight: 524,
    });
    // Coordonnées page (stage à x = 122) : vidéo 179 → 474, panneau 566 → 946.
    expect(122 + layout!.videoLeft).toBe(179);
    expect(122 + layout!.panelLeft).toBe(566);
    expect(122 + layout!.panelLeft + layout!.panelWidth).toBe(946);
  });

  it("borne 794 × 480 (stage 754 × 492) : 270 × 480, marge nulle, sans débordement", () => {
    const layout = computeMediumPanelLayout(754, 492, PORTRAIT_9_16);
    expect(layout).not.toBeNull();
    expect(layout!.video).toEqual({ width: 270, height: 480 });
    expect(layout!.feedLeft).toBe(0);
    expect(layout!.panelLeft + layout!.panelWidth).toBe(754 - 6);
  });

  it("fenêtre haute à la borne de largeur : vidéo limitée en largeur, panneau sur toute la hauteur", () => {
    const layout = computeMediumPanelLayout(754, 732, PORTRAIT_9_16);
    expect(layout!.video).toEqual({ width: 270, height: 480 });
    expect(layout!.panelHeight).toBe(720);
  });

  it("sous la borne, la vidéo rétrécit sans déborder ; sans place pour elle → aucun panneau", () => {
    // 753 px : la géométrie tient (269 × 478) — c'est la règle W ≥ 794 qui exclut ce cas.
    expect(computeMediumPanelLayout(753, 492, PORTRAIT_9_16)?.video).toEqual({ width: 269, height: 478 });
    // 12 + 472 réservés pour actions et panneau : plus rien pour la vidéo.
    expect(computeMediumPanelLayout(484, 492, PORTRAIT_9_16)).toBeNull();
  });

  it("invariant : jamais de chevauchement ni de débordement (754–881 × 492–732)", () => {
    const violations: string[] = [];
    for (let width = 754; width <= 881; width += 1) {
      for (let height = 492; height <= 732; height += 8) {
        const l = computeMediumPanelLayout(width, height, PORTRAIT_9_16);
        if (!l) {
          violations.push(`${width}×${height}: aucun layout`);
          continue;
        }
        const actionsRight = l.videoLeft + l.video.width + 12 + 56;
        const ok =
          l.feedLeft >= 0 &&
          l.feedLeft + l.feedWidth <= l.panelLeft &&
          l.panelLeft - actionsRight === MEDIUM_RPAN_PANEL_GAP_PX &&
          l.panelLeft + MEDIUM_RPAN_PANEL_WIDTH_PX <= width - 6 &&
          l.video.height <= height - 12 &&
          (l.video.width >= 270 || l.video.height >= 480);
        if (!ok) violations.push(`${width}×${height}: ${JSON.stringify(l)}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("garde : stage réel plus étroit que prévu → vidéo sous 270 × 480 → feuille", () => {
    const decision = decideMediumCommentsPresentation(
      { contentWidth: 921, stageWidth: 700, stageHeight: 536 },
      "portrait",
      PORTRAIT_9_16,
    );
    expect(decision).toEqual({ presentation: "sheet", layout: null });
  });

  it("décision complète à 1023 × 768", () => {
    const decision = decideMediumCommentsPresentation(
      { contentWidth: 921, stageWidth: 881, stageHeight: 536 },
      "portrait",
      PORTRAIT_9_16,
    );
    expect(decision.presentation).toBe("panel");
    expect(decision.layout?.panelLeft).toBe(444);
  });
});
