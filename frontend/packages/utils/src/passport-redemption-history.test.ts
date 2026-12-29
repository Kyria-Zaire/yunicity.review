import { describe, expect, it, vi } from "vitest";

import { AuthClient } from "./auth/auth-client";
import { PassportApi } from "./passport-api";
import type { TokenStorage } from "./storage/token-storage";
import {
  appendPassportRedemptionPage,
  formatPassportRedemptionDate,
  PASSPORT_REDEMPTIONS_DATE_UNKNOWN,
} from "./passport-redemption-history";
import { formatPassportMobileActivityDate } from "./passport-mobile-presenter";

const item = (id: string) => ({
  id,
  redeemed_at: "2026-11-02T10:00:00Z",
  offer_title: `Offre ${id}`,
  partner_name: "Partenaire",
});

describe("PASSPORT-HISTORY-REDEMPTIONS-01 — présentation", () => {
  it("date absente : libellé explicite, aucune date de remplacement", () => {
    expect(formatPassportRedemptionDate(null)).toBe(PASSPORT_REDEMPTIONS_DATE_UNKNOWN);
    expect(formatPassportRedemptionDate("")).toBe(PASSPORT_REDEMPTIONS_DATE_UNKNOWN);
  });

  it("date présente : même libellé qu'« Activité récente »", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    expect(formatPassportRedemptionDate("2026-11-02T10:00:00Z", now)).toBe(
      formatPassportMobileActivityDate("2026-11-02T10:00:00Z", now),
    );
  });

  it("ajoute une page dans l'ordre du serveur sans dupliquer une ligne déjà affichée", () => {
    const merged = appendPassportRedemptionPage([item("a"), item("b")], [item("b"), item("c")]);
    expect(merged.map((row) => row.id)).toEqual(["a", "b", "c"]);
  });
});

describe("PassportApi.listRedemptions", () => {
  /** Vrai `AuthClient`, dont seul l'accès réseau est espionné : aucun cast. */
  function espion() {
    const storage: TokenStorage = {
      getAccessToken: () => "jeton",
      setAccessToken: () => undefined,
    };
    const client = new AuthClient({ apiBaseUrl: "https://api.test", platform: "web", storage });
    const fetchSpy = vi.spyOn(client, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ items: [], next_cursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    return { api: new PassportApi(client, "https://api.test/"), fetchSpy };
  }

  it("vise la route du Passport actif, sans identifiant d'utilisateur ni de Passport", async () => {
    const { api, fetchSpy } = espion();
    await api.listRedemptions();
    expect(fetchSpy).toHaveBeenCalledWith("https://api.test/api/v1/passport/me/redemptions", {
      method: "GET",
    });
  });

  it("transmet la taille de page et le curseur opaque encodé", async () => {
    const { api, fetchSpy } = espion();
    await api.listRedemptions({ limit: 10, cursor: "MjAy+/=" });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://api.test/api/v1/passport/me/redemptions?limit=10&cursor=MjAy%2B%2F%3D",
    );
  });
});
