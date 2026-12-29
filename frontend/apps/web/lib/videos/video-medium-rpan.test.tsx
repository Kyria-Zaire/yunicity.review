// @vitest-environment jsdom

import type { LocalVideoComment, LocalVideoFeedItem } from "@yunicity/types";
import { VIDEOS_MOBILE_DESCRIPTION_CLOSE } from "@yunicity/utils";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VideosMediumSidePanel } from "@/components/videos/medium/videos-medium-side-panel";
import { VideosMediumVerticalFeed } from "@/components/videos/medium/videos-medium-vertical-feed";
import { useCommentDrafts } from "@/hooks/use-comment-drafts";
import type { MediumCommentsMetrics } from "@/lib/videos/medium-comments-presentation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.CSS === "undefined") {
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
}

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

/** Mesures des trois références (lot 5, localhost + API simulée). */
const M6: MediumCommentsMetrics = { contentWidth: 921, stageWidth: 881, stageHeight: 536 };
const M3: MediumCommentsMetrics = { contentWidth: 732, stageWidth: 692, stageHeight: 720 };
const S3: MediumCommentsMetrics = { contentWidth: 756, stageWidth: 716, stageHeight: 240 };

const h = vi.hoisted(() => ({
  metrics: { contentWidth: 0, stageWidth: 0, stageHeight: 0 },
  api: {
    listLocalVideoComments: vi.fn(),
    createLocalVideoComment: vi.fn(),
    deleteLocalVideoComment: vi.fn(),
  },
}));

vi.mock("@/lib/videos/medium-comments-metrics", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readMediumCommentsMetrics: () => ({ ...h.metrics }),
}));

type MockViewportProps = {
  items: LocalVideoFeedItem[];
  suspendedVideoId?: string | null;
  onOpenComments: (videoId: string) => void;
  onOpenDescription: (videoId: string, trigger: HTMLElement) => void;
  onActiveVideoChange: (videoId: string | null) => void;
};

vi.mock("@/components/videos/local-video-feed-viewport", () => ({
  LocalVideoFeedViewport: ({
    items,
    suspendedVideoId,
    onOpenComments,
    onOpenDescription,
    onActiveVideoChange,
  }: MockViewportProps) => (
    <div data-testid="viewport" data-suspended={suspendedVideoId ?? ""}>
      {items.map((video) => (
        <article key={video.id} data-video-slide-id={video.id}>
          <button
            type="button"
            data-videos-action="comments"
            aria-label={`Commenter ${video.id}`}
            onClick={() => onOpenComments(video.id)}
          />
          <button
            type="button"
            aria-label={`Plus ${video.id}`}
            onClick={(event) => onOpenDescription(video.id, event.currentTarget)}
          />
          <button type="button" aria-label={`Activer ${video.id}`} onClick={() => onActiveVideoChange(video.id)} />
        </article>
      ))}
    </div>
  ),
}));
vi.mock("@/components/videos/local-video-more-menu", () => ({ LocalVideoMoreMenu: () => null }));
vi.mock("@/lib/videos/active-report-video-context", () => ({ useActiveReportVideoId: () => null }));
vi.mock("@/hooks/use-yunicity-api", () => ({ useYunicityApi: () => h.api }));
vi.mock("@/lib/auth/auth-provider", () => ({ useAuth: () => ({ user: { id: "me" } }) }));

function item(id: string, width = 720, height = 1280): LocalVideoFeedItem {
  return {
    id,
    author_user_id: "u1",
    author: { id: "u1", username: "auteur", full_name: "Auteur", avatar_url: null },
    city: "Reims",
    neighborhood_id: "n1",
    neighborhood_name: "Centre",
    neighborhood_slug: "centre",
    video_type: "quartier",
    title: `Titre ${id}`,
    description: `Description ${id}`,
    cultural_place_id: null,
    cultural_place_slug: null,
    cultural_place_name: null,
    local_event_id: null,
    tribe_id: null,
    organization_id: null,
    media_url: "/m.webm",
    thumbnail_url: "/m.png",
    duration_seconds: 10,
    media_width: width,
    media_height: height,
    mime_type: "video/webm",
    latitude: null,
    longitude: null,
    status: "published",
    published_at: "2026-11-22T10:00:00.000Z",
    created_at: "2026-11-22T10:00:00.000Z",
    distance_meters: null,
    walk_minutes: null,
    like_count: 0,
    comment_count: 8,
    view_count: 0,
    liked_by_me: false,
  };
}

