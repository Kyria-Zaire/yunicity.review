"use client";

import { PassportDesktopEditorialHeader } from "@/components/passport/desktop/passport-desktop-editorial-header";
import { PassportDesktopFlashBanner } from "@/components/passport/desktop/passport-desktop-flash-banner";
import { PassportDesktopHeroCard } from "@/components/passport/desktop/passport-desktop-hero-card";
import { PassportDesktopHowItWorks } from "@/components/passport/desktop/passport-desktop-how-it-works";
import { PassportDesktopLeftRail } from "@/components/passport/desktop/passport-desktop-left-rail";
import { PassportDesktopNextSteps } from "@/components/passport/desktop/passport-desktop-next-steps";
import { PassportDesktopOffersGrid } from "@/components/passport/desktop/passport-desktop-offers-grid";
import { PassportDesktopOffersSidebar } from "@/components/passport/desktop/passport-desktop-offers-sidebar";
import { PassportDesktopOffersTab } from "@/components/passport/desktop/passport-desktop-offers-tab";
import { PassportDesktopPartnersRail } from "@/components/passport/desktop/passport-desktop-partners-rail";
import { PassportDesktopRightRail } from "@/components/passport/desktop/passport-desktop-right-rail";
import {
  PassportMediumDualPanel,
  PassportMediumHeroHeader,
  PassportMediumSummaryRow,
} from "@/components/passport/medium";
import { PassportMobileHeader } from "@/components/passport/mobile";
import { PassportRulesPanel } from "@/components/passport/passport-rail-panels";
import { PassportRedemptionsPanel } from "@/components/passport/passport-redemptions-panel";
import { usePassportDesktopExtras } from "@/hooks/use-passport-desktop-extras";
import type { PassportRedemptionsState } from "@/hooks/use-passport-redemptions";
import type { PassportStampsState } from "@/hooks/use-passport-stamps";
import type {
  PartnerOfferPublic,
  PassportMe,
  PassportOverviewResponse,
  ProfileMe,
} from "@yunicity/types";
import type { PassportNavId } from "@yunicity/utils";
import {
  buildPassportDesktopActivityItems,
  buildPassportDesktopNextSteps,
  buildPassportDesktopSavedOfferPreview,
  pickPassportDesktopFlashOffer,
  filterPassportOffersTab,
  buildPassportLevel,
  buildPassportLevelFromSummaryTier,
} from "@yunicity/utils";
import { useCallback, useEffect, useMemo, useState } from "react";

export type { PassportNavId as PassportDesktopNavId };

type PassportDesktopViewProps = {
  profile: ProfileMe;
  displayName: string;
  overview: PassportOverviewResponse;
  passportMe: PassportMe | null;
  qrPayload: string | null;
  qrLoading: boolean;
  offers: PartnerOfferPublic[];
  /**
   * PASSPORT-STAMPS-STATES-01 — chargé par la PAGE (une requête pour les deux copies du
   * panneau) ; `ready` seul porte des tampons connus, éventuellement aucun.
   */
  stamps: PassportStampsState;
  /**
   * PASSPORT-HISTORY-REDEMPTIONS-01 — chargé par la PAGE, comme les tampons : cette vue
   * est démontée pendant le chargement des offres, un hook placé ici rechargerait.
   */
  redemptions: PassportRedemptionsState;
  offersMessage?: string | null;
};

/**
 * Résout une cible de navigation vers le panneau RÉELLEMENT VISIBLE.
 *
 * Les panneaux de rail sont montés deux fois — rail droit desktop et blocs
 * medium — sous un portillon CSS. `document.getElementById` renvoyait donc le
 * PREMIER nœud, qui peut être la copie masquée : le CTA « Scanner un QR code »
 * et « Voir mon historique » pouvaient défiler vers un élément invisible.
 *
 * Chaque panneau expose son nom LOGIQUE en `data-passport-anchor`, identique
 * dans les deux variantes, tandis que ses `id` sont cantonnés. On choisit donc
 * parmi les candidats celui qui a une boîte, et on retombe sur l'identifiant
 * direct pour les sections montées une seule fois (`…-how`, `…-offers`,
 * `…-partners`, `…-overview`).
 */
function cibleNavigable(cible: string | undefined): HTMLElement | null {
  if (!cible) return null;
  const candidats = [
    ...document.querySelectorAll<HTMLElement>(`[data-passport-anchor="${cible}"]`),
  ];
  const visible = candidats.find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
  return visible ?? candidats[0] ?? document.getElementById(cible);
}

