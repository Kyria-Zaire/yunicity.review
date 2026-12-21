// @vitest-environment jsdom

/**
 * MEDIA-03-INTRINSIC-DIMENSIONS — le cadre est juste AVANT le chargement.
 *
 * Le fil réservait un cadre portrait 4:5 tant que la photo n'était pas décodée, puis
 * le contractait. Quand l'API sert les dimensions (photos des NOUVELLES publications),
 * l'orientation est connue dès le PREMIER rendu et le décodage ne la remet jamais en
 * cause. Sans dimensions (photo antérieure, vidéo, valeur invalide), le comportement
 * d'avant est conservé à l'identique.
 *
 * Les ratios (4:5, 1:1, 16:9) ne changent pas : seule la DATE de la décision avance.
 */

import type { FeedMedia, FeedPost } from "@yunicity/types";
import { orientationFromKnownSize } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CitizenPostCard } from "@/components/feed/citizen-post-card";
import { FeedPublicationMedia } from "@/components/feed/feed-publication-media";
import { __resetAuthorizedMediaSessionForTests } from "@yunicity/utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/api/v1/story-media/11111111-1111-4111-8111-111111111111";
const photo = (n: number) => `${BASE}/2222222${n}-2222-4222-8222-222222222222.jpg`;

const { fetchAuthorizedMediaBlob, apiStub } = vi.hoisted(() => {
  const fetchAuthorizedMediaBlob = vi.fn();
  return { fetchAuthorizedMediaBlob, apiStub: { fetchAuthorizedMediaBlob } };
});

vi.mock("@/hooks/use-yunicity-api", () => ({
  useYunicityApi: () => apiStub,
}));

afterEach(() => {
  cleanup();
  fetchAuthorizedMediaBlob.mockReset();
  __resetAuthorizedMediaSessionForTests();
});

/** Chargement RETARDÉ indéfiniment : on observe le cadre AVANT tout décodage. */
function neverLoads() {
  fetchAuthorizedMediaBlob.mockImplementation(() => new Promise(() => {}));
}

/** Chargement qui aboutit : un blob, puis `load` avec la taille MESURÉE fournie. */
function loadsAs(width: number, height: number) {
  const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: "image/jpeg" });
  fetchAuthorizedMediaBlob.mockResolvedValue({ blob, contentType: "image/jpeg" });
  return async (container: HTMLElement) => {
    await waitFor(() => {
      expect(container.querySelector('[data-authorized-media-state="decoding"] img')).not.toBeNull();
    });
    const img = container.querySelector(
      '[data-authorized-media-state="decoding"] img',
    ) as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: width });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: height });
    await act(async () => {
      fireEvent.load(img);
    });
  };
}

const frame = (container: HTMLElement) =>
  container.querySelector("[data-publication-media-frame]") as HTMLElement;

const ratio = (container: HTMLElement) => frame(container).style.aspectRatio.replace(/\s/g, "");

const item = (url: string, width?: number | null, height?: number | null): FeedMedia => ({
  url,
  media_type: "image",
  width,
  height,
});

describe("orientationFromKnownSize", () => {
  it.each([
    [{ width: 600, height: 800 }, "portrait"],
    [{ width: 1600, height: 900 }, "landscape"],
    [{ width: 500, height: 500 }, "square"],
    [{ width: 0, height: 500 }, null],
    [{ width: -10, height: 500 }, null],
    [{ width: Number.NaN, height: 500 }, null],
    [{ width: 500 }, null],
    [{ width: null, height: null }, null],
    [null, null],
    [undefined, null],
  ])("%j → %s", (media, expected) => {
    expect(orientationFromKnownSize(media)).toBe(expected);
  });
});

