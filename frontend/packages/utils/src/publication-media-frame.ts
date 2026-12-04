/**
 * Classification et contrat de cadre pour les médias de publication (MEDIA-02).
 *
 * L'orientation vient UNIQUEMENT des dimensions intrinsèques (naturalWidth /
 * naturalHeight ou videoWidth / videoHeight). Jamais du MIME ni de l'extension.
 */

export type MediaOrientation = "portrait" | "square" | "landscape";

export type PublicationMediaFrameVariant =
  | "feed"
  | "compact"
  | "composer"
  | "viewer"
  | "thumbnail";

/**
 * Ratio du cadre selon la variante et l'orientation mesuree.
 *
 * `compact` est une publication SECONDAIRE (profil, tribu, partenaire) : elle
 * suit les memes orientations que le feed, mais son plafond de hauteur est plus
 * bas — elle accompagne un contenu, elle ne le domine pas.
 */
export function frameAspectRatio(
  variant: PublicationMediaFrameVariant,
  orientation: MediaOrientation,
): string | null {
  if (variant === "viewer") return null;
  if (variant === "thumbnail") return "1 / 1";
  return feedAspectRatioForOrientation(orientation);
}

/** Une vignette est bornee et carree : jamais un cadre adaptatif. */
export function isThumbnailVariant(variant: PublicationMediaFrameVariant): boolean {
  return variant === "thumbnail";
}

/** Tolérance pour considérer un média « carré » (≈ Instagram). */
const SQUARE_TOLERANCE = 0.05;

/**
 * Détermine l'orientation depuis les dimensions intrinsèques.
 * Renvoie null si les dimensions sont invalides / inconnues.
 */
export function classifyMediaOrientation(
  width: number,
  height: number,
): MediaOrientation | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const ratio = width / height;
  if (Math.abs(ratio - 1) <= SQUARE_TOLERANCE) return "square";
  if (ratio < 1) return "portrait";
  return "landscape";
}

/**
 * Orientation connue AVANT tout chargement, d'après les dimensions servies par l'API
 * (MEDIA-03). `null` si elles manquent ou sont invalides : le cadre garde son défaut.
 *
 * Même classement que la mesure (`classifyMediaOrientation`) : servie ou mesurée, une
 * photo donne la même orientation, donc le même ratio — la politique de cadrage ne
 * change pas, seule la DATE de la décision avance.
 */
export function orientationFromKnownSize(
  media: { width?: number | null; height?: number | null } | null | undefined,
): MediaOrientation | null {
  if (!media || typeof media.width !== "number" || typeof media.height !== "number") {
    return null;
  }
  return classifyMediaOrientation(media.width, media.height);
}

/** Ratio CSS cible du cadre d'aperçu feed (pas le ratio natif). */
export function feedAspectRatioForOrientation(orientation: MediaOrientation): string {
  switch (orientation) {
    case "portrait":
      return "4 / 5";
    case "square":
      return "1 / 1";
    case "landscape":
      return "16 / 9";
  }
}

/**
 * Orientation utilisée tant que les dimensions ne sont pas connues.
 *
 * Portrait 4:5 est le cadre le plus HAUT autorisé. Ce choix garantit la seule
 * propriété qui compte vraiment pour la lecture : **le cadre ne grandit jamais
 * après mesure**, donc rien n'est repoussé vers le bas sous les yeux du lecteur.
 *
 * En contrepartie il se CONTRACTE quand le média mesuré est plus large que 4:5.
 * Mesuré en navigateur (viewport 844 px en mobile, 900 px ailleurs) :
 *
 *   orientation finale   390 px    900 px    1440 px
 *   portrait               0 px      0 px       0 px
 *   carré                  0 px    −64 px     −96 px
 *   paysage / ultra-large −153 px  −256 px    −306 px
 *
 * Aucune valeur de défaut ne supprime ce saut : choisir 16:9 ferait GRANDIR les
 * portraits d'autant, ce qui est pire. Le supprimer demande de connaître les
 * dimensions avant la mise en page : depuis MEDIA-03, l'API les sert pour les
 * PHOTOS des NOUVELLES publications (`orientationFromKnownSize`). Ce défaut — et
 * donc ce saut — reste celui des photos antérieures, des vidéos, des stories et
 * des photos dont le serveur n'a pas établi les dimensions.
 */
export function defaultFeedOrientation(): MediaOrientation {
  return "portrait";
}

export type PublicationMediaObjectFit = "cover" | "contain";

/**
 * object-fit du média dans le cadre d'aperçu.
 *
 * Une publication montre l'image ENTIÈRE, sans déformation ni recadrage : le
 * cadre est déjà adaptatif — `frameAspectRatio` suit l'orientation mesurée, donc
 * 4/5, 1/1 ou 16/9 — et le letterbox résiduel reste faible, sur fond neutre.
 * Recadrer en `cover` amputait la photo d'un citoyen sans qu'il l'ait choisi.
 *
 * La VIGNETTE garde `cover` : sa boîte est carrée et bornée par construction
 * (`isThumbnailVariant`), et l'y laisser `contain` ferait flotter chaque image
 * entre deux bandes dans une grille. Les cartes de découverte, elles, ne passent
 * pas par ce cadre et ne sont donc pas concernées.
 *
 * Le viewer plein écran reste `contain` — voir `viewerObjectFit`.
 */
export function feedObjectFitForKind(
  variant: PublicationMediaFrameVariant,
  kind: "image" | "video",
): PublicationMediaObjectFit {
  void kind;
  return isThumbnailVariant(variant) ? "cover" : "contain";
}

/** object-fit du viewer plein écran — toujours contain. */
export function viewerObjectFit(): PublicationMediaObjectFit {
  return "contain";
}

/**
 * Découpe une liste de médias pour la grille compacte d'aperçu.
 * Au-delà de 4, les 4 premiers + compteur +N.
 */
export function slicePublicationMediaForGrid<T>(items: readonly T[]): {
  visible: T[];
  overflowCount: number;
} {
  if (items.length <= 4) {
    return { visible: [...items], overflowCount: 0 };
  }
  return { visible: items.slice(0, 4), overflowCount: items.length - 4 };
}

/** Disposition de grille pour 1–4 tuiles visibles. */
export type PublicationMediaGridLayout = "single" | "pair" | "triple" | "quad";

export function publicationMediaGridLayout(visibleCount: number): PublicationMediaGridLayout {
  if (visibleCount <= 1) return "single";
  if (visibleCount === 2) return "pair";
  if (visibleCount === 3) return "triple";
  return "quad";
}