function renderFeed(items: LocalVideoFeedItem[] = [item("a"), item("b")]) {
  return render(
    <VideosMediumVerticalFeed
      items={items}
      onToggleLike={vi.fn()}
      onShare={vi.fn()}
      onOpenReport={vi.fn()}
      onCommentCountDelta={vi.fn()}
    />,
  );
}

const panel = (kind: "comments" | "description") =>
  document.querySelector<HTMLElement>(`[data-videos-medium-rpan-panel="${kind}"]`);
const sheet = () => document.querySelector<HTMLElement>('[data-yunicity-overlay="bottom"] [role="dialog"]');
const composer = () => screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Écrire un commentaire");
const stage = () => document.querySelector<HTMLElement>(".videos-medium-vertical-stage");

/** Clic + attente du chargement des commentaires (aucune mise à jour hors `act`). */
async function clickAndSettle(target: string | HTMLElement) {
  const element = typeof target === "string" ? screen.getByLabelText(target) : target;
  await act(async () => {
    fireEvent.click(element);
  });
}

async function resizeTo(metrics: MediumCommentsMetrics) {
  h.metrics = { ...metrics };
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
  });
}

beforeEach(() => {
  h.metrics = { ...M6 };
  h.api.listLocalVideoComments.mockResolvedValue({ items: [] });
  h.api.createLocalVideoComment.mockImplementation(
    async (videoId: string, payload: { body: string }): Promise<LocalVideoComment> => ({
      id: `c-${videoId}`,
      video_id: videoId,
      author_user_id: "me",
      author_display_name: "Moi",
      author_username: null,
      body: payload.body,
      created_at: "2026-11-22T10:00:00.000Z",
      updated_at: "2026-11-22T10:00:00.000Z",
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("VIDEO-MEDIUM-RPAN-01 — présentation aux références", () => {
  it("1023 × 768, portrait : panneau à droite des actions, fil réduit au groupe, vidéo en pause", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");

    const aside = panel("comments");
    expect(aside).not.toBeNull();
    expect(sheet()).toBeNull();
    expect(stage()?.getAttribute("data-videos-medium-comments-presentation")).toBe("panel");
    expect(aside?.style.left).toBe("444px");
    expect(aside?.style.top).toBe("6px");
    expect(aside?.style.width).toBe("380px");
    expect(aside?.style.height).toBe("524px");
    const frame = document.querySelector<HTMLElement>("[data-videos-medium-feed-frame]");
    expect(frame?.style.left).toBe("51px");
    expect(frame?.style.width).toBe("375px");
    expect(screen.getByTestId("viewport").getAttribute("data-suspended")).toBe("a");
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H2"));
    expect(document.activeElement?.textContent).toContain("Commentaires");
  });

  it.each([
    ["820 × 1180", M3],
    ["844 × 390", S3],
  ] as const)("%s : feuille, aucun panneau, fil sur tout le stage", async (_name, metrics) => {
    h.metrics = { ...metrics };
    renderFeed();
    await clickAndSettle("Commenter a");

    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(panel("comments")).toBeNull();
    expect(stage()?.getAttribute("data-videos-medium-comments-presentation")).toBe("sheet");
    expect(document.querySelector<HTMLElement>("[data-videos-medium-feed-frame]")?.style.left).toBe("");
  });

  it("vidéo paysage à 1023 × 768 : feuille", async () => {
    renderFeed([item("p", 1920, 1080)]);
    await clickAndSettle("Commenter p");
    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(panel("comments")).toBeNull();
  });

  it("description en panneau à 1023 ; ✕ rend le focus au bouton « plus »", async () => {
    renderFeed();
    const plus = screen.getByLabelText("Plus a");
    fireEvent.click(plus);

    const aside = panel("description");
    expect(aside?.querySelector("[data-video-description]")).not.toBeNull();
    expect(sheet()).toBeNull();
    fireEvent.click(screen.getByLabelText(VIDEOS_MOBILE_DESCRIPTION_CLOSE));
    expect(panel("description")).toBeNull();
    expect(document.activeElement).toBe(plus);
  });

  it("un seul panneau : la description remplace les commentaires", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    fireEvent.click(screen.getByLabelText("Plus a"));
    expect(panel("comments")).toBeNull();
    expect(panel("description")).not.toBeNull();
  });
});

describe("VIDEO-MEDIUM-RPAN-01 — fermeture, focus, Échap", () => {
  it("Échap ferme le panneau et rend le focus à Commenter, sauf couche plus haute ouverte", async () => {
    renderFeed();
    const trigger = screen.getByLabelText("Commenter a");
    await clickAndSettle(trigger);

    const overlay = document.createElement("div");
    overlay.setAttribute("data-yunicity-overlay", "bottom");
    document.body.appendChild(overlay);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(panel("comments")).not.toBeNull();
    overlay.remove();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(panel("comments")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByTestId("viewport").getAttribute("data-suspended")).toBe("");
  });

  // C2 : le clic ne focalise pas le bouton (comme WebKit) — le focus doit revenir au
  // déclencheur de la vidéo, pas à `body`.
  it.each([
    ["Échap", () => fireEvent.keyDown(document, { key: "Escape" })],
    ["Fermer", () => fireEvent.click(sheet()!.querySelector("button")!)],
  ] as const)("feuille de commentaires fermée par %s : focus rendu à Commenter", async (_name, close) => {
    h.metrics = { ...M3 };
    renderFeed();
    const trigger = screen.getByLabelText("Commenter b");
    await clickAndSettle(trigger);
    await waitFor(() => expect(sheet()?.contains(document.activeElement)).toBe(true));

    await act(async () => close());
    await waitFor(() => expect(sheet()).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("feuille de description fermée par Échap : focus rendu au bouton « plus »", async () => {
    h.metrics = { ...M3 };
    renderFeed();
    const plus = screen.getByLabelText("Plus b");
    fireEvent.click(plus);
    await waitFor(() => expect(sheet()?.contains(document.activeElement)).toBe(true));

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await waitFor(() => expect(sheet()).toBeNull());
    expect(document.activeElement).toBe(plus);
  });

  it("fermeture explicite : brouillon effacé (D-c)", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    fireEvent.change(composer(), { target: { value: "à jeter" } });
    fireEvent.click(screen.getByLabelText("Fermer les commentaires"));
    await clickAndSettle("Commenter a");
    expect(composer().value).toBe("");
  });

  it("D-a : la vidéo active change → panneau fermé, brouillon effacé, aucun mélange", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    fireEvent.change(composer(), { target: { value: "texte de A" } });

    fireEvent.click(screen.getByLabelText("Activer b"));
    expect(panel("comments")).toBeNull();

    await clickAndSettle("Commenter b");
    expect(composer().value).toBe("");
    fireEvent.click(screen.getByLabelText("Fermer les commentaires"));
    fireEvent.click(screen.getByLabelText("Activer a"));
    await clickAndSettle("Commenter a");
    expect(composer().value).toBe("");
  });
});

describe("VIDEO-MEDIUM-RPAN-01 — bascule feuille ↔ panneau", () => {
  it("panneau → feuille → panneau : brouillon gardé, pas de retour au déclencheur, focus rétabli", async () => {
    renderFeed();
    const trigger = screen.getByLabelText("Commenter a");
    await clickAndSettle(trigger);
    fireEvent.change(composer(), { target: { value: "Bonjour" } });
    act(() => composer().focus());

    await resizeTo(M3);
    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(panel("comments")).toBeNull();
    expect(composer().value).toBe("Bonjour");
    expect(screen.getByTestId("viewport").getAttribute("data-suspended")).toBe("a");
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(document.activeElement).not.toBe(trigger);

    await resizeTo(M6);
    await waitFor(() => expect(panel("comments")).not.toBeNull());
    expect(sheet()).toBeNull();
    expect(composer().value).toBe("Bonjour");
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(document.activeElement).not.toBe(trigger);
    expect(screen.getByTestId("viewport").getAttribute("data-suspended")).toBe("a");
  });

  it("feuille → panneau, focus sur Fermer : rétabli sur ✕ du panneau, saisie non forcée", async () => {
    h.metrics = { ...M3 };
    const trigger = () => screen.getByLabelText("Commenter a");
    renderFeed();
    await clickAndSettle(trigger());
    await waitFor(() => expect(sheet()?.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).toBe(sheet()?.querySelector("button"));

    await resizeTo(M6);
    await waitFor(() => expect(panel("comments")).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Fermer les commentaires")));
    expect(document.activeElement).not.toBe(trigger());
  });

  it("feuille → panneau, focus sur le dialogue : rétabli sur le titre du panneau", async () => {
    h.metrics = { ...M3 };
    renderFeed();
    await clickAndSettle("Commenter a");
    await waitFor(() => expect(sheet()?.contains(document.activeElement)).toBe(true));
    act(() => sheet()?.focus());

    await resizeTo(M6);
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H2"));
  });

  it.each([
    ["panneau → feuille", M6, M3],
    ["feuille → panneau", M3, M6],
  ] as const)("%s, saisie active : brouillon, focus et sélection conservés", async (_name, from, to) => {
    h.metrics = { ...from };
    renderFeed();
    await clickAndSettle("Commenter a");
    fireEvent.change(composer(), { target: { value: "Bonjour Reims" } });
    act(() => {
      composer().focus();
      composer().setSelectionRange(2, 7, "backward");
    });

    await resizeTo(to);
    const expected = to === M3 ? "TEXTAREA" : "INPUT";
    await waitFor(() => expect(document.activeElement?.tagName).toBe(expected));
    const field = composer();
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Bonjour Reims");
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([2, 7, "backward"]);
  });

  it("panneau → feuille, focus sur le titre : la feuille ne force pas la saisie", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H2"));

    await resizeTo(M3);
    await waitFor(() => expect(sheet()?.contains(document.activeElement)).toBe(true));
    expect(document.activeElement?.matches("input, textarea")).toBe(false);
  });

  it("verrou de saisie : hauteur seule → pas de bascule ; largeur → bascule", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    act(() => composer().focus());

    await resizeTo({ contentWidth: 921, stageWidth: 881, stageHeight: 300 });
    expect(panel("comments")).not.toBeNull();

    await resizeTo({ contentWidth: 732, stageWidth: 692, stageHeight: 300 });
    await waitFor(() => expect(sheet()).not.toBeNull());
    expect(panel("comments")).toBeNull();
  });

  it("envoi réussi : brouillon de la vidéo effacé", async () => {
    renderFeed();
    await clickAndSettle("Commenter a");
    fireEvent.change(composer(), { target: { value: "Merci !" } });
    await act(async () => {
      fireEvent.submit(composer().closest("form")!);
    });
    expect(h.api.createLocalVideoComment).toHaveBeenCalledWith("a", { body: "Merci !" });
    expect(composer().value).toBe("");
  });
});

describe("VIDEO-MEDIUM-RPAN-01 — brouillons par vidéo", () => {
  it("isolés : effacer B ne touche pas A", () => {
    const { result } = renderHook(() => useCommentDrafts());
    act(() => {
      result.current.setDraft("a", "pour A");
      result.current.setDraft("b", "pour B");
    });
    act(() => result.current.clearDraft("b"));
    expect(result.current.getDraft("a")).toBe("pour A");
    expect(result.current.getDraft("b")).toBe("");
    expect(result.current.getDraft(null)).toBe("");
  });
});

describe("VIDEO-MEDIUM-RPAN-01 — clavier du panneau (M6b, viewport visuel simulé)", () => {
  const rect: DOMRect = {
    x: 566,
    y: 236,
    left: 566,
    top: 236,
    width: 380,
    height: 524,
    right: 946,
    bottom: 760,
    toJSON: () => ({}),
  };

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "visualViewport");
  });

  it("saisie focalisée + clavier : panneau ancré en haut, raccourci ; styles retirés ensuite", () => {
    const listeners = new Map<string, () => void>();
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: {
        height: 400,
        offsetTop: 0,
        scale: 1,
        addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);

    render(
      <VideosMediumSidePanel
        kind="comments"
        title="Commentaires"
        closeLabel="Fermer les commentaires"
        layout={{
          feedLeft: 51,
          feedWidth: 375,
          videoLeft: 57,
          video: { width: 295, height: 524 },
          panelLeft: 444,
          panelTop: 6,
          panelWidth: 380,
          panelHeight: 524,
        }}
        resolveInitialFocus={() => "none"}
        onClose={vi.fn()}
      >
        <input aria-label="Écrire un commentaire" />
      </VideosMediumSidePanel>,
    );
    const aside = panel("comments")!;
    act(() => composer().focus());

    expect(aside.style.position).toBe("fixed");
    expect(aside.style.top).toBe("16px");
    expect(aside.style.left).toBe("566px");
    expect(aside.style.height).toBe("368px");
    expect(aside.hasAttribute("data-videos-medium-rpan-keyboard")).toBe(true);

    act(() => screen.getByLabelText("Fermer les commentaires").focus());
    expect(aside.style.position).toBe("");
    expect(aside.style.height).toBe("524px");
    expect(aside.hasAttribute("data-videos-medium-rpan-keyboard")).toBe(false);
  });
});