export function PassportDesktopView({
  profile,
  displayName,
  overview,
  passportMe,
  qrPayload,
  qrLoading,
  offers,
  stamps,
  redemptions,
  offersMessage,
}: PassportDesktopViewProps) {
  const city = profile.city?.trim() || "Reims";
  const { partners } = usePassportDesktopExtras(true, city);
  const [activeNav, setActiveNav] = useState<PassportNavId>("overview");
  const [offerCategoryId, setOfferCategoryId] = useState("all");
  const [offerQuery, setOfferQuery] = useState("");
  const [availableNow, setAvailableNow] = useState(false);
  const [savedOnly, setSavedOnly] = useState(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(() => new Set());

  // PASSPORT-LEVEL-SCALE-01 : le tier de /passport/me ; à défaut (décision D3), le tier du
  // résumé s'il est reconnu, sans prochain niveau ; sinon « Niveau indisponible ».
  // Aucun calcul depuis les points.
  const levelView = useMemo(
    () => (passportMe ? buildPassportLevel(passportMe) : buildPassportLevelFromSummaryTier(overview.summary.passport_tier)),
    [overview.summary.passport_tier, passportMe],
  );

  // Tampons inconnus (chargement, erreur) : `null`, jamais zéro — l'étape reste neutre.
  const stampsCount = stamps.status === "ready" ? stamps.items.length : null;
  /*
   * PASSPORT-NEXT-STEPS-TRUTH-01 — « Utiliser un avantage Passport ».
   * `passportMe.stats.redemptions_count` (ancienne route `GET /passport/me`) est le COMPTEUR
   * HISTORIQUE du Passport ACTIF : +1 à chaque utilisation scannée, jamais décrémenté (une offre
   * supprimée ne le fait pas baisser). Ce n'est PAS le nombre de lignes de « Avantages utilisés ».
   * Il est lu via le cache de session de `tryGetPassportMe` : propre à chaque session (une
   * réponse d'une session close ne l'écrit pas — PASSPORT-SESSION-ISOLATION-01), mais
   * potentiellement PÉRIMÉ après une nouvelle utilisation tant que la page n'est pas rechargée.
   * Sans réponse réussie (attente, erreur, réponse `null`) : inconnu → neutre.
   */
  const redemptionsCount = passportMe ? passportMe.stats.redemptions_count : null;
  const nextSteps = useMemo(
    () =>
      buildPassportDesktopNextSteps({
        stampsCount,
        // « Participer à une sortie locale » : aucune donnée fiable de participation → neutre.
        // Les événements enregistrés ne sont ni chargés ni assimilés (EVT-02 hors lot).
        eventsJoinedCount: null,
        redemptionsCount,
      }),
    [redemptionsCount, stampsCount],
  );

  const activityItems = useMemo(
    () => (stamps.status === "ready" ? buildPassportDesktopActivityItems(stamps.items, 3) : []),
    [stamps.items, stamps.status],
  );

  const savedOffers = useMemo(() => {
    const saved = offers.filter((offer) => savedIds.has(offer.id));
    if (saved.length > 0) return saved.slice(0, 2);
    return buildPassportDesktopSavedOfferPreview(offers, 2);
  }, [offers, savedIds]);
  const flashOffer = useMemo(() => pickPassportDesktopFlashOffer(offers), [offers]);
  const filteredOffers = useMemo(
    () =>
      filterPassportOffersTab({
        offers,
        query: offerQuery,
        categoryId: offerCategoryId,
        availableNow,
        savedOnly,
        savedIds,
      }),
    [availableNow, offerCategoryId, offerQuery, offers, savedIds, savedOnly],
  );
  const featuredOffer = useMemo(
    () => pickPassportDesktopFlashOffer(filteredOffers) ?? filteredOffers[0] ?? null,
    [filteredOffers],
  );

  const goToTab = useCallback((navId: PassportNavId, targetId?: string) => {
    if (navId === "saved") {
      setSavedOnly(true);
      setActiveNav("offers");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    setActiveNav(navId);
    if (navId === "offers" || navId === "overview") {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    cibleNavigable(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const scrollTo = useCallback((targetId: string, navId: PassportNavId) => {
    goToTab(navId, targetId);
  }, [goToTab]);

  const selectCategory = useCallback((categoryId: string) => {
    setOfferCategoryId(categoryId);
    setActiveNav("offers");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const toggleSaved = useCallback((offerId: string) => {
    setSavedIds((current) => {
      const next = new Set(current);
      if (next.has(offerId)) next.delete(offerId);
      else next.add(offerId);
      return next;
    });
  }, []);

  /*
   * ── Ancres d'URL et historique ─────────────────────────────────────────────
   *
   * Cantonner les identifiants par variante a reglé les doublons, mais a créé
   * un effet que seule une vérification d'ancre révèle : `#passport-desktop-qr`
   * ne désigne RIEN sous 1024 px, où le panneau visible porte
   * `passport-medium-qr`. Le défilement natif du navigateur ne peut donc plus
   * aboutir à ce palier — avant, l'ancre dupliquée visait le premier nœud,
   * éventuellement masqué : cassée autrement, mais elle visait.
   *
   * On résout donc l'ancre côté client, vers le panneau VISIBLE, à l'arrivée
   * comme à chaque changement d'historique. `popstate` ET `hashchange` sont
   * écoutés : `history.pushState` ne déclenche pas `hashchange`, et le
   * précédent/suivant entre deux URL à ancre ne déclenche pas toujours les
   * deux.
   */
  useEffect(() => {
    const resoudreAncre = () => {
      const ancre = window.location.hash.replace(/^#/, "");
      if (!ancre) return;
      // Laisser le rendu se poser : la visibilité se mesure sur une boîte.
      requestAnimationFrame(() => {
        cibleNavigable(ancre)?.scrollIntoView({ behavior: "auto", block: "start" });
      });
    };
    resoudreAncre();
    window.addEventListener("hashchange", resoudreAncre);
    window.addEventListener("popstate", resoudreAncre);
    return () => {
      window.removeEventListener("hashchange", resoudreAncre);
      window.removeEventListener("popstate", resoudreAncre);
    };
  }, []);

  /** Ouvre une ancre : URL partageable, entrée d'historique, panneau visible. */
  const ouvrirAncre = useCallback((ancre: string) => {
    const cible = cibleNavigable(ancre);
    if (window.location.hash !== `#${ancre}`) {
      window.history.pushState(null, "", `#${ancre}`);
    }
    cible?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const isOffers = activeNav === "offers";

  return (
    <div className="passport-shell passport-desktop-layout px-0 pb-10 sm:px-0">
      <div className="passport-left-shell-only">
        <PassportDesktopLeftRail
          city={city}
          activeNav={activeNav}
          onNavigate={scrollTo}
          onSelectCategory={selectCategory}
          activeCategory={isOffers ? offerCategoryId : undefined}
        />
      </div>

      <div className="passport-main-column min-w-0 space-y-5">
        <PassportMobileHeader />
        <div className="passport-medium-only">
          <PassportMediumHeroHeader
            city={city}
            activeNav={activeNav}
            onNavigate={scrollTo}
            editorial={<PassportDesktopEditorialHeader city={city} variant={isOffers ? "offers" : "overview"} />}
            showCategories={!isOffers}
            activeCategory={offerCategoryId}
            onCategorySelect={selectCategory}
          />
        </div>

        <div className="passport-desktop-editorial-only">
          <PassportDesktopEditorialHeader city={city} variant={isOffers ? "offers" : "overview"} />
        </div>

        {isOffers ? (
          <PassportDesktopOffersTab
            city={city}
            offers={filteredOffers}
            featuredOffer={featuredOffer}
            savedIds={savedIds}
            activeNav={activeNav}
            onNavigate={scrollTo}
            categoryId={offerCategoryId}
            onCategoryChange={selectCategory}
            query={offerQuery}
            onQueryChange={setOfferQuery}
            availableNow={availableNow}
            onAvailableNowChange={setAvailableNow}
            savedOnly={savedOnly}
            onSavedOnlyChange={setSavedOnly}
            onToggleSaved={toggleSaved}
            displayName={displayName}
            levelView={levelView}
            savedOffers={savedOffers}
            onOpenPassport={() => goToTab("overview")}
            onViewAllSaved={() => {
              setSavedOnly(true);
              setActiveNav("offers");
            }}
          />
        ) : (
          <>
            <PassportDesktopHeroCard
              city={city}
              displayName={displayName}
              levelView={levelView}
              onOpenHistory={() => scrollTo("passport-desktop-history", "history")}
              onOpenQr={() => ouvrirAncre("passport-desktop-qr")}
            />

            <div className="passport-medium-only">
              <PassportMediumSummaryRow
                displayName={displayName}
                city={city}
                qrPayload={qrPayload}
                qrLoading={qrLoading}
              />
            </div>

            {flashOffer ? <PassportDesktopFlashBanner offer={flashOffer} /> : null}
            <PassportDesktopNextSteps steps={nextSteps} />
            <PassportDesktopOffersGrid offers={offers} message={offersMessage} />

            <div className="passport-medium-only">
              <PassportMediumDualPanel
                savedOffers={savedOffers}
                stamps={stamps}
                activityItems={activityItems}
                onOpenHistory={() => scrollTo("passport-desktop-history", "history")}
              />
              <div className="mt-4">
                <PassportRedemptionsPanel state={redemptions} variant="medium" />
              </div>
            </div>

            <PassportDesktopPartnersRail partners={partners} />
            <PassportDesktopHowItWorks />
            <div className="passport-medium-only">
              <PassportRulesPanel variant="medium" />
            </div>
          </>
        )}
      </div>

      <div className="passport-desktop-shell-only">
        {isOffers ? (
          <PassportDesktopOffersSidebar
            displayName={displayName}
            levelView={levelView}
            savedOffers={savedOffers}
            onOpenPassport={() => goToTab("overview")}
            onViewAllSaved={() => {
              setSavedOnly(true);
              setActiveNav("offers");
            }}
          />
        ) : (
          <PassportDesktopRightRail
            displayName={displayName}
            city={city}
            qrPayload={qrPayload}
            qrLoading={qrLoading}
            savedOffers={savedOffers}
            stamps={stamps}
            activityItems={activityItems}
            onOpenHistory={() => scrollTo("passport-desktop-history", "history")}
            redemptions={redemptions}
          />
        )}
      </div>
    </div>
  );
}
