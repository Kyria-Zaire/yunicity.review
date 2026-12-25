/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — T17 : inventaire statique.
 *
 * 1. Chemins qui lisent ou rafraîchissent le jeton hors de `client.fetch` : toute nouvelle
 *    occurrence doit être revue (cadrage §8.6) puis ajoutée ici.
 * 2. Créations de client : tout client web / admin active explicitement la protection
 *    (P-2 : désactivée par défaut) ; le client mobile ne l'active pas (D-B8).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const FRONTEND = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOTS = ["apps/web", "apps/admin", "apps/mobile", "packages"];
const SKIPPED_DIRS = new Set(["node_modules", ".next", ".next-build", "dist", "e2e", "test-support", "__tests__", ".expo"]);
const SOURCE = /\.(ts|tsx|mts|cts)$/;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mts|cts)$/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (SOURCE.test(name) && !TEST_FILE.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const FILES = ROOTS.flatMap((root) => sourceFiles(join(FRONTEND, root))).map((full) => ({
  path: relative(FRONTEND, full).split(sep).join("/"),
  text: readFileSync(full, "utf8"),
}));

function filesMatching(pattern: RegExp): string[] {
  return FILES.filter((file) => pattern.test(file.text)).map((file) => file.path).sort();
}

/** Texte de l'appel `createAuthClient({ ... })` qui commence à `index`. */
function callText(text: string, index: number): string {
  let depth = 0;
  for (let i = text.indexOf("(", index); i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(index, i + 1);
    }
  }
  return text.slice(index);
}

function clientCreations() {
  return FILES.flatMap((file) =>
    [...file.text.matchAll(/(?<!function\s)\bcreateAuthClient\s*\(|\bnew\s+AuthClient\s*\(/g)].map((match) => ({
      path: file.path,
      call: callText(file.text, match.index ?? 0),
    })),
  ).filter((creation) => !creation.path.endsWith("packages/utils/src/auth/auth-client.ts"));
}

describe("T17 token access inventory", () => {
  it("only reviewed files read the access token outside client.fetch", () => {
    expect(filesMatching(/\.getAccessToken\s*\(/)).toEqual([
      "apps/mobile/lib/auth-provider.tsx",
      "packages/utils/src/auth/auth-client.ts",
    ]);
  });

  it("only reviewed files trigger a refresh outside client.fetch", () => {
    expect(filesMatching(/\.refreshAccessToken\s*\(/)).toEqual([
      "apps/admin/lib/auth/auth-provider.tsx",
      "apps/mobile/lib/auth-provider.tsx",
      "apps/web/lib/auth/auth-provider.tsx",
      "packages/utils/src/auth/auth-client.ts",
    ]);
  });

  it("only reviewed files send outside client.fetch, through the controlled send point (bindSession)", () => {
    expect(filesMatching(/\.bindSession\s*\(/)).toEqual([
      "packages/utils/src/event-interest-session.ts",
      "packages/utils/src/local-video-upload.ts",
    ]);
  });

  it("nobody instantiates AuthClient directly", () => {
    expect(clientCreations().filter((creation) => /^new\s/.test(creation.call))).toEqual([]);
  });
});

describe("P-1 web masked surfaces", () => {
  it("marks exactly the reviewed sensitive surfaces (QR, Passport identity, account menu, avatar)", () => {
    expect(filesMatching(/data-session-sensitive=""/)).toEqual([
      "apps/web/components/layout/citizen-account-menu.tsx",
      "apps/web/components/organizations/partner-passport-qr-screen.tsx",
      "apps/web/components/passport/desktop/passport-desktop-hero-card.tsx",
      "apps/web/components/passport/mobile/passport-mobile-hero-card.tsx",
      "apps/web/components/passport/offer-detail/passport-offer-qr-dialog.tsx",
      "apps/web/components/passport/offer-detail/passport-offer-status-card.tsx",
      "apps/web/components/passport/passport-rail-panels.tsx",
      "apps/web/components/settings/mobile/settings-mobile-account-card.tsx",
    ]);
  });
});

describe("T17 client creation inventory (P-2)", () => {
  const creations = clientCreations();

  it("finds the known creation sites", () => {
    expect(creations.length).toBeGreaterThanOrEqual(8);
  });

  it("every web and admin client explicitly enables the protection", () => {
    const offenders = creations
      .filter((creation) => /^apps\/(web|admin)\//.test(creation.path))
      .filter((creation) => !/\baccountSwitchProtection\s*:\s*true\b/.test(creation.call))
      .map((creation) => creation.path);
    expect(offenders).toEqual([]);
  });

  it("the mobile client does not enable the protection (D-B8)", () => {
    const mobile = creations.filter((creation) => creation.path.startsWith("apps/mobile/"));
    expect(mobile.length).toBeGreaterThan(0);
    expect(mobile.filter((creation) => /accountSwitchProtection/.test(creation.call))).toEqual([]);
  });

  it("no shared package creates a client on its own", () => {
    expect(creations.filter((creation) => creation.path.startsWith("packages/"))).toEqual([]);
  });
});
