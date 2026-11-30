# PRD-PASSPORT-PRESENCE-01 — Validation de présence par agent affecté

> Workflow : `docs/workflow/YUNICITY-OFFICIAL-WORKFLOW.md` — décision technique :
> `docs/adr/ADR-PASSPORT-PRESENCE-01-validation-presence.md` — ticket :
> `docs/workflow/tickets/PASSPORT-PRESENCE-01.md`.

## 0. Métadonnées

| Champ | Valeur |
|---|---|
| ID | PRD-PASSPORT-PRESENCE-01 |
| Nom | Validation de présence par agent affecté |
| Statut | **APPROVED** |
| Phase BMAD | **BUILD** — BUILD autorisé (GO BUILD du 2026-11-27) ; ni fusion ni déploiement Preview autorisés |
| Priorité | P0 (jalon pilote R1, PILOT-05) |
| Auteur | Agent d'exécution IA (supervisé) |
| Owner technique | Kyria (CTO) |
| Date création | 2026-11-26 |
| Dernière mise à jour | 2026-11-27 |
| Environnement cible | dev → recette (Preview) ; production : décision séparée |

# 1. Résumé produit

## Objectif

Permettre à un **agent affecté par le staff** à une campagne de valider, **une seule
fois**, la présence d'un participant **inscrit**, en scannant un QR éphémère ou en
saisissant un code de secours, sans aucun effet Yunimoney.

## Pourquoi

Le pilote mesure « inscription → présence validée » (roadmap Yunimobile R1, PILOT-05,
planche PART-01, runbook § 9.1 et § 11.3). Le backend ne sait ni ce qu'est une campagne,
ni une inscription, ni une présence.

## Résultat attendu

Une API derrière drapeau, prête pour une recette Preview à deux appareils réels
(Yunimobile 0015C), avec statut relisible après un résultat incertain et audit persistant.

# 2. Contexte

- **Business** : campagne pilote validée par l'équipe ; personnes autorisées désignées par
  Yunicity (runbook R0).
- **Technique** : voir ADR § 1. Réutilisation : garde staff, limitation de débit Redis,
  conventions Alembic, modèle d'audit `*_admin_actions`, modèle d'idempotence des
  publications.
- **Dépendances** : `PRESENCE_TOKEN_PEPPER` provisionné par l'humain ops avant activation ;
  comptes `is_test` créés par le staff (Preview : inscriptions fermées).
- **Risques connus** : capture d'écran du QR (TTL 60 s + consommation), force brute du code
  (débit + affectation), course concurrente (contraintes uniques), fuite de secret dans
  les logs (tests), confusion avec la remise `YNCP1` (domaine séparé).

# 3. User stories

## Story 1 — Staff : préparer une campagne

En tant que staff Yunicity, je crée une campagne (organisation obligatoire, événement
facultatif, fenêtre explicite, `is_test`), j'inscris des participants et j'affecte des
agents.

- [ ] Création : `draft` ; `presence_closes_at > presence_opens_at` sinon 422.
- [ ] Transitions limitées à `draft→open→closed→archived` et `draft→archived` ; sinon 409.
- [ ] Inscription et affectation idempotentes par `(campagne, utilisateur)`.
- [ ] Chaque action est tracée dans `presence_admin_actions`.
- [ ] Un non-staff reçoit 403 ; drapeau désactivé → 404.

## Story 2 — Participant : présenter un QR éphémère

- [ ] `POST /passport/me/presence-session` renvoie un QR `YNCP2:` et un code `XXXX-XXXX`
  valables 60 s, avec `refresh_after_seconds = 30`.
- [ ] Passport non actif → 403 ; débit dépassé → 429.
- [ ] Au plus 3 sessions vivantes par Passport : au-delà, `429
  PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After`, sans invalider une session encore
  valide (amendement CTO D1 de 01B).
- [ ] Le jeton et le code ne sont jamais renvoyés ultérieurement ni journalisés.

## Story 3 — Agent : vérifier avant de confirmer

- [ ] `GET /presence/campaigns/assigned` liste ses campagnes `active` (ouvertes ou non,
  avec la fenêtre).
- [ ] `resolve` renvoie uniquement : nom d'affichage, initiale si disponible, Passport
  masqué, état d'inscription, état de présence, éligibilité et motif ; aucune écriture.
- [ ] Agent non affecté → 403 **avant** toute lecture de l'identifiant.

