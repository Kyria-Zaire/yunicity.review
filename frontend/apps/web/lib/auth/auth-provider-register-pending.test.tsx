// @vitest-environment jsdom
/**
 * AUTH-REGISTER-ENUMERATION-01 — le fournisseur web accepte l'ANCIENNE et la NOUVELLE réponse
 * d'inscription en attente de confirmation.
 *
 * Le web doit être livré avant l'API : pendant la transition, il peut recevoir l'une ou l'autre.
 * - ancienne : `{ message, user, verification_required: true, verification_email_sent }` ;
 * - nouvelle : `{ message, verification_required: true }`, sans `user` ni indicateur d'envoi.
 *
 * Dans les deux cas, l'adresse mémorisée pour l'écran de confirmation est celle SAISIE dans le
 * formulaire, jamais une donnée de la réponse. Serveur entièrement simulé, comptes fictifs.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { router } = vi.hoisted(() => ({
  router: { replace: vi.fn(), push: vi.fn(), refresh: vi.fn(), back: vi.fn() },
}));
vi.mock("./reload-page", () => ({ reloadPage: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/register",
}));

import { AuthProvider, useAuth } from "./auth-provider";

const STORAGE_KEY = "yunicity.pending-verification-email";
const FORM_EMAIL = "formulaire@exemple.test";

const OLD_PENDING_BODY = {
  message: "Compte créé. Confirmez votre adresse e-mail (fictif).",
  user: { id: "cccccccc-0000-4000-8000-00000000000c", email: "serveur@exemple.test" },
  verification_required: true,
  verification_email_sent: true,
};
const NEW_PENDING_BODY = {
  message:
    "Demande enregistrée. Si cette adresse n'avait pas encore de compte, nous essayons d'y envoyer un lien de confirmation.",
  verification_required: true,
};

let registerBody: unknown = NEW_PENDING_BODY;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
  const path = new URL(String(input), "http://localhost").pathname.replace(/^\/api\/v1/, "");
  if (path === "/auth/register") return json(202, registerBody);
  return json(401, { code: "INVALID_REFRESH_TOKEN", detail: "Session invalide ou expirée." });
}

let auth: ReturnType<typeof useAuth> | null = null;
function Probe() {
  auth = useAuth();
  return null;
}

async function renderAnonymous() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  );
  await waitFor(() => expect(auth?.sessionStatus).toBe("anonymous"));
}

const REGISTRATION = { email: FORM_EMAIL, password: "fictif-123456", full_name: "Personne Fictive" };

beforeEach(() => {
  registerBody = NEW_PENDING_BODY;
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  cleanup();
  auth = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("web provider — registration pending confirmation (AUTH-REGISTER-ENUMERATION-01)", () => {
  it.each([
    ["nouvelle réponse, sans user", NEW_PENDING_BODY],
    ["ancienne réponse, avec user", OLD_PENDING_BODY],
  ])("%s : attente de confirmation, aucune session, adresse issue du formulaire", async (_label, body) => {
    registerBody = body;
    await renderAnonymous();

    let outcome: unknown;
    await act(async () => {
      outcome = await auth?.register(REGISTRATION);
    });

    expect(outcome).toEqual({ status: "verification_required" });
    expect(auth?.user).toBeNull();
    expect(auth?.error ?? null).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe(FORM_EMAIL);
  });
});
