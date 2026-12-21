/**
 * AUTH-REFRESH-ACCOUNT-SWITCH-01 — point unique de rechargement complet de la page
 * (changement de compte, état sûr, restauration refusée). Isolé pour que les tests du
 * fournisseur puissent compter les rechargements (jsdom n'implémente pas `location.reload`).
 */
export function reloadPage(): void {
  window.location.reload();
}