## Story 4 — Agent : confirmer une seule fois

- [ ] Première confirmation valide → 201 `posted`.
- [ ] Confirmation valide ultérieure (autre QR, autre agent) → 200 `already_processed`,
  sans nouvelle présence ni avantage.
- [ ] Même `client_operation_id` et même charge → même résultat rejoué ; autre charge →
  409 `IDEMPOTENCY_KEY_REUSED`.
- [ ] Refus explicites : hors fenêtre, campagne non ouverte, non inscrit, inscription
  annulée, identifiant invalide, expiré ou déjà consommé, auto-validation, Passport
  inactif.

## Story 5 — Agent : lever un résultat incertain

- [ ] `GET …/operations/{client_operation_id}` renvoie le résultat enregistré, ou 404
  `PRESENCE_OPERATION_NOT_FOUND` (rien n'a été traité : nouvel essai volontaire possible
  avec la **même** clé).

# 4. Scope

## Inclus

Lots 01A (fondation + administration staff), 01B (session éphémère), 01C (validation) —
voir ticket § 3.

## Hors scope

`YNCP1` et remise, auto-tampon, PILOT-04 public (capacité, liste d'attente), corrections
de présence (OPS-01), purge de rétention automatisée, exclusion `is_test` dans les flux
existants, Web Yunicity, production, déploiement, activation Preview.

## Definition of Done

Critères du ticket § 4 prouvés par tests ; ADR `APPROVED` ; revue sécurité humaine ; PR
par lot ; aucune migration distante ni activation sans décision.

# 5. UX / UI

Backend uniquement. Contrat d'états pour le client mobile (Yunimobile 0015C) :

| Résultat API | État client (FM-08) |
|---|---|
| 201 `posted` | `success` |
| 200 `already_processed` | `success` « déjà enregistrée » (aucun doublon) |
| 4xx motif métier | `error` / refus explicite, nouveau scan possible |
| 429 | `error` « trop de tentatives » |
| délai, réseau perdu, 5xx | `uncertain` côté client → `GET …/operations/{id}` |

# 6. Architecture technique

## Modèle de données

Voir ADR § 3 (sept tables + `users.is_test`) et § 4 (machines d'états).

## Endpoints

Préfixe `/api/v1`. Toutes les routes : **404** si `PRESENCE_VALIDATION_ENABLED=false`.
Identifiants (QR, code) **uniquement dans le corps** de requêtes POST.

### Participant

#### `POST /passport/me/presence-session`

Réponse 201 :

```json
{
  "qr_payload": "YNCP2:<jeton opaque>",
  "manual_code": "XXXX-XXXX",
  "expires_at": "2026-11-26T10:01:00Z",
  "refresh_after_seconds": 30
}
```

Erreurs : 401, 403 `PASSPORT_NOT_ACTIVE`, 404 (drapeau ou Passport absent), 429.

Précisions (amendements CTO D1 à D4 de 01B, 2026-11-27) :

- Passport absent : `404 PASSPORT_NOT_FOUND`, code existant du domaine Passport.
- Compte suspendu : `403 ACCOUNT_SUSPENDED` ; suppression du compte demandée : `403
  ACCOUNT_PENDING_DELETION`. Ces deux codes existants sont renvoyés par l'authentification
  partagée, avant toute logique de présence (correction P3-2 de la revue 01B).
- Débit dépassé, par utilisateur ou par IP : `429 RATE_LIMITED`, code existant.
- Plafond de 3 sessions vivantes atteint : `429 PRESENCE_SESSION_LIMIT_REACHED`, avec
  l'en-tête `Retry-After` en secondes jusqu'à la première expiration d'une session
  vivante (arrondi au supérieur, minimum 1).
- Redis indisponible : `503 RATE_LIMIT_BACKEND_UNAVAILABLE`, code existant ; aucune
  session créée.
- Trois collisions d'unicité consécutives sur les condensats : `503
  PRESENCE_SESSION_UNAVAILABLE` ; aucune session créée.
- Réponse 201 : en-têtes `Cache-Control: no-store` et `Pragma: no-cache`. `expires_at` est
  calculé par PostgreSQL (`clock_timestamp()` + 60 s) après le verrou du Passport.
- Aucune réponse d'erreur ne contient de jeton, de code ni de condensat.

### Agent

Règles communes aux routes agent (arbitrages CTO E1 à E12 et règle C5 de 01C,
2026-11-28) :

- **Corps lu par un parseur local sécurisé** (C5), jamais par la validation automatique :
  lecture bornée, décodage JSON et validation dans le domaine présence. Tout corps mal
  formé (JSON invalide, enveloppe incorrecte, clé inconnue ou manquante, mauvais type,
  valeur trop longue, `client_operation_id` qui n'est pas un UUID v4) → `422
  PRESENCE_CREDENTIAL_INVALID`, **sans aucun fragment de la requête** dans la réponse ou
  les journaux, et sans opération enregistrée.
- Campagne inconnue ou agent non affecté (ou révoqué) → même `403
  PRESENCE_AGENT_NOT_ASSIGNED`, sans lecture de l'identifiant ni écriture (E7, E12).
  - Affectation déjà inactive au contrôle initial : `403` **avant** toute recherche
    de l'identifiant, y compris au début de chaque nouvelle tentative interne de la
    confirmation.
  - Affectation révoquée **pendant** la confirmation (nuance E7 acceptée par le CTO,
    2026-11-30) : l'identifiant a pu être recherché en interne ; la revérification
    sous verrou renvoie le même `403` fixe, sans aucune donnée de session dans la
    réponse et sans écriture.
- Compte participant indisponible ou Passport non actif → `PASSPORT_NOT_ACTIVE` (E8).
- Format d'erreur Yunicity conservé (E4) : `{ "detail", "code", "errors", … }` ; les
  métadonnées `operation_id` et `replayed` sont ajoutées au même niveau pour un refus
  métier de confirmation enregistré.
- Ordre des contrôles d'une route `POST` : authentification → débit par agent →
  lecture bornée du corps → affectation → analyse du corps → débit des codes manuels →
  traitement. Le corps n'est lu qu'après l'authentification et le débit, n'est analysé
  qu'après l'affectation, et son contenu brut n'est jamais journalisé.
- Confirmation : le compte de l'agent est **revérifié sous verrou** au début de la
  transaction (A1). S'il est devenu indisponible depuis l'authentification, la réponse
  est celle de l'authentification (`401 UNAUTHORIZED` si le compte n'existe plus, `403
  ACCOUNT_PENDING_DELETION`, `403 ACCOUNT_SUSPENDED`), sans opération enregistrée.
- Débit (E11) : 600 / h par agent, partagés entre `resolve`, `confirmations` et la
  relecture d'opération ; 30 / 10 min par agent pour les identifiants manuels (`resolve`
  et `confirmations`). Valeurs configurables (`PRESENCE_AGENT_LIMIT_PER_HOUR`,
  `PRESENCE_MANUAL_CREDENTIAL_LIMIT_PER_10_MIN`), avec défauts : aucune nouvelle variable
  obligatoire. Redis indisponible → `503`, aucune écriture.
- Réponses : `Cache-Control: no-store` et `Pragma: no-cache`.

#### `GET /presence/campaigns/assigned`

`[{ "id", "title", "city", "status", "presence_opens_at", "presence_closes_at", "is_test" }]`

Affectations `active` uniquement ; campagnes `archived` exclues ; campagnes `closed`
visibles comme historique (E9). Tri par `presence_opens_at`.

#### `POST /presence/campaigns/{campaign_id}/resolve`

Corps : `{ "credential": { "type": "qr" | "manual", "value": "…" } }`

Réponse 200 (notation : `a | b` = une des valeurs) :

```text
{
  "participant": { "display_name": "…", "initial": "D", "passport_masked": "•••• 1234" },
  "registration_status": "confirmed" | "cancelled" | "none",
  "presence_status": "none" | "already_present",
  "eligible": true,
  "reason_code": null
}
```

Données affichées (E6, arbitrage définitif du 2026-11-28). `display_name` et `full_name`
sont comparés après normalisation : NFC, espaces fusionnés, espaces de bord retirés,
casse ignorée.

- `display_name` du profil non vide et **différent** de `full_name` : il est renvoyé
  (normalisé). L'inscription initialise ce champ avec le nom complet : ce cas retombe
  donc sur la règle suivante.
- Sinon, `full_name` d'au moins deux mots : `display_name` = **premier mot**, `initial`
  = première lettre du **dernier mot** (en majuscule).
- Sinon (`full_name` d'un seul mot ou vide) : `display_name = null` et `initial = null`.
- `initial` ne dépend que de `full_name` (E6 d'origine) : elle est aussi renvoyée avec
  un pseudonyme, dès que `full_name` compte au moins deux mots.
- `full_name` n'est **jamais** renvoyé tel quel.
- `passport_masked` = `•••• ` suivi des **quatre derniers** caractères du numéro de
  Passport, `null` si le numéro en compte moins de quatre ; il reste le moyen de
  distinguer le participant.

Lecture seule, sans verrou ni audit en base. Mêmes contrôles et même ordre que la
confirmation. Refus **sans aperçu** (erreur) : campagne non ouverte (`409`), hors fenêtre
(`409`), identifiant inconnu (`422`), expiré (`410`), auto-validation (`403`), Passport ou
compte inactif (`403`), identifiant déjà consommé sans présence dans cette campagne
(`409`). Réponse **200 avec aperçu** : inscription absente (`eligible: false`,
`reason_code: PRESENCE_NOT_REGISTERED`), annulée (`eligible: false`, `reason_code:
PRESENCE_REGISTRATION_CANCELLED`), présence déjà enregistrée (`presence_status:
already_present`, `eligible: false`, `reason_code: null`), ou éligible.

#### `POST /presence/campaigns/{campaign_id}/confirmations`

Corps : `{ "client_operation_id": "<uuid v4>", "credential": { "type": "qr" | "manual", "value": "…" } }`

- 201 : `{ "operation_id", "result": "posted", "presence_id", "validated_at", "replayed": false }`
- 200 : `{ "operation_id", "result": "already_processed", "presence_id", "validated_at", "replayed": false }`
- `validated_at` est l'instant de consommation de l'identifiant, toujours compris dans la
  fenêtre de présence (`presence_opens_at <= validated_at < presence_closes_at`).
- 4xx (refus métier enregistré, E3 et E4) : `{ "detail", "code", "errors", "operation_id",
  "replayed": false }`.
- Rejeu (même clé, même charge) : statut et corps d'origine, `replayed: true`, y compris
  pour un refus. **Chaque nouveau scan utilise une nouvelle `client_operation_id`** (E3).
  L'identité de la réponse rejouée est garantie, **sauf pour les références effacées
  ultérieurement au titre de la suppression des données** : si la présence a disparu
  avec le compte du participant, le rejeu renvoie `presence_id: null`.
- Un rejeu exige toujours un agent autorisé **au moment du rejeu**, y compris après une
  course sur la même clé : compte supprimé → `401 UNAUTHORIZED`, compte suspendu ou en
  suppression → `403` (codes de l'authentification), affectation révoquée → `403
  PRESENCE_AGENT_NOT_ASSIGNED`. Aucune écriture dans ces cas.
- `503 PRESENCE_CONFIRMATION_BUSY` (décision CTO du 2026-11-30) : des modifications
  staff concurrentes ont empêché de stabiliser la confirmation après deux nouvelles
  tentatives internes. Corps `{ "detail", "code", "errors" }`, sans
  `operation_id` : **rien n'est enregistré** (aucune opération, aucune présence) et
  l'identifiant n'est **pas consommé**. Le client **réessaie avec la même
  `client_operation_id`** et le même identifiant : c'est une première demande pour le
  serveur. Pas d'en-tête `Retry-After` (le format d'erreur global n'est pas modifié).
- Une session expirée encore présente renvoie `410 PRESENCE_CREDENTIAL_EXPIRED` ; déjà
  purgée par l'émission 01B, `422 PRESENCE_CREDENTIAL_INVALID`. Le client traite les deux
  par un nouveau scan (E2).
- `is_test` : aucun blocage dans 01C entre participant et campagne ; suivi obligatoire
  avant le pilote réel (E10).

#### `GET /presence/campaigns/{campaign_id}/operations/{client_operation_id}`

200 `{ "operation_id", "result", "reason_code", "presence_id", "recorded_at" }` ou 404
`PRESENCE_OPERATION_NOT_FOUND`. Restreint à l'agent auteur de l'opération, dont
l'affectation doit être `active` (E12) : la clé d'un autre agent répond 404.

**Consommateur mobile (E4, E12)** : ce contrat (format d'erreur, nouvelle clé par scan,
`EXPIRED` ou `INVALID` → nouveau scan, état `uncertain` relevé par cette route, agent
révoqué sans relecture) est à reporter dans `YUNIMOBILE-0015C`.

### Staff (`moderation.manage` ou `system.admin`)

| Méthode | Route | Effet |
|---|---|---|
| POST | `/admin/presence/campaigns` | créer (`draft`) |
| GET | `/admin/presence/campaigns` | lister (paginé) |
| PATCH | `/admin/presence/campaigns/{campaign_id}/status` | transition d'état |
| PUT | `/admin/presence/campaigns/{campaign_id}/registrations/{user_id}` | `confirmed` / `cancelled` |
| PUT | `/admin/presence/campaigns/{campaign_id}/agents/{user_id}` | `active` / `revoked` |
| PUT | `/admin/presence/users/{user_id}/test-flag` | `is_test` vrai / faux |

### Codes d'erreur (stables)

| Code | HTTP |
|---|---|
| `PRESENCE_AGENT_NOT_ASSIGNED` | 403 |
| `PRESENCE_SELF_VALIDATION_FORBIDDEN` | 403 |
| `PASSPORT_NOT_ACTIVE` | 403 |
| `PRESENCE_CAMPAIGN_NOT_OPEN` | 409 |
| `PRESENCE_OUTSIDE_WINDOW` | 409 |
| `PRESENCE_NOT_REGISTERED` | 409 |
| `PRESENCE_REGISTRATION_CANCELLED` | 409 |
| `PRESENCE_CREDENTIAL_INVALID` | 422 |
| `PRESENCE_CREDENTIAL_EXPIRED` | 410 |
| `PRESENCE_CREDENTIAL_USED` | 409 |
| `IDEMPOTENCY_KEY_REUSED` | 409 |
| `PRESENCE_OPERATION_NOT_FOUND` | 404 |
| `PRESENCE_INVALID_TRANSITION` | 409 |
| `PRESENCE_CAMPAIGN_NOT_FOUND` | 404 |
| `ORGANIZATION_NOT_FOUND` | 404 |
| `EVENT_NOT_FOUND` | 404 |
| `USER_NOT_FOUND` | 404 |
| `RATE_LIMITED` (existant) | 429 |
| `PRESENCE_SESSION_LIMIT_REACHED` (D1 de 01B) | 429, avec `Retry-After` |
| `PASSPORT_NOT_FOUND` (existant) | 404 |
| `ACCOUNT_SUSPENDED` (existant, authentification) | 403 |
| `ACCOUNT_PENDING_DELETION` (existant, authentification) | 403 |
| `RATE_LIMIT_BACKEND_UNAVAILABLE` (existant) | 503 |
| `PRESENCE_SESSION_UNAVAILABLE` | 503 |
| `PRESENCE_CONFIRMATION_BUSY` (confirmation, réessayable avec la même clé) | 503 |

`ORGANIZATION_NOT_FOUND` et `EVENT_NOT_FOUND` : création de campagne avec une organisation
ou un événement inexistant. `USER_NOT_FOUND` : inscription, affectation ou `is_test` visant
un utilisateur inexistant. `PRESENCE_CAMPAIGN_NOT_FOUND` : campagne inconnue sur les routes
staff (amendement CTO, 2026-11-26).

## Migrations

- `20261126_0067_passport_presence` — additive, réversible (ADR § 11).
- `20261126_0068_users_flags_no_server_default` — **convergence** : retire un éventuel
  `DEFAULT` résiduel sur `users.is_system_account` et `users.force_password_reset`, sans
  réécriture de lignes ; `downgrade` no-op motivé (ADR § 11, amendement D1/D3).

# 7. Sécurité & conformité

- Zone rouge : jetons porteurs, autorisations, PII, migration → revue sécurité humaine.
- Modèle de menace : ADR § 9 (STRIDE).
- Données minimisées (B6) ; aucun IP ni User-Agent stocké (B9) ; aucun secret dans Git,
  logs, URL, réponses d'erreur ; poivre dédié par environnement.
- Débit : émission de session 150 / h / utilisateur ; résolution et confirmation
  600 / h / agent ; identifiants manuels 30 / 10 min / agent (valeurs initiales,
  configurables, à confirmer en MEASURE).
- Amendements CTO de 01B (2026-11-27) :
  - **D1** : au plus 3 sessions vivantes par Passport, contrôlées sous le verrou du
    Passport.
  - **D2** : `REDIS_URL` obligatoire dès que le drapeau est actif, dans tous les
    environnements (refus au démarrage) ; Redis indisponible → `503`, aucune session.
  - **D3** : émission de session limitée à 600 / h par IP, à titre de **protection
    secondaire uniquement**. Ce n'est pas une garantie de sécurité tant que la confiance
    accordée à `X-Forwarded-For` sur Railway n'est pas prouvée
    (`PROXY-TRUSTED-CLIENT-IP-01`). La clé de comptage est
    `HMAC(RATE_LIMIT_KEY_PEPPER, "presence-ip:" + IP)`, jamais l'IP en clair. Drapeau
    actif : `RATE_LIMIT_KEY_PEPPER` d'au moins 32 caractères, différent de
    `PRESENCE_TOKEN_PEPPER`, `JWT_SECRET_KEY` et `REFRESH_TOKEN_PEPPER`, sinon refus au
    démarrage (correction P3-1 de la revue 01B).
  - **D4** : horloge PostgreSQL `clock_timestamp()` pour l'expiration et la
    consommation (ADR § 6).

# 8. Performance & observabilité

- Index : clés étrangères, `presence_sessions.expires_at`, `presence_operations.created_at`.
- Logs structurés sans secret : `presence_session_issued`, `presence_resolve`,
  `presence_confirmation` (résultat, motif, identifiants internes seulement).

# 9. Tests

- Unitaires : génération (entropie, alphabet, indépendance jeton / code), normalisation du
  code, HMAC avec séparation de domaine, empreinte, machines d'états.
- Intégration (`httpx` + base de test isolée) : drapeau 404, autorisations (non-staff,
  non affecté, révoqué), fenêtre (avant, pendant, après, bornes), campagne non ouverte,
  inscription absente / annulée, jeton expiré / consommé / inconnu, auto-validation,
  double scan, rejeu, clé réutilisée, statut d'opération, minimisation de `resolve`.
- Concurrence : deux confirmations simultanées pour un même participant → **une** présence.
- Effets : aucune ligne `yuni_transactions`, réputation, défi, tampon ou remise ; test
  statique d'imports.
- Secrets : jeton et code absents des logs capturés et des réponses d'erreur.
- Migration : `upgrade` puis `downgrade` sur base de test.

# 10. Rollout & métriques

- Déploiement : code fusionné avec drapeau `false` → aucun effet. Activation Preview après
  validation, poivre provisionné, comptes `is_test`.
- Métriques (MEASURE) : taux inscription → présence ; refus par motif ; délai résolution →
  confirmation ; `already_processed` ; 429.
- Rollback : drapeau `false`, puis `downgrade` si nécessaire (ADR § 11).

# 11. Open questions

- Purge de rétention (12 mois / 30 jours `is_test`) : ticket de suivi avant production.
- Exclusion `is_test` dans les flux existants de récompense et dans les exports futurs.
- Valeurs de débit définitives après mesure Preview.

# 12. Historique

| Date | Changement |
|---|---|
| 2026-11-26 | Création (DESIGN) — arbitrages CTO B1–B13 |
| 2026-11-26 | Amendement sur arbitrage CTO provisoire : codes 404 staff (§ 6), migration de convergence `0068` (§ 6). Statut **inchangé** (`DESIGN`) ; gates § 13 **non cochées**, arbitrées individuellement après les résultats de vérification. |
| 2026-11-27 | GO BUILD formel (CTO, Product Authority et Architecture Authority) : statut **APPROVED**, phase **BUILD** ; six gates § 13 approuvées individuellement et cochées, preuves et réserves consignées ; `PRESENCE_CAMPAIGN_NOT_FOUND` (404) approuvé dans le contrat. Ni fusion ni déploiement Preview autorisés. |
| 2026-11-27 | Amendements CTO D1 à D4 du lot 01B (§ 3, § 6, § 7) : plafond de 3 sessions vivantes et `429 PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After` ; `REDIS_URL` obligatoire si le drapeau est actif ; limite par IP de 600 / h, secondaire uniquement ; horloge `clock_timestamp()`. Codes documentés : `PASSPORT_NOT_FOUND`, `RATE_LIMIT_BACKEND_UNAVAILABLE` (existants) et `PRESENCE_SESSION_UNAVAILABLE`. Statut et phase **inchangés**. |
| 2026-11-27 | Corrections de la revue 01B (option A du CTO). P3-1 : domaine `presence-ip:` pour la clé IP et exigences sur `RATE_LIMIT_KEY_PEPPER` (§ 7). P3-2 : codes `403 ACCOUNT_SUSPENDED` et `403 ACCOUNT_PENDING_DELETION` documentés (§ 6). Statut et phase **inchangés**. |
| 2026-11-28 | Arbitrages CTO E1 à E12 et règle C5 du lot 01C (§ 6) : parseur local sans écho, format d'erreur Yunicity avec `operation_id` et `replayed`, nouvelle clé par scan, `EXPIRED` / `INVALID`, données affichées par `resolve`, liste `assigned`, débits agent, `is_test` sans blocage, contrat à reporter dans `YUNIMOBILE-0015C`. Statut et phase **inchangés**. |
| 2026-11-28 | Arbitrage CTO E6 définitif (§ 6) : `display_name` du profil ignoré s'il est égal au nom complet normalisé ; `display_name` et `initial` à `null` pour un nom d'un seul mot ; jamais `full_name`. Choix de conception validés : `403` sans aperçu pour un participant inactif, ordre de lecture et d'analyse du corps, rejeu avec `presence_id: null` après suppression des données. Statut et phase **inchangés**. |
| 2026-11-28 | Revue CTO de `e824f6bb` : O1 (erreurs aplaties) et O2 (initiale avec pseudonyme) confirmés, déjà décrits au § 6. Correction P1 : `validated_at` = instant de consommation, toujours dans la fenêtre (§ 6). Statut et phase **inchangés**. |
| 2026-11-28 | Revue CTO de `ab596b53`, A1 option C : compte de l'agent revérifié sous verrou au début de la confirmation, avec les réponses de l'authentification et sans opération (§ 6). Statut et phase **inchangés**. |
| 2026-11-29 | Revue CTO de `19b7f6c7` : un rejeu, y compris après une course sur la même clé, exige un agent autorisé au moment du rejeu (§ 6). Statut et phase **inchangés**. |
| 2026-11-30 | Décisions CTO sur `466f9360` (§ 6) : code dédié `503 PRESENCE_CONFIRMATION_BUSY`, sans écriture, réessayable avec la même `client_operation_id` (aucun code existant ne décrit ce cas) ; nuance E7 pour une révocation concurrente. Statut et phase **inchangés**. |

# 13. BMAD

## BUILD — gates (cocher avant premier commit code)

Six gates approuvées individuellement par le CTO (Product Authority et Architecture
Authority), GO BUILD du 2026-11-27. Cette approbation autorise les commits et la
publication de la PR ; elle ne vaut **ni** autorisation de fusion **ni** de déploiement
Preview.

- [x] PRD validé (sections 1–6 complètes) — *preuve* : sections renseignées, § 6 complété
  (quatre codes 404 staff, migration `0068`) ; *réserve* : purge de rétention, exclusion
  `is_test` des flux existants et débits renvoyés aux tickets de suivi (§ 11).
- [x] Architecture identifiée (§ 6, ADR) — *preuve* : ADR § 2 amendé pour `0068`, ADR
  `APPROVED` (D1).
- [x] Risques identifiés (§ 2, § 7, ADR § 9) — *preuve* : ADR § 9 avec les trois risques D1
  et la limite D7 ; *réserve* : `is_test` sans effet dans les anciens flux de récompense,
  suivi obligatoire avant pilote réel.
- [x] Permissions / authZ définies (§ 6, ADR § 5) — *preuve* : D4 ; tests anonyme 401 et
  non-staff 403 sur les six routes staff, sans écriture ; *réserve* : `422 json_invalid`
  avant authentification pour un JSON syntaxiquement malformé, accepté (D7, ADR § 9).
- [x] Endpoints + contrats définis (§ 6) — *preuve* : § 6, codes d'erreur 404 staff ;
  *réserve* : corps de réponse staff non détaillés ici (l'implémentation et ses tests font
  foi : indicateur `changed`, pagination 20 par défaut, 50 au plus).
- [x] Modèle DB + migration planifiés (ADR § 3, § 11) — *preuve* : inventaire des index,
  `0067` et `0068`, retour arrière ; tests de migration et de parité modèle / schéma migré ;
  *réserve* : revue satisfaisante de `0067` et `0068` = condition de fusion.

## MEASURE — métriques cibles

| Domaine | Métrique | Cible | Mesuré le |
|---|---|---|---|
| Produit | inscription → présence | à fixer avec le pilote | |
| Technique | p95 confirmation, taux 5xx | < 300 ms, < 0,5 % | |
| Sécurité | 429, refus par motif | suivi | |

## ANALYZE / DECIDE

À compléter après recette Preview.
