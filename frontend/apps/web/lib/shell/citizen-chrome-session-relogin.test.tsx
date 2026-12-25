// @vitest-environment jsdom
/**
 * AUTH-REFRESH-TIMEOUT-01 — R13 (GO du 11/12, option A), régression sur le chemin réel : vrai
 * `AuthProvider` + vraie `ProtectedRoute` + en-tête citoyen. À la déconnexion, `ProtectedRoute`
 * démonte l'en-tête dans le même rendu : le hook ne voit jamais `user === null`. Seule la marque
 * de session du fournisseur distingue alors la nouvelle session du même compte.
 *
 * Reproduction conservée (constatée rouge en D12 avant et après le correctif du hook seul) :
 * chargement B en attente → déconnexion et démontage → reconnexion B → nouvelles données
 * uniquement. Serveur simulé, compte et données fictifs.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { router } = vi.hoisted(() => ({
  router: { replace: vi.fn(), push: vi.fn(), refresh: vi.fn(), back: vi.fn() },
}));
vi.mock("@/lib/auth/reload-page", () => ({ reloadPage: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/feed" }));

type Profile = { display_name: string | null; username: string | null; avatar_url: string | null };
type Pending = { resolve: (value: unknown) => void };

const network = vi.hoisted(() => ({
  profiles: [] as Pending[],
  inboxes: [] as Pending[],
}));
const api = vi.hoisted(() => ({
  getProfileMe: () =>
    new Promise((resolve) => {
      network.profiles.push({ resolve });
    }),
  notifications: {
    listInbox: () =>
      new Promise((resolve) => {
        network.inboxes.push({ resolve });
      }),
  },
}));
vi.mock("@/hooks/use-yunicity-api", () => ({ useYunicityApi: () => api }));

import { ProtectedRoute } from "@/components/protected-route";
import { useCitizenChrome } from "@/hooks/use-citizen-chrome";
import { AuthProvider, useAuth } from "@/lib/auth/auth-provider";

const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const OLD_SESSION: Profile = { display_name: "Bruno Ancienne Session", username: null, avatar_url: null };
const NEW_SESSION: Profile = { display_name: "Bruno Fictif", username: null, avatar_url: "https://img.test/b.png" };
const SHOWN_NEW = { displayName: "Bruno Fictif", avatarUrl: "https://img.test/b.png", unreadCount: 3 };

let counter = 0;
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  if (path === "/auth/refresh" || path === "/auth/login") {
    counter += 1;
    return json(200, {
      access_token: `tok-B-${counter}`,
      token_type: "bearer",
      expires_in: 900,
      user: { id: USER_B, email: "bruno.fictif@example.test" },
    });
  }
  if (path === "/auth/logout") return new Response(null, { status: 204 });
  if (path === "/auth/me") return json(200, { id: USER_B, email: "bruno.fictif@example.test" });
  return json(200, {});
}

let auth: ReturnType<typeof useAuth> | null = null;
let showSecondConsumer: () => void = () => undefined;

function Chrome({ testId }: { testId: string }) {
  const chrome = useCitizenChrome();
  return (
    <p data-testid={testId}>
      {JSON.stringify({ displayName: chrome.displayName, avatarUrl: chrome.avatarUrl, unreadCount: chrome.unreadCount })}
    </p>
  );
}

function Page() {
  auth = useAuth();
  const [second, setSecond] = useState(false);
  showSecondConsumer = () => setSecond(true);
  return (
    <ProtectedRoute>
      <Chrome testId="chrome" />
      {second ? <Chrome testId="other" /> : null}
    </ProtectedRoute>
  );
}

const shown = (testId = "chrome") => {
  const node = screen.queryByTestId(testId);
  return node ? (JSON.parse(node.textContent ?? "{}") as Record<string, unknown>) : null;
};

beforeEach(() => {
  counter = 0;
  network.profiles.length = 0;
  network.inboxes.length = 0;
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.unstubAllGlobals();
});

describe("citizen header — logout then sign-in again to the same account, real provider and ProtectedRoute (R13)", () => {
  it("R13 B's load pending → logout (header unmounted) → sign-in as B → old replies: only the new session's data", async () => {
    render(
      <AuthProvider>
        <Page />
      </AuthProvider>,
    );
    await waitFor(() => expect(network.profiles).toHaveLength(1));

    await act(async () => {
      await auth?.logout();
    });
    expect.soft(shown()).toBeNull();

    await act(async () => {
      await auth?.login({ email: "bruno.fictif@example.test", password: "fictif" });
    });
    await waitFor(() => expect(shown()).not.toBeNull());

    expect.soft(network.profiles).toHaveLength(2);
    expect.soft(network.inboxes).toHaveLength(2);

    await act(async () => {
      network.profiles[0]?.resolve(OLD_SESSION);
      network.inboxes[0]?.resolve({ unread_count: 9 });
    });
    expect.soft(JSON.stringify(shown())).not.toContain("Ancienne");
    expect.soft(shown()?.unreadCount).toBe(0);

    // La fin de l'ancien chargement ne libère pas le nouveau : un second consommateur le partage.
    act(() => {
      showSecondConsumer();
    });
    expect.soft(network.profiles).toHaveLength(2);
    expect.soft(network.inboxes).toHaveLength(2);

    await act(async () => {
      network.profiles[1]?.resolve(NEW_SESSION);
      network.inboxes[1]?.resolve({ unread_count: 3 });
    });
    await waitFor(() => expect(shown()).toEqual(SHOWN_NEW));
    expect.soft(shown("other")).toEqual(SHOWN_NEW);
  });
});