describe("photo seule — cadre juste dès le premier rendu", () => {
  it.each([
    [600, 800, "portrait", "4/5"],
    [1600, 900, "landscape", "16/9"],
    [800, 800, "square", "1/1"],
  ])("%d×%d → %s (%s) AVANT chargement", (width, height, orientation, expected) => {
    neverLoads();
    const { container } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1)]}
        mediaItems={[item(photo(1), width, height)]}
        label="Reims"
      />,
    );
    expect(frame(container).getAttribute("data-publication-media-orientation")).toBe(orientation);
    expect(ratio(container)).toBe(expected);
  });

  it("le décodage ne change pas un cadre déjà juste (stabilité avant / après)", async () => {
    const load = loadsAs(1600, 900);
    const { container } = render(
      <FeedPublicationMedia mediaUrls={[photo(1)]} mediaItems={[item(photo(1), 1600, 900)]} />,
    );
    const before = ratio(container);
    await load(container);
    expect(before).toBe("16/9");
    expect(ratio(container)).toBe(before);
  });

  it("une mesure contradictoire ne réinitialise pas l'orientation servie", async () => {
    const load = loadsAs(600, 800);
    const { container } = render(
      <FeedPublicationMedia mediaUrls={[photo(1)]} mediaItems={[item(photo(1), 1600, 900)]} />,
    );
    await load(container);
    expect(frame(container).getAttribute("data-publication-media-orientation")).toBe("landscape");
  });

  it("ancien média sans dimensions : portrait avant, mesure après (comportement INCHANGÉ)", async () => {
    const load = loadsAs(1600, 900);
    const { container } = render(
      <FeedPublicationMedia mediaUrls={[photo(1)]} mediaItems={[item(photo(1))]} />,
    );
    expect(ratio(container)).toBe("4/5");
    await load(container);
    expect(ratio(container)).toBe("16/9");
  });

  it("sans `mediaItems` du tout : comportement d'avant", () => {
    neverLoads();
    const { container } = render(<FeedPublicationMedia mediaUrls={[photo(1)]} />);
    expect(ratio(container)).toBe("4/5");
  });

  it.each([
    [0, 900],
    [1600, 0],
    [1600, null],
    [Number.NaN, 900],
  ])("dimensions invalides (%s × %s) → défaut portrait", (width, height) => {
    neverLoads();
    const { container } = render(
      <FeedPublicationMedia mediaUrls={[photo(1)]} mediaItems={[item(photo(1), width, height)]} />,
    );
    expect(ratio(container)).toBe("4/5");
  });

  it("des dimensions portées par une VIDÉO ne sont pas appliquées à une photo de même URL", () => {
    neverLoads();
    const { container } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1)]}
        mediaItems={[{ url: photo(1), media_type: "video", width: 1600, height: 900 }]}
      />,
    );
    expect(ratio(container)).toBe("4/5");
  });

  it("changement de média : le nouveau média repart de SES dimensions", () => {
    neverLoads();
    const { container, rerender } = render(
      <FeedPublicationMedia mediaUrls={[photo(1)]} mediaItems={[item(photo(1), 1600, 900)]} />,
    );
    expect(ratio(container)).toBe("16/9");
    rerender(
      <FeedPublicationMedia mediaUrls={[photo(2)]} mediaItems={[item(photo(2), 600, 800)]} />,
    );
    expect(ratio(container)).toBe("4/5");
    rerender(<FeedPublicationMedia mediaUrls={[photo(3)]} mediaItems={[item(photo(3), 800, 800)]} />);
    expect(ratio(container)).toBe("1/1");
  });
});

describe("carrousel — l'orientation atteint le PREMIER rendu", () => {
  const carousel = (container: HTMLElement) =>
    container.querySelector('[data-feed-publication-media-kind="carousel"]') as HTMLElement;

  it("première photo connue : orientation posée avant tout chargement", () => {
    neverLoads();
    const { container } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1), photo(2)]}
        mediaItems={[item(photo(1), 1600, 900), item(photo(2), 600, 800)]}
      />,
    );
    expect(carousel(container).getAttribute("data-publication-carousel-orientation")).toBe(
      "landscape",
    );
  });

  it("le décodage de la première photo ne la remplace pas", async () => {
    const load = loadsAs(600, 800);
    const { container } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1), photo(2)]}
        mediaItems={[item(photo(1), 1600, 900), item(photo(2))]}
      />,
    );
    await load(container);
    expect(carousel(container).getAttribute("data-publication-carousel-orientation")).toBe(
      "landscape",
    );
  });

  it("première photo inconnue : « unknown » puis la mesure décide (INCHANGÉ)", async () => {
    const load = loadsAs(800, 800);
    const { container } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1), photo(2)]}
        mediaItems={[item(photo(1)), item(photo(2), 1600, 900)]}
      />,
    );
    expect(carousel(container).getAttribute("data-publication-carousel-orientation")).toBe("unknown");
    await load(container);
    expect(carousel(container).getAttribute("data-publication-carousel-orientation")).toBe("square");
  });

  it("une autre liste de photos repart de SA première photo", () => {
    neverLoads();
    const { container, rerender } = render(
      <FeedPublicationMedia
        mediaUrls={[photo(1), photo(2)]}
        mediaItems={[item(photo(1), 1600, 900)]}
      />,
    );
    rerender(
      <FeedPublicationMedia
        mediaUrls={[photo(3), photo(4)]}
        mediaItems={[item(photo(3), 600, 800)]}
      />,
    );
    expect(carousel(container).getAttribute("data-publication-carousel-orientation")).toBe(
      "portrait",
    );
  });
});

describe("carte du fil — le contrat de l'API atteint le cadre", () => {
  it("CitizenPostCard transmet les dimensions servies", () => {
    neverLoads();
    const post: FeedPost = {
      id: "post-m03",
      type: "post",
      author: {
        type: "citizen",
        id: "33333333-3333-4333-8333-333333333333",
        display_name: "Auteur fictif",
        username: "auteur",
        logo_url: null,
      },
      city: "Reims",
      title: null,
      body: "Photo paysage",
      media_url: photo(1),
      media_urls: [item(photo(1), 1600, 900)],
      location: null,
      like_count: 0,
      comment_count: 0,
      liked_by_me: false,
      offer: null,
      event: null,
      creator_content: null,
      neighborhood_summary: null,
      created_at: "2026-12-04T09:00:00Z",
      updated_at: "2026-12-04T09:00:00Z",
    };
    const { container } = render(<CitizenPostCard currentUserId={null} post={post} />);
    expect(ratio(container)).toBe("16/9");
  });
});
