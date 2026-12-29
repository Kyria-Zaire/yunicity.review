"use client";

import type { ProfileFollowController } from "@/hooks/use-profile-follow";
import {
  PROFILE_FOLLOW,
  PROFILE_FOLLOWING,
  PROFILE_FOLLOW_ACTION_ERROR,
  PROFILE_FOLLOW_LOAD_ERROR,
  PROFILE_FOLLOW_RATE_LIMITED,
  PROFILE_FOLLOW_RETRY,
  profileFollowActionLabel,
} from "@yunicity/utils";
import { Loader2, UserCheck, UserPlus } from "lucide-react";
import Link from "next/link";

type ProfileFollowButtonProps = {
  /** Contrôleur unique de la page (`useProfileFollow` appelé par l'écran du portail). */
  follow: ProfileFollowController;
  displayName: string;
  /** `mobile` : pleine largeur sous l'identité · `desktop` : même place et même gabarit que l'ancien bouton. */
  layout: "mobile" | "desktop";
};

const FOCUS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-yunicity-primary focus-visible:ring-offset-2";
const PRIMARY = "bg-yunicity-primary text-white hover:bg-yunicity-primary/90";
const SECONDARY = "border border-neutral-200 bg-white text-neutral-800 hover:bg-neutral-50";

function sizeClass(layout: ProfileFollowButtonProps["layout"]): string {
  return layout === "mobile"
    ? "inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors"
    : "inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors sm:flex-none";
}

/**
 * CITIZEN-FOLLOW-01 — bouton « Suivre » / « Suivi » d'un profil public. Présentationnel :
 * l'état et les actions viennent du contrôleur partagé par les trois formats.
 *
 * Accessible au clavier : lien de connexion sans session, bouton natif sinon. Le nom
 * accessible commence par le texte visible et décrit l'action (« Suivi — ne plus suivre … ») ;
 * pas d'`aria-pressed`, qui exigerait un libellé constant (guide ARIA) alors que le texte
 * visible change. `aria-busy` pendant l'action.
 * Aucun compteur, aucune promesse de contenu ni de notification.
 */
export function ProfileFollowButton({ follow, displayName, layout }: ProfileFollowButtonProps) {
  const size = sizeClass(layout);
  const wrapper = layout === "mobile" ? "w-full" : "contents";

  if (follow.status === "self") return null;

  if (follow.status === "anonymous") {
    return (
      <Link
        href={follow.loginHref}
        className={`${size} ${PRIMARY} ${FOCUS}`}
        aria-label={profileFollowActionLabel(false, displayName)}
        data-profile-follow=""
        data-profile-follow-state="anonymous"
      >
        <UserPlus className="h-4 w-4" aria-hidden />
        {PROFILE_FOLLOW}
      </Link>
    );
  }

  if (follow.status === "auth-pending" || follow.status === "loading") {
    return (
      <button
        type="button"
        disabled
        aria-busy="true"
        aria-label={profileFollowActionLabel(false, displayName)}
        className={`${size} ${PRIMARY} cursor-wait opacity-90`}
        data-profile-follow=""
        data-profile-follow-state="loading"
      >
        <UserPlus className="h-4 w-4" aria-hidden />
        {PROFILE_FOLLOW}
      </button>
    );
  }

  if (follow.status === "error") {
    return (
      <div className={wrapper}>
        <button
          type="button"
          onClick={follow.retry}
          className={`${size} ${SECONDARY} ${FOCUS}`}
          data-profile-follow=""
          data-profile-follow-state="error"
        >
          {PROFILE_FOLLOW_RETRY}
        </button>
        <p role="status" className="mt-1 text-xs text-neutral-600 sm:basis-full">
          {PROFILE_FOLLOW_LOAD_ERROR}
        </p>
      </div>
    );
  }

  const { following, pending, actionError } = follow;
  return (
    <div className={wrapper}>
      <button
        type="button"
        onClick={follow.toggle}
        disabled={pending}
        aria-busy={pending}
        aria-label={profileFollowActionLabel(following, displayName)}
        className={`${size} ${following ? SECONDARY : PRIMARY} ${FOCUS} disabled:cursor-wait disabled:opacity-90`}
        data-profile-follow=""
        data-profile-follow-state={following ? "following" : "not-following"}
      >
        {pending ? (
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden />
        ) : following ? (
          <UserCheck className="h-4 w-4" aria-hidden />
        ) : (
          <UserPlus className="h-4 w-4" aria-hidden />
        )}
        {following ? PROFILE_FOLLOWING : PROFILE_FOLLOW}
      </button>
      {actionError ? (
        <p role="status" className="mt-1 text-xs text-red-700 sm:basis-full">
          {actionError === "rate-limited" ? PROFILE_FOLLOW_RATE_LIMITED : PROFILE_FOLLOW_ACTION_ERROR}
        </p>
      ) : null}
    </div>
  );
}
