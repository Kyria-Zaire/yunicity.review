"use client";

import type { PassportPanelVariant } from "@/components/passport/passport-rail-panels";
import type { PassportRedemptionsState } from "@/hooks/use-passport-redemptions";
import {
  PASSPORT_REDEMPTIONS_EMPTY_BODY,
  PASSPORT_REDEMPTIONS_EMPTY_CTA,
  PASSPORT_REDEMPTIONS_EMPTY_TITLE,
  PASSPORT_REDEMPTIONS_ERROR,
  PASSPORT_REDEMPTIONS_HELP,
  PASSPORT_REDEMPTIONS_LOAD_MORE,
  PASSPORT_REDEMPTIONS_LOAD_MORE_ERROR,
  PASSPORT_REDEMPTIONS_LOADING,
  PASSPORT_REDEMPTIONS_LOADING_MORE,
  PASSPORT_REDEMPTIONS_RETRY,
  PASSPORT_REDEMPTIONS_SCOPE,
  PASSPORT_REDEMPTIONS_TITLE,
  PASSPORT_REDEMPTIONS_USED,
  formatPassportRedemptionDate,
} from "@yunicity/utils";
import { ArrowRight } from "lucide-react";
import Link from "next/link";

/**
 * PASSPORT-HISTORY-REDEMPTIONS-01 — « Avantages utilisés », distinct d'« Activité
 * récente » (tampons). Monté deux fois comme les autres panneaux de rail (rail desktop,
 * variante medium) : l'état vient d'UN seul hook, passé par la vue, et les `id` sont
 * préfixés par palier (même règle que `passport-rail-panels.tsx`).
 */
type PassportRedemptionsPanelProps = {
  state: PassportRedemptionsState;
  variant?: PassportPanelVariant;
};

function panelId(variant: PassportPanelVariant, nom: string): string {
  return `${variant === "medium" ? "passport-medium" : "passport-desktop"}-${nom}`;
}

const SKELETON_ROWS = [0, 1, 2] as const;

export function PassportRedemptionsPanel({ state, variant = "rail" }: PassportRedemptionsPanelProps) {
  const titleId = panelId(variant, "redemptions-title");
  const scopeId = panelId(variant, "redemptions-scope");
  const isLoading = state.status === "idle" || state.status === "loading";

  return (
    <section
      id={panelId(variant, "redemptions")}
      data-passport-anchor="passport-desktop-redemptions"
      data-passport-redemptions-panel={variant}
      className="scroll-mt-28 feed-desktop-surface overflow-hidden"
      aria-labelledby={titleId}
      aria-describedby={scopeId}
      aria-busy={isLoading || state.isLoadingMore}
    >
      <div className="border-b border-neutral-100 px-4 py-3">
        <h2 id={titleId} className="text-sm font-bold text-neutral-900">
          {PASSPORT_REDEMPTIONS_TITLE}
        </h2>
        <p id={scopeId} className="mt-0.5 text-xs text-neutral-600">
          {PASSPORT_REDEMPTIONS_SCOPE} {PASSPORT_REDEMPTIONS_HELP}
        </p>
      </div>

      {isLoading ? (
        <div data-passport-redemptions-state="loading">
          <p className="sr-only" role="status">
            {PASSPORT_REDEMPTIONS_LOADING}
          </p>
          <ul className="divide-y divide-neutral-100" aria-hidden>
            {SKELETON_ROWS.map((row) => (
              <li key={row} className="px-4 py-3">
                <div className="h-3.5 w-2/3 animate-pulse rounded bg-neutral-100 motion-reduce:animate-none" />
                <div className="mt-2 h-3 w-1/3 animate-pulse rounded bg-neutral-100 motion-reduce:animate-none" />
              </li>
            ))}
          </ul>
        </div>
      ) : state.status === "error" ? (
        <div className="px-4 py-4" data-passport-redemptions-state="error" role="alert">
          <p className="text-sm text-neutral-800">{PASSPORT_REDEMPTIONS_ERROR}</p>
          <button
            type="button"
            onClick={state.reload}
            className="mt-2 inline-flex min-h-11 items-center text-sm font-semibold text-yunicity-primary hover:underline"
          >
            {PASSPORT_REDEMPTIONS_RETRY}
          </button>
        </div>
      ) : state.items.length === 0 ? (
        <div className="px-4 py-4" data-passport-redemptions-state="empty">
          <p className="text-sm font-semibold text-neutral-900">{PASSPORT_REDEMPTIONS_EMPTY_TITLE}</p>
          <p className="mt-1 text-sm text-neutral-600">{PASSPORT_REDEMPTIONS_EMPTY_BODY}</p>
          <Link
            href="#passport-desktop-offers"
            className="mt-2 inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-yunicity-primary hover:underline"
          >
            {PASSPORT_REDEMPTIONS_EMPTY_CTA}
            <ArrowRight className="h-4 w-4" aria-hidden />
          </Link>
        </div>
      ) : (
        <div data-passport-redemptions-state="success">
          <ul className="divide-y divide-neutral-100">
            {state.items.map((item) => (
              <li key={item.id} className="px-4 py-3" data-passport-redemption-item="">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-neutral-900 [overflow-wrap:anywhere]">
                      {item.offer_title}
                    </p>
                    <p className="truncate text-xs text-neutral-600">{item.partner_name}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-[11px] font-semibold text-neutral-700">
                      {PASSPORT_REDEMPTIONS_USED}
                    </p>
                    <p className="text-[11px] text-neutral-500">
                      {formatPassportRedemptionDate(item.redeemed_at)}
                    </p>
                  </div>
                </div>
              </li>
            ))}
          </ul>

          {state.hasMore || state.loadMoreFailed ? (
            <div className="border-t border-neutral-100 p-3">
              {state.loadMoreFailed ? (
                <p className="mb-1 text-xs text-red-700" role="alert">
                  {PASSPORT_REDEMPTIONS_LOAD_MORE_ERROR}
                </p>
              ) : null}
              <button
                type="button"
                onClick={state.loadMore}
                disabled={state.isLoadingMore}
                className="inline-flex min-h-11 items-center text-sm font-semibold text-yunicity-primary hover:underline disabled:cursor-wait disabled:text-neutral-500 disabled:no-underline"
              >
                {state.isLoadingMore
                  ? PASSPORT_REDEMPTIONS_LOADING_MORE
                  : state.loadMoreFailed
                    ? PASSPORT_REDEMPTIONS_RETRY
                    : PASSPORT_REDEMPTIONS_LOAD_MORE}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
