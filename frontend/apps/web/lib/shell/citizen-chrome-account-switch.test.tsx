// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — R11 (GO du 11/12) : l'en-tête citoyen ne montre jamais les données d'un
 * autre compte que le compte courant. Écrits AVANT la correction. Comptes et données fictifs.
 *
 * - changement de compte : état neutre immédiat (ni nom, ni avatar, ni compteur de l'ancien compte) ;
 * - réponse tardive de l'ancienne session : jamais enregistrée pour le nouveau compte ;
 * - comportement nominal du compte courant préservé (un chargement partagé, pas de rechargement
 *   au remontage).
 *
 * H7–H9 (R13, GO du 11/12, option A) : la marque de session du fournisseur distingue deux sessions
 * successives du même compte, y compris quand l'en-tête est démonté entre les deux.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type FakeUser = { id: string; email: string };
type Profile = { display_name: string | null; username: string | null; avatar_url: string | null };
type Inbox = { unread_count: number };

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const session = vi.hoisted(() => ({ user: null as FakeUser | null, marker: Symbol("session") as symbol }));
const network = vi.hoisted(() => ({
  profiles: [] as { forUser: string | null; reply: Deferred<Profile> }[],
  inboxes: [] as { forUser: string | null; reply: Deferred<Inbox> }[],
}));

vi.mock("@/lib/auth/auth-provider", () => ({
  useAuth: () => ({ user: session.user, sessionMarker: session.marker }),
}));

const api = vi.hoisted(() => ({
  getProfileMe: () => {
    const reply = deferred<Profile>();
    network.profiles.push({ forUser: session.user?.id ?? null, reply });
    return reply.promise;
  },
  notifications: {
    listInbox: () => {
      const reply = deferred<Inbox>();
      network.inboxes.push({ forUser: session.user?.id ?? null, reply });
      return reply.promise;
    },
  },
}));

vi.mock("@/hooks/use-yunicity-api", () => ({
  useYunicityApi: () => api,
}));

const B: FakeUser = { id: "bbbbbbbb-0000-4000-8000-00000000000b", email: "bruno.fictif@example.test" };
const C: FakeUser = { id: "cccccccc-0000-4000-8000-00000000000c", email: "chloe.fictive@example.test" };
const PROFILE_B: Profile = { display_name: "Bruno Fictif", username: "bruno.fictif", avatar_url: "https://img.test/b.png" };
const PROFILE_C: Profile = { display_name: "Chloé Fictive", username: "chloe.fictive", avatar_url: "https://img.test/c.png" };
const NEUTRAL = { displayName: null, avatarUrl: null, unreadCount: 0 };
const SHOWN_B = { displayName: "Bruno Fictif", avatarUrl: "https://img.test/b.png", unreadCount: 3 };
const PREVIOUS_SESSION_PROFILE_B: Profile = {
  display_name: "Bruno Ancienne Session",
  username: "bruno.fictif",
  avatar_url: "https://img.test/b-ancien.png",
};

type ChromeModule = typeof import("@/hooks/use-citizen-chrome");
let chromeModule: ChromeModule;

function Chrome({ testId }: { testId: string }) {
  const chrome = chromeModule.useCitizenChrome();
  return (
    <p data-testid={testId}>
      {JSON.stringify({ displayName: chrome.displayName, avatarUrl: chrome.avatarUrl, unreadCount: chrome.unreadCount })}
    </p>
  );
}

const shown = (testId = "chrome") => JSON.parse(screen.getByTestId(testId).textContent ?? "{}") as Record<string, unknown>;

async function reply(index: number, profile: Profile, unread: number) {
  const profileCall = network.profiles[index];
  const inboxCall = network.inboxes[index];
  if (!profileCall || !inboxCall) throw new Error(`aucun chargement n°${index}`);
  await act(async () => {
    profileCall.reply.resolve(profile);
    inboxCall.reply.resolve({ unread_count: unread });
  });
}

function switchTo(user: FakeUser | null, rerender: (ui: ReactElement) => void) {
  session.user = user;
  act(() => {
    rerender(<Chrome testId="chrome" />);
  });
}

beforeEach(async () => {
  vi.resetModules();
  session.user = null;
  session.marker = Symbol("session-1");
  network.profiles.length = 0;
  network.inboxes.length = 0;
  chromeModule = await import("@/hooks/use-citizen-chrome");
});

afterEach(() => {
  cleanup();
});

describe("useCitizenChrome — the header only shows the current account (R11)", () => {
  it("H1 account switch B → C: neutral state immediately, nothing from B, then C once loaded", async () => {
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await reply(0, PROFILE_B, 3);
    await waitFor(() => expect(shown().displayName).toBe("Bruno Fictif"));

    switchTo(C, rerender);

    expect.soft(shown()).toEqual(NEUTRAL);
    await waitFor(() => expect(network.profiles.map((call) => call.forUser)).toEqual([B.id, C.id]));
    await reply(1, PROFILE_C, 1);
    await waitFor(() =>
      expect(shown()).toEqual({ displayName: "Chloé Fictive", avatarUrl: "https://img.test/c.png", unreadCount: 1 }),
    );
  });

  it("H2 B's load still in flight at the switch: C is loaded anyway, B's late reply is ignored", async () => {
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    switchTo(C, rerender);

    expect.soft(shown()).toEqual(NEUTRAL);
    await waitFor(() => expect(network.profiles.map((call) => call.forUser)).toEqual([B.id, C.id]));
    await reply(1, PROFILE_C, 1);
    await waitFor(() => expect(shown().displayName).toBe("Chloé Fictive"));

    await reply(0, PROFILE_B, 3);

    expect.soft(shown()).toEqual({ displayName: "Chloé Fictive", avatarUrl: "https://img.test/c.png", unreadCount: 1 });
  });

  it("H3 B's late reply arriving BEFORE C's: never recorded for C, the header stays neutral until C", async () => {
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    switchTo(C, rerender);
    await reply(0, PROFILE_B, 3);

    expect.soft(shown()).toEqual(NEUTRAL);
    await waitFor(() => expect(network.profiles).toHaveLength(2));
    await reply(1, PROFILE_C, 1);
    await waitFor(() => expect(shown().displayName).toBe("Chloé Fictive"));
    expect.soft(shown().unreadCount).toBe(1);
  });

  it("H4 logout while B's load is in flight: B's late reply is ignored, the header stays neutral", async () => {
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    switchTo(null, rerender);
    await reply(0, PROFILE_B, 3);

    expect.soft(shown()).toEqual(NEUTRAL);
  });

  it("H5 [nominal] same account: one load shared by every consumer, no reload on remount", async () => {
    session.user = B;
    const { rerender } = render(
      <>
        <Chrome testId="chrome" />
        <Chrome testId="other" />
      </>,
    );
    await waitFor(() => expect(network.profiles).toHaveLength(1));
    await reply(0, PROFILE_B, 3);
    const expected = { displayName: "Bruno Fictif", avatarUrl: "https://img.test/b.png", unreadCount: 3 };
    await waitFor(() => expect(shown()).toEqual(expected));
    expect.soft(shown("other")).toEqual(expected);

    act(() => {
      rerender(<Chrome testId="chrome" />);
    });
    act(() => {
      rerender(
        <>
          <Chrome testId="chrome" />
          <Chrome testId="other" />
        </>,
      );
    });

    expect.soft(shown("other")).toEqual(expected);
    expect.soft(network.profiles).toHaveLength(1);
    expect.soft(network.inboxes).toHaveLength(1);
  });

  it("H6 logout then sign-in again as B while the old session's load is in flight: a fresh load, old replies never applied, the old load never releases the new one", async () => {
    const PROFILE_B_OLD: Profile = {
      display_name: "Bruno Ancienne Session",
      username: "bruno.fictif",
      avatar_url: "https://img.test/b-ancien.png",
    };
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    switchTo(null, rerender);
    // Même compte, nouvelle session : nouvel objet utilisateur (comme après une vraie connexion).
    switchTo({ ...B }, rerender);
    await act(async () => {
      await Promise.resolve();
    });

    expect.soft(network.profiles.map((call) => call.forUser)).toEqual([B.id, B.id]);
    expect.soft(network.inboxes).toHaveLength(2);

    await reply(0, PROFILE_B_OLD, 9);
    expect.soft(shown()).toEqual(NEUTRAL);

    // La fin de l'ancien chargement ne libère pas le nouveau : un consommateur de plus le rejoint.
    act(() => {
      rerender(
        <>
          <Chrome testId="chrome" />
          <Chrome testId="other" />
        </>,
      );
    });
    expect.soft(network.profiles).toHaveLength(2);
    expect.soft(network.inboxes).toHaveLength(2);

    if (network.profiles.length >= 2) {
      await reply(1, PROFILE_B, 3);
    }
    const expected = { displayName: "Bruno Fictif", avatarUrl: "https://img.test/b.png", unreadCount: 3 };
    await waitFor(() => expect(shown()).toEqual(expected));
    expect.soft(shown("other")).toEqual(expected);
    expect.soft(JSON.stringify(shown())).not.toContain("Ancienne");
  });

  it("H7 logout then sign-in again as B while the header is unmounted (real app path): a fresh load for the new session, old replies never applied, the old load never releases the new one", async () => {
    session.user = B;
    const first = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    // Déconnexion : `ProtectedRoute` démonte l'en-tête dans le même rendu — le hook ne voit jamais `null`.
    first.unmount();
    // Reconnexion au même compte : nouvel objet utilisateur ET nouvelle session du fournisseur.
    session.user = { ...B };
    session.marker = Symbol("session-2");
    const { rerender } = render(<Chrome testId="chrome" />);
    await act(async () => {
      await Promise.resolve();
    });

    expect.soft(shown()).toEqual(NEUTRAL);
    expect.soft(network.profiles.map((call) => call.forUser)).toEqual([B.id, B.id]);
    expect.soft(network.inboxes).toHaveLength(2);

    await reply(0, PREVIOUS_SESSION_PROFILE_B, 9);
    expect.soft(shown()).toEqual(NEUTRAL);

    // La fin de l'ancien chargement ne libère pas le nouveau : un consommateur de plus le rejoint.
    act(() => {
      rerender(
        <>
          <Chrome testId="chrome" />
          <Chrome testId="other" />
        </>,
      );
    });
    expect.soft(network.profiles).toHaveLength(2);
    expect.soft(network.inboxes).toHaveLength(2);

    if (network.profiles.length >= 2) {
      await reply(1, PROFILE_B, 3);
    }
    await waitFor(() => expect(shown()).toEqual(SHOWN_B));
    expect.soft(shown("other")).toEqual(SHOWN_B);
  });

  it("H8 old session's replies arriving while the header is unmounted: never shown nor reused by the next session of the same account", async () => {
    session.user = B;
    const first = render(<Chrome testId="chrome" />);
    await waitFor(() => expect(network.profiles).toHaveLength(1));
    first.unmount();
    await reply(0, PREVIOUS_SESSION_PROFILE_B, 9);

    session.user = { ...B };
    session.marker = Symbol("session-2");
    render(<Chrome testId="chrome" />);

    expect.soft(shown()).toEqual(NEUTRAL);
    await waitFor(() => expect(network.profiles).toHaveLength(2));
    await reply(1, PROFILE_B, 3);
    await waitFor(() => expect(shown()).toEqual(SHOWN_B));
  });

  it("H9 [nominal] refreshUser within the same session (new user object, same marker): data kept, no reload", async () => {
    session.user = B;
    const { rerender } = render(<Chrome testId="chrome" />);
    await reply(0, PROFILE_B, 3);
    await waitFor(() => expect(shown()).toEqual(SHOWN_B));

    session.user = { ...B };
    act(() => {
      rerender(<Chrome testId="chrome" />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect.soft(shown()).toEqual(SHOWN_B);
    expect.soft(network.profiles).toHaveLength(1);
    expect.soft(network.inboxes).toHaveLength(1);
  });
});
