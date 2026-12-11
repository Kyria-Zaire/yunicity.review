"use client";

import { AvatarImage } from "@/components/avatar-image";
import { CulturalImage } from "@/components/culture/cultural-image";
import type { ProfileDesktopProfile } from "@/components/profile/desktop/profile-desktop-profile";
import { ProfileMobilePublicBio } from "@/components/profile/mobile/profile-mobile-public-bio";
import { ProfileMobilePublicTabs } from "@/components/profile/mobile/profile-mobile-public-tabs";
import type { ProfileDesktopTabId } from "@yunicity/utils";
import {
  INTEREST_LABELS,
  NEIGHBORHOODS_PORTAL_HERO_IMAGE_URL,
  PROFILE_DESKTOP_BADGE_CITIZEN,
  PROFILE_DESKTOP_INTEREST_TONE,
  PROFILE_MOBILE_PUBLIC_INTERESTS_LABEL,
  resolveProfilePortalHeroImage,
} from "@yunicity/utils";
import { MapPin } from "lucide-react";
import type { ReactNode } from "react";

// TODO(debt): mêmes teintes que `TONE_CLASS` de `profile-desktop-header.tsx`, non exportée ;
// ce fichier partagé est conservé sans modification dans PROFILE-HEADER-MOBILE-01. À mettre
// en commun lors d'un lot de nettoyage dédié.
const TONE_CLASS = {
  violet: "bg-violet-100 text-violet-700",
  blue: "bg-sky-100 text-sky-700",
  green: "bg-emerald-100 text-emerald-700",
  orange: "bg-orange-100 text-orange-700",
  sky: "bg-cyan-100 text-cyan-700",
  neutral: "bg-neutral-100 text-neutral-700",
} as const;

type ProfileMobilePublicHeaderProps = {
  profile: ProfileDesktopProfile;
  activeTab: ProfileDesktopTabId;
  onTabChange: (tab: ProfileDesktopTabId) => void;
  /** CITIZEN-FOLLOW-01 — action de suivi, pleine largeur sous l'identité (option M1). */
  followAction?: ReactNode;
};

/**
 * PROFILE-HEADER-MOBILE-01 — header du profil public mobile (< 640 px), base A1 v1.1.
 *
 * Couverture 96 px, avatar 80 px ; badge, nom et identifiant à côté de l'avatar ; bio pleine
 * largeur ; ville si disponible ; intérêts sur une ligne défilante ; onglets défilants.
 * CITIZEN-FOLLOW-01 : le bouton « Suivre » revient, sous l'identité, à position fixe (il ne
 * bouge pas quand la bio se déplie). Toujours ABSENTS : Écrire, Partager, « … », date
 * « Membre depuis » (absente de l'API publique) et tout compteur.
 */
export function ProfileMobilePublicHeader({
  profile,
  activeTab,
  onTabChange,
  followAction,
}: ProfileMobilePublicHeaderProps) {
  const displayName = profile.display_name?.trim() || profile.username;
  const bannerUrl = resolveProfilePortalHeroImage(profile);
  const avatarUrl = profile.avatar_url?.trim() || null;
  const city = profile.city?.trim() || null;
  const bio = profile.bio?.trim() || null;

  return (
    <section className="overflow-hidden bg-white" data-profile-mobile-public-header="">
      <div className="relative h-24 w-full bg-neutral-200" data-profile-mobile-public-cover="">
        {bannerUrl ? (
          <AvatarImage
            key={bannerUrl}
            src={bannerUrl}
            alt=""
            className="absolute inset-0 size-full object-cover object-center"
          />
        ) : (
          <CulturalImage
            src={NEIGHBORHOODS_PORTAL_HERO_IMAGE_URL}
            alt=""
            placeName={city ?? "Reims"}
            className="absolute inset-0 size-full"
            imageClassName="object-cover object-center"
            sizes="100vw"
            priority
            showFallbackCaption={false}
          />
        )}
      </div>

      {/* `relative` : sans positionnement, cette rangée serait peinte SOUS la couverture
          (positionnée) et le haut de l'avatar, en marge négative, serait masqué. */}
      <div className="relative flex items-start gap-3 px-4">
        <div
          className="-mt-8 h-20 w-20 shrink-0 overflow-hidden rounded-full border-[3px] border-white bg-yunicity-primary shadow-md"
          data-profile-mobile-public-avatar=""
        >
          {avatarUrl ? (
            <AvatarImage src={avatarUrl} alt={displayName} className="h-full w-full object-cover" />
          ) : (
            <span
              className="flex h-full w-full items-center justify-center text-3xl font-bold text-white"
              aria-hidden
            >
              {displayName.charAt(0).toUpperCase()}
            </span>
          )}
        </div>

        <div className="min-w-0 flex-1 pt-2">
          <span className="inline-flex rounded-md bg-[#EEF0FF] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-yunicity-primary">
            {PROFILE_DESKTOP_BADGE_CITIZEN}
          </span>
          <h1 className="mt-1 text-xl font-bold leading-tight text-neutral-900 [overflow-wrap:anywhere]">
            {displayName}
          </h1>
          <p className="text-[13px] text-neutral-500 [overflow-wrap:anywhere]">@{profile.username}</p>
        </div>
      </div>

      {followAction ? (
        <div className="px-4 pt-3" data-profile-mobile-public-follow="">
          {followAction}
        </div>
      ) : null}

      {bio ? <ProfileMobilePublicBio bio={bio} /> : null}

      {city ? (
        <p className="flex items-center gap-1.5 px-4 pt-2 text-[13px] text-neutral-600" data-profile-mobile-public-city="">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-neutral-400" aria-hidden />
          {city}
        </p>
      ) : null}

      {profile.interests.length > 0 ? (
        <ul
          aria-label={PROFILE_MOBILE_PUBLIC_INTERESTS_LABEL}
          className="flex gap-2 overflow-x-auto px-4 pt-3 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data-profile-mobile-public-interests=""
        >
          {profile.interests.map((tag) => {
            const tone = PROFILE_DESKTOP_INTEREST_TONE[tag] ?? "neutral";
            return (
              <li
                key={tag}
                className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ${TONE_CLASS[tone]}`}
              >
                {INTEREST_LABELS[tag] ?? tag}
              </li>
            );
          })}
        </ul>
      ) : null}

      <ProfileMobilePublicTabs activeTab={activeTab} onChange={onTabChange} />
    </section>
  );
}
