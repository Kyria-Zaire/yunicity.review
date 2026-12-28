/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — mécanique navigateur commune au web et à l'admin
 * (cadrage §2.6, §8.5, D-B6, P-1). Sans React : les fournisseurs ne font que l'appeler.
 *
 * - Masquage : un attribut sur `<html>` ; chaque application décide en CSS de ce qu'il cache
 *   (web : zones marquées `data-session-sensitive` ; admin : tout le contenu).
 * - bfcache : masquage et suspension du client posés de façon SYNCHRONE au `pagehide`
 *   persisté, donc avant la mise en cache ; levés seulement après vérification « même compte ».
 * - Garde anti-boucle : au plus un rechargement automatique par transition et par 30 s ;
 *   `sessionStorage` indisponible → aucun rechargement automatique (état sûr).
 */
import type { AccountTransition } from "./account-switch-guard";
import { isSessionGuardError, isSessionSupersededError } from "./auth-errors";

export const SESSION_MASK_ATTRIBUTE = "data-session-masked";
export const SESSION_SENSITIVE_ATTRIBUTE = "data-session-sensitive";
export const SESSION_GUARD_OVERLAY_ATTRIBUTE = "data-session-guard-overlay";

/** D-B3 (décidé par Kyria le 09/12). */
export const ACCOUNT_CHANGED_NOTICE = "Le compte connecté a changé. La page a été actualisée.";
export const ACCOUNT_SWITCH_RELOAD_WINDOW_MS = 30_000;

const RELOAD_RECORD_KEY = "yunicity.auth.account-switch.reload";
const NOTICE_KEY = "yunicity.auth.account-switch.notice";

type MaskRoot = Pick<Element, "setAttribute" | "removeAttribute">;
type SessionStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function maskSession(root: MaskRoot): void {
  root.setAttribute(SESSION_MASK_ATTRIBUTE, "");
}

export function unmaskSession(root: MaskRoot): void {
  root.removeAttribute(SESSION_MASK_ATTRIBUTE);
}

function readReloadRecord(raw: string | null): { key: string; at: number } | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const key: unknown = Reflect.get(parsed, "key");
    const at: unknown = Reflect.get(parsed, "at");
    return typeof key === "string" && typeof at === "number" ? { key, at } : null;
  } catch {
    // Enregistrement illisible : traité comme absent (aucune transition connue).
    return null;
  }
}

/**
 * Décide si un changement de compte peut recharger la page automatiquement. N'enregistre que
 * la transition (identifiants) et l'horodatage : ni jeton, ni adresse, ni nom.
 */
export function decideAccountSwitchReload(
  getStorage: () => SessionStorageLike,
  transition: AccountTransition,
  now: number,
): "reload" | "blocked" {
  const key = `${transition.previousUserId}>${transition.nextUserId}`;
  try {
    const storage = getStorage();
    const previous = readReloadRecord(storage.getItem(RELOAD_RECORD_KEY));
    if (previous && previous.key === key && now - previous.at < ACCOUNT_SWITCH_RELOAD_WINDOW_MS) {
      return "blocked";
    }
    storage.setItem(RELOAD_RECORD_KEY, JSON.stringify({ key, at: now }));
    storage.setItem(NOTICE_KEY, "1");
    return "reload";
  } catch {
    // Lecture ou écriture protégée : impossible de garantir l'absence de boucle → état sûr.
    return "blocked";
  }
}

/** À l'ouverture de la page rechargée : vrai une seule fois après un changement de compte. */
export function consumeAccountChangedNotice(getStorage: () => SessionStorageLike): boolean {
  try {
    const storage = getStorage();
    if (storage.getItem(NOTICE_KEY) !== "1") {
      return false;
    }
    storage.removeItem(NOTICE_KEY);
    return true;
  } catch {
    // Stockage indisponible : pas de message, l'état de la page reste correct.
    return false;
  }
}

export interface PageCacheGuardOptions {
  target: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  root: MaskRoot;
  client: { suspendForPageCache(): void; resumeAfterPageCache(): Promise<"verified" | "no-session"> };
  /** Après vérification « même compte » : le fournisseur relit l'utilisateur. */
  onVerified: () => Promise<void>;
  /** E2 : aucune session avant la suspension, absence confirmée par le serveur. */
  onNoSession: () => void;
  /**
   * Tout autre échec hors barrière (réseau, réponse invalide, 5xx, session existante refusée,
   * `me()` en échec) : le masque RESTE posé ; le fournisseur recharge ou affiche l'état sûr.
   */
  onRestoreFailed: (error: unknown) => void;
}

function isPersisted(event: Event): boolean {
  return Reflect.get(event, "persisted") === true;
}

/** Retourne la fonction de retrait des écouteurs. */
export function attachPageCacheGuard(options: PageCacheGuardOptions): () => void {
  const { target, root, client, onVerified, onNoSession, onRestoreFailed } = options;
  // Chaque mise en cache ouvre un nouveau cycle : une restauration d'un cycle antérieur ne
  // peut ni démasquer ni appeler le fournisseur (page suspendue une nouvelle fois entre-temps).
  let cycle = 0;

  const onPageHide = (event: Event) => {
    if (!isPersisted(event)) {
      return;
    }
    cycle += 1;
    maskSession(root);
    client.suspendForPageCache();
  };

  const onPageShow = (event: Event) => {
    if (!isPersisted(event)) {
      return;
    }
    const restoreCycle = cycle;
    const isCurrentCycle = () => restoreCycle === cycle;
    void (async () => {
      try {
        const outcome = await client.resumeAfterPageCache();
        if (!isCurrentCycle()) {
          return;
        }
        if (outcome === "verified") {
          await onVerified();
          if (!isCurrentCycle()) {
            return;
          }
        } else {
          onNoSession();
        }
        unmaskSession(root);
      } catch (error) {
        // Changement de compte / vérification impossible : le client a déjà notifié le
        // fournisseur (rechargement gardé ou état sûr). Restauration périmée : rien à faire.
        // Dans tous les cas, le masquage reste en place.
        if (!isCurrentCycle() || isSessionGuardError(error) || isSessionSupersededError(error)) {
          return;
        }
        onRestoreFailed(error);
      }
    })();
  };

  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  return () => {
    target.removeEventListener("pagehide", onPageHide);
    target.removeEventListener("pageshow", onPageShow);
  };
}
