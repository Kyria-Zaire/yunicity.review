import type {
  PartnerOfferPublicListResponse,
  PassportActivateRequest,
  PassportMe,
  PassportQr,
  PassportRedemptionHistoryParams,
  PassportRedemptionHistoryResponse,
  PassportStampClaimResult,
  PassportStampListResponse,
  PassportTierListResponse,
  Redemption,
} from "@yunicity/types";

import type { AuthClient } from "./auth/auth-client";
import { parseApiError } from "./auth/auth-errors";
import { isPassportEndpointMissingError, isPassportNotActiveError } from "./passport-labels";
import {
  getPassportSessionEpoch,
  markPassportSessionActive,
  markPassportSessionInactive,
  resolvePassportTryInFlight,
} from "./passport-session-cache";
import { ApiClientBase } from "./api-client";

export {
  resetPassportSessionCache,
  syncPassportSessionUser,
} from "./passport-session-cache";

export class PassportApi extends ApiClientBase {
  getPassportMe(): Promise<PassportMe> {
    return this.getJson<PassportMe>("/passport/me");
  }

  /**
   * Passport absent, non activé ou route indisponible — retourne null sans propager.
   *
   * `expectedUserId` (facultatif) : citoyen pour lequel l'appelant demande le Passport ; s'il
   * n'est pas celui du cache de session, le cache est contourné (voir `resolvePassportTryInFlight`).
   * Le résultat n'écrit le cache que si la session qui a lancé la requête est toujours la courante.
   */
  tryGetPassportMe(expectedUserId?: string | null): Promise<PassportMe | null> {
    return resolvePassportTryInFlight(async (epoch) => {
      try {
        const passport = await this.getPassportMe();
        markPassportSessionActive(passport, epoch);
        return passport;
      } catch (error) {
        if (isPassportNotActiveError(error) || isPassportEndpointMissingError(error)) {
          markPassportSessionInactive(epoch);
          return null;
        }
        throw error;
      }
    }, expectedUserId);
  }

  getPassportQr(): Promise<PassportQr> {
    return this.getJson<PassportQr>("/passport/me/qr");
  }

  async activatePassport(payload: PassportActivateRequest = {}): Promise<PassportMe> {
    // Session mémorisée AVANT l'écriture : une activation terminée après un changement de
    // compte n'écrit pas le cache du nouveau citoyen (l'écriture serveur, elle, a eu lieu).
    const epoch = getPassportSessionEpoch();
    const passport = await this.postJson<PassportMe>("/passport/activate", payload);
    markPassportSessionActive(passport, epoch);
    return passport;
  }

  listStamps(): Promise<PassportStampListResponse> {
    return this.getJson<PassportStampListResponse>("/passport/stamps");
  }

  listOffers(): Promise<PartnerOfferPublicListResponse> {
    return this.getJson<PartnerOfferPublicListResponse>("/passport/offers");
  }

  /** Avantages utilisés du Passport actif de la session (lecture seule, curseur opaque). */
  listRedemptions(
    params: PassportRedemptionHistoryParams = {},
  ): Promise<PassportRedemptionHistoryResponse> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) {
      query.set("limit", String(params.limit));
    }
    if (params.cursor) {
      query.set("cursor", params.cursor);
    }
    const search = query.toString();
    const suffix = search ? `?${search}` : "";
    return this.getJson<PassportRedemptionHistoryResponse>(`/passport/me/redemptions${suffix}`);
  }

  claimStamp(token: string): Promise<PassportStampClaimResult> {
    return this.postJson<PassportStampClaimResult>("/passport/stamps/claim", { token });
  }

  redeemOffer(offerId: string): Promise<Redemption> {
    return this.postJson<Redemption>(`/passport/offers/${encodeURIComponent(offerId)}/redeem`, {});
  }
}

export function createPassportApi(client: AuthClient, apiBaseUrl: string): PassportApi {
  return new PassportApi(client, apiBaseUrl);
}

/** Tiers publics — pas d'authentification requise. */
export async function fetchPassportTiersPublic(
  apiBaseUrl: string,
): Promise<PassportTierListResponse> {
  const base = apiBaseUrl.replace(/\/$/, "");
  const response = await fetch(`${base}/api/v1/passport/tiers`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw await parseApiError(response);
  }
  return (await response.json()) as PassportTierListResponse;
}
