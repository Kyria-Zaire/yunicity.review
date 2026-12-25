import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Environnement node (comme use-passport-mobile-extras.test.ts) : sous jsdom,
// import.meta.url n'est pas une URL file: et la lecture des sources échoue.

describe("PROFILE-HEADER-MOBILE-01 — branchements (sources)", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const read = (rel: string) => readFileSync(`${here}../../components/profile/${rel}`, "utf-8");

  it("l'écran mobile public utilise le nouveau header, plus ProfileDesktopHeader", () => {
    const mobile = read("mobile/profile-mobile-public-screen.tsx");
    expect(mobile).toContain("<ProfileMobilePublicHeader");
    // Ni import ni rendu de l'ancien header (le commentaire peut le citer).
    expect(mobile).not.toMatch(/import[^;]*\bProfileDesktopHeader\b[^;]*from/);
    expect(mobile).not.toContain("<ProfileDesktopHeader");
  });

  it("medium, desktop et propriétaire gardent ProfileDesktopHeader avec les mêmes props", () => {
    expect(read("medium/profile-medium-public-screen.tsx")).toMatch(
      /<ProfileDesktopHeader[\s\S]*?mode="visitor"[\s\S]*?tabLayout="medium"[\s\S]*?\/>/,
    );
    expect(read("desktop/profile-desktop-public-screen.tsx")).toMatch(/<ProfileDesktopHeader[\s\S]*?mode="visitor"/);
    expect(read("desktop/profile-desktop-owner-screen.tsx")).toMatch(/<ProfileDesktopHeader[\s\S]*?mode="owner"/);
  });
});
