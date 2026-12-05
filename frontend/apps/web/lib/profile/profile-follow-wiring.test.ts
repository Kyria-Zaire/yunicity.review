import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Environnement node : sous jsdom, import.meta.url n'est pas une URL file:.

describe("CITIZEN-FOLLOW-01 — branchements (sources)", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const read = (rel: string) => readFileSync(`${here}../../components/profile/${rel}`, "utf-8");

  it("les trois formats publics passent un bouton de suivi fonctionnel", () => {
    expect(read("mobile/profile-mobile-public-screen.tsx")).toMatch(
      /followAction=\{\s*<ProfileFollowButton[\s\S]*?follow=\{ctx\.follow\}[\s\S]*?layout="mobile"/,
    );
    expect(read("medium/profile-medium-public-screen.tsx")).toMatch(
      /mode="visitor"[\s\S]*?followAction=\{\s*<ProfileFollowButton[\s\S]*?follow=\{ctx\.follow\}[\s\S]*?layout="desktop"/,
    );
    expect(read("desktop/profile-desktop-public-screen.tsx")).toMatch(
      /mode="visitor"[\s\S]*?followAction=\{\s*<ProfileFollowButton[\s\S]*?follow=\{ctx\.follow\}[\s\S]*?layout="desktop"/,
    );
  });

  it("un seul contrôleur par page : le portail appelle le hook, les écrans et le bouton jamais", () => {
    const portal = read("profile-public-portal-screen.tsx");
    expect(portal.match(/useProfileFollow\(/g)).toHaveLength(1);
    expect(portal).toMatch(/const publicCtx = \{[\s\S]*?\bfollow,[\s\S]*?\};/);
    for (const file of [
      "profile-follow-button.tsx",
      "mobile/profile-mobile-public-screen.tsx",
      "medium/profile-medium-public-screen.tsx",
      "desktop/profile-desktop-public-screen.tsx",
    ]) {
      expect(read(file)).not.toMatch(/useProfileFollow\(/);
      expect(read(file)).not.toMatch(/import\s*\{[^}]*\buseProfileFollow\b/);
    }
  });

  it("le profil propriétaire n'a pas de bouton de suivi", () => {
    const owner = read("desktop/profile-desktop-owner-screen.tsx");
    expect(owner).not.toContain("ProfileFollowButton");
    expect(owner).not.toContain("followAction");
  });
});
