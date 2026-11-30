# ADR-PASSPORT-PRESENCE-01 — Validation de présence par agent affecté

| Champ | Valeur |
|---|---|
| Statut | **APPROVED** — Architecture Authority (CTO), GO BUILD du 2026-11-27, avec les amendements D1 à D7 (DOC-GOV-01 § 2.2) |
| Date | 2026-11-26 |
| Ticket | `docs/workflow/tickets/PASSPORT-PRESENCE-01.md` |
| PRD | `docs/prd/PRD-PASSPORT-PRESENCE-01-validation-presence.md` |
| Base | `ea1edf11` (`feat/c3-videos-refonte-final`) |
| Zone rouge | jetons porteurs · autorisations · PII · migration |

## 1. Contexte (faits, `ea1edf11`)

- Aucune notion de campagne, d'inscription, de présence ni d'agent. `EventInterest` est un
  signal d'intérêt, pas une inscription (B4/D4).
- QR Passport `YNCP1:<qr_token>` : jeton **statique**, stocké **en clair**
  (`passports.qr_token`, unique), utilisé par la remise partenaire (`/scan/resolve`,
  `/scan/redeem`). Des jetons ont été exposés à un service QR tiers
  (`PASSPORT-QR-THIRD-PARTY-01`) ; rotation préparée, non exécutée
  (`PASSPORT-QR-TOKEN-ROTATION-01`). **Hors de cet ADR (B12).**
- `/passport/stamps/claim` : auto-tampon par le participant ; **exclu** comme preuve de
  présence.
- Garde staff existante : `require_any_permission("moderation.manage", "system.admin")`.
- Audit persistant existant : tables `*_admin_actions` (ex. `passport_admin_actions`).
- Idempotence existante : `posts.client_request_id` + empreinte serveur
  (`post_idempotency.compute_request_fingerprint`) + index unique `(author_id,
  client_request_id)`.
- Limitation de débit : Redis `INCR` + `EXPIRE` atomique (`app/core/rate_limit.py`).
- Migrations : Alembic, tête `20261103_0066`, verrou consultatif dans `alembic/env.py`.

## 2. Décision

Créer un domaine **`presence`** indépendant de la remise et des récompenses :

1. Entités dédiées (§ 3) ; aucune table existante modifiée sauf l'ajout additif
   `users.is_test` et la migration de **convergence** `20261126_0068` (§ 11), qui
   retire un éventuel `DEFAULT` résiduel sur `users.is_system_account` et
   `users.force_password_reset` sans réécrire aucune ligne ni changer le schéma
   canonique (amendement CTO D1/D3, 2026-11-26).
2. Le participant obtient une **session éphémère** contenant un jeton QR `YNCP2:` opaque
   et un **code manuel** distinct, tous deux stockés **uniquement sous forme HMAC**.
3. Un **agent affecté** à la campagne résout puis confirme ; l'autorisation de l'agent est
   vérifiée **avant** toute recherche de jeton (anti-oracle, comme
   `SCAN-RESOLVE-TOKEN-ORACLE-01`).
4. La confirmation est **idempotente** (clé client + empreinte), crée **au plus une**
   présence par participant et campagne, **consomme** la session dans la même
   transaction et écrit une ligne d'audit immuable.
5. Tout le domaine est derrière `PRESENCE_VALIDATION_ENABLED=false` (404 si désactivé).
6. **Aucun** appel aux hooks Yunimoney, réputation, défis, tampons ou remise.

### Alternatives rejetées

| Alternative | Raison du rejet |
|---|---|
| Réutiliser `YNCP1` / `/scan/*` | Jeton statique exposé, sémantique remise, effets Yunimoney (B12, D6) |
| Jeton signé (JWT/HMAC) sans état | Rejeu et consommation unique exigent un état ; clé de signature partagée à éviter (le JWT tampon réutilise `jwt_secret_key`) |
| Code manuel = préfixe du jeton QR | Interdit (B7) : la capture du QR révélerait le code et inversement |
| Étendre `local_events` | Une campagne a des règles propres (organisation obligatoire, fenêtre, agents, `is_test`) (B2) |
| Inscription publique dans ce lot | Hors périmètre (B3, PILOT-04) |

## 3. Modèle de données

Toutes les clés primaires sont des UUID ; horodatages `timestamptz` (UTC).

**Règle d'indexation (amendement D1)** : **toute clé étrangère est indexée**, soit par un
index dédié `ix_<table>_<colonne>`, soit parce qu'elle est la première colonne d'une
contrainte d'unicité. Les tableaux ci-dessous restent la référence des contraintes ;
l'inventaire exhaustif des index est le suivant.

| Table | Index dédiés | FK couverte par la première colonne d'une unicité |
|---|---|---|
| `presence_campaigns` | `organization_id`, `local_event_id`, `status`, `created_by_user_id` | — |
| `presence_registrations` | `user_id`, `changed_by_user_id` | `campaign_id` (`uq_presence_registrations_campaign_user`) |
| `presence_agent_assignments` | `agent_user_id`, `changed_by_user_id` | `campaign_id` (`uq_presence_agent_assignments_campaign_agent`) |
| `presence_sessions` | `passport_id`, `user_id`, `expires_at` | — (`qr_token_hmac`, `manual_code_hmac` : uniques) |
| `presence_records` | `participant_user_id`, `registration_id`, `agent_user_id` | `campaign_id` (`uq_presence_records_campaign_participant`) |
| `presence_operations` | `campaign_id`, `participant_user_id`, `presence_id`, `created_at` | `agent_user_id` (`uq_presence_operations_agent_client_operation`) |
| `presence_admin_actions` | `action`, `actor_user_id`, `campaign_id`, `target_user_id` | — |

### `presence_campaigns`

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `organization_id` | uuid | **NOT NULL**, FK `organizations.id` `ON DELETE RESTRICT`, index |
| `local_event_id` | uuid | NULL, FK `local_events.id` `ON DELETE SET NULL` |
| `city` | varchar(128) | NOT NULL |
| `title` | varchar(160) | NOT NULL |
| `status` | varchar(16) | NOT NULL, défaut `draft`, CHECK `status IN ('draft','open','closed','archived')`, index |
| `presence_opens_at` | timestamptz | NOT NULL |
| `presence_closes_at` | timestamptz | NOT NULL ; CHECK `presence_closes_at > presence_opens_at` |
| `is_test` | boolean | NOT NULL, défaut `false` |
| `created_by_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `created_at`, `updated_at` | timestamptz | NOT NULL |

### `presence_registrations`

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `campaign_id` | uuid | NOT NULL, FK `presence_campaigns.id` `ON DELETE RESTRICT` |
| `user_id` | uuid | NOT NULL, FK `users.id` `ON DELETE CASCADE`, index |
| `status` | varchar(16) | NOT NULL, CHECK `IN ('confirmed','cancelled')` |
| `status_changed_at` | timestamptz | NOT NULL |
| `changed_by_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `created_at`, `updated_at` | timestamptz | NOT NULL |
| | | **UNIQUE (`campaign_id`, `user_id`)** |

### `presence_agent_assignments`

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `campaign_id` | uuid | NOT NULL, FK `presence_campaigns.id` `ON DELETE RESTRICT` |
| `agent_user_id` | uuid | NOT NULL, FK `users.id` `ON DELETE CASCADE`, index |
| `status` | varchar(16) | NOT NULL, CHECK `IN ('active','revoked')` |
| `status_changed_at` | timestamptz | NOT NULL |
| `changed_by_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `created_at`, `updated_at` | timestamptz | NOT NULL |
| | | **UNIQUE (`campaign_id`, `agent_user_id`)** |

### `presence_sessions` (session éphémère du participant)

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `passport_id` | uuid | NOT NULL, FK `passports.id` `ON DELETE CASCADE`, index |
| `user_id` | uuid | NOT NULL, FK `users.id` `ON DELETE CASCADE` |
| `qr_token_hmac` | char(64) | NOT NULL, **UNIQUE** |
| `manual_code_hmac` | char(64) | NOT NULL, **UNIQUE** |
| `expires_at` | timestamptz | NOT NULL, index |
| `consumed_at` | timestamptz | NULL |
| `created_at` | timestamptz | NOT NULL |

Le jeton et le code **ne sont jamais stockés en clair** ; ils ne sont renvoyés qu'une fois,
à l'émission.

### `presence_records` (la présence)

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `campaign_id` | uuid | NOT NULL, FK `presence_campaigns.id` `ON DELETE RESTRICT` |
| `participant_user_id` | uuid | NOT NULL, FK `users.id` `ON DELETE CASCADE` |
| `registration_id` | uuid | NOT NULL, FK `presence_registrations.id` `ON DELETE RESTRICT` |
| `agent_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `source` | varchar(8) | NOT NULL, CHECK `IN ('scan','manual')` |
| `validated_at` | timestamptz | NOT NULL |
| | | **UNIQUE (`campaign_id`, `participant_user_id`)** |

### `presence_operations` (idempotence + audit des validations — en ajout seulement)

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK (identifiant d'opération) |
| `campaign_id` | uuid | NOT NULL, FK `presence_campaigns.id` `ON DELETE RESTRICT`, index |
| `agent_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` (la suppression d'un compte agent ne doit pas effacer l'audit) ; toujours renseigné à l'insertion |
| `client_operation_id` | uuid | NOT NULL |
| `request_fingerprint` | char(64) | NOT NULL |
| `participant_user_id` | uuid | NULL (inconnu si l'identifiant n'a pas été résolu), FK `users.id` `ON DELETE SET NULL` |
| `presence_id` | uuid | NULL, FK `presence_records.id` `ON DELETE SET NULL` |
| `source` | varchar(8) | NOT NULL, CHECK `IN ('scan','manual')` |
| `result` | varchar(24) | NOT NULL, CHECK `IN ('posted','already_processed','rejected')` |
| `reason_code` | varchar(48) | NULL (obligatoire si `rejected`) |
| `created_at` | timestamptz | NOT NULL, index |
| | | **UNIQUE (`agent_user_id`, `client_operation_id`)** |

`uncertain` n'existe **pas** en base (état client). `failed` (erreur serveur) ne laisse
**aucune** ligne : la transaction est annulée.

### `presence_admin_actions` (audit staff — modèle ADMIN-03B)

| Colonne | Type | Contraintes |
|---|---|---|
| `id` | uuid | PK |
| `action` | varchar(48) | NOT NULL, index (`campaign_created`, `campaign_status_changed`, `registration_set`, `agent_assignment_set`, `user_test_flag_set`) |
| `actor_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `campaign_id` | uuid | NULL, FK `presence_campaigns.id` `ON DELETE SET NULL` |
| `target_user_id` | uuid | NULL, FK `users.id` `ON DELETE SET NULL` |
| `previous_value`, `new_value` | varchar(32) | NULL |
| `created_at` | timestamptz | NOT NULL |

### Colonne ajoutée

`users.is_test boolean NOT NULL DEFAULT false` (métadonnée seule sous PostgreSQL ≥ 11).

## 4. Machines d'états

- **Campagne** : `draft → open → closed → archived` ; `draft → archived`. Toute autre
  transition → `409 PRESENCE_INVALID_TRANSITION`. Validation possible **si et seulement
  si** `status = open` **et** `presence_opens_at ≤ now_utc < presence_closes_at` (heure
  serveur UTC, aucune tolérance — B8).
- **Inscription** : `confirmed ⇄ cancelled` (staff uniquement). Seule `confirmed` rend
  éligible.
- **Affectation** : `active ⇄ revoked` (staff uniquement). Seule `active` autorise.
- **Session** : `émise → consommée` ou `émise → expirée` (60 s). Plusieurs sessions
  vivantes possibles pour un même Passport (la précédente reste valable jusqu'à son
  expiration, pour ne pas invalider un QR en cours de lecture lors du renouvellement à
  30 s) ; les sessions expirées du Passport sont supprimées à chaque émission.
  **Plafond (amendement CTO D1 de 01B, 2026-11-27)** : au plus **3** sessions vivantes par
  Passport, une session vivante vérifiant `consumed_at IS NULL AND expires_at >
  clock_timestamp()`. Le plafond est contrôlé **sous le verrou du Passport** (`SELECT …
  FROM passports … FOR UPDATE`), après la purge. Au-delà : `429
  PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After`, égal au nombre de secondes jusqu'à la
  **première** expiration parmi les sessions vivantes (arrondi au supérieur, minimum 1).
  Aucune session encore vivante n'est invalidée, et la réponse ne contient ni jeton ni
  condensat.
- **Présence** : `posted`, immuable (correction = hors périmètre, OPS-01).
- **Opération** : `posted | already_processed | rejected`, immuable.

## 5. Autorisations

| Action | Qui | Contrôle |
|---|---|---|
| Émettre une session | participant authentifié | Passport `active`, utilisateur actif |
| Lister ses campagnes | agent | affectations `active` |
| Résoudre / confirmer / relire une opération | agent | affectation `active` **vérifiée avant** la recherche de l'identifiant ; refus `403 PRESENCE_AGENT_NOT_ASSIGNED`, identique pour une campagne inconnue (E7 de 01C), sans lecture de l'identifiant ni écriture ; une révocation **concurrente** de la confirmation peut être vue après une recherche interne de la session, toujours avec ce `403` fixe et sans écriture (nuance E7, § 7) ; un agent révoqué ne relit plus ses opérations (E12) |
| Auto-validation | — | `participant_user_id == agent_user_id` → `403 PRESENCE_SELF_VALIDATION_FORBIDDEN` (scan **et** code) |
| Campagnes, inscriptions, affectations, `is_test` | staff (`moderation.manage` ou `system.admin`) | garde existante + audit `presence_admin_actions` |

Aucun rôle d'agent global ; aucune route d'administration hors staff.

## 6. Jeton QR et code manuel

- **Jeton** : `secrets.token_urlsafe(32)` (256 bits), présenté `YNCP2:<jeton>`.
- **Code manuel** : 8 caractères tirés **indépendamment** par `secrets.choice` dans
  l'alphabet Crockford Base32 `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (40 bits), affiché
  `XXXX-XXXX`. Saisie normalisée : majuscules, suppression des espaces et tirets,
  `I`/`L` → `1`, `O` → `0` ; tout autre caractère → invalide.
- **Stockage** : `HMAC-SHA256(PRESENCE_TOKEN_PEPPER, "qr:" + jeton)` et
  `HMAC-SHA256(PRESENCE_TOKEN_PEPPER, "code:" + code_normalisé)` — séparation de domaine ;
  le poivre rend inutilisable un vol de base pour un code de 40 bits.
- **TTL** : 60 s ; `refresh_after` : 30 s.
- **Horloge (amendement CTO D4 de 01B, 2026-11-27)** : horloge PostgreSQL
  **`clock_timestamp()`**, jamais `now()`. `now()` est figé au début de la transaction :
  une émission ayant attendu le verrou du Passport créerait sinon une session dont une
  partie des 60 s serait déjà écoulée. `expires_at = clock_timestamp() + 60 s` est calculé
  **après** l'acquisition du verrou, par la base, et renvoyé par `RETURNING`. Les
  prédicats d'expiration et de consommation (01C) et les tests de concurrence utilisent
  la même horloge.
- **Consommation** : `UPDATE … SET consumed_at = clock_timestamp() WHERE id = … AND
  consumed_at IS NULL AND expires_at > clock_timestamp()` dans la transaction qui insère
  la présence.
- **Collision des condensats** : `qr_token_hmac` et `manual_code_hmac` sont uniques sur
  toute la table, y compris pour les sessions expirées non encore purgées. Pour le code
  (40 bits), la probabilité de collision au tirage suivant est donc approximativement
  **`N / 2⁴⁰`**, où `N` est le nombre de condensats de code conservés, et non `2⁻⁴⁰`.
  Une violation d'unicité déclenche un nouveau tirage dans un **savepoint**, trois
  tentatives au maximum, sans laisser de ligne ni d'audit partiel ; au-delà, `503` et
  aucune session.
- **Poivre** : variable `PRESENCE_TOKEN_PEPPER` (≥ 32 caractères), **distincte** de
  `JWT_SECRET_KEY` et de `REFRESH_TOKEN_PEPPER`, par environnement, jamais dans Git.
  Drapeau actif sans poivre valide → erreur de configuration au démarrage (même convention
  que `REFRESH_TOKEN_PEPPER`). **Rotation** : changer le poivre invalide toutes les
  sessions vivantes (≤ 60 s d'impact) ; aucune donnée durable n'en dépend.

## 7. Idempotence et concurrence

- `client_operation_id` (UUID v4, généré par le client) **obligatoire** à la confirmation.
- Empreinte (amendement CTO E5 de 01C, 2026-11-28) : **HMAC versionné et séparé**,
  `HMAC-SHA256(PRESENCE_TOKEN_PEPPER, "operation-fingerprint:v1:" + JSON canonique)`, le
  JSON canonique contenant `action`, `campaign_id`, `source` et `credential_hmac`. Aucun
  condensat permettant de rattacher une opération à une session sans le poivre n'est
  stocké. Jamais de secret brut.
- Même clé + même empreinte → **réponse rejouée** (même `operation_id`, même résultat,
  `replayed: true`), y compris pour un refus. Même clé + autre empreinte → `409
  IDEMPOTENCY_KEY_REUSED`. Le client utilise donc une **nouvelle** `client_operation_id` à
  chaque nouveau scan (E3 de 01C).
- Unicité garantie par la base : `UNIQUE (campaign_id, participant_user_id)` sur
  `presence_records` et `UNIQUE (agent_user_id, client_operation_id)` sur
  `presence_operations`. Une `IntegrityError` déclenche une relecture dans une nouvelle
  transaction (`already_processed` ou rejeu), jamais une seconde écriture.
- **Ordre des verrous réellement implémenté (amendement CTO E1 de 01C ; compléments
  après les revues de `e824f6bb`, `ab596b53`, `19b7f6c7` et `c886f870`)**, identique
  pour toute confirmation. Principe du **plan de verrous**, sur **tous** les chemins,
  refus anticipés et rejeux compris : **tout compte `users` référencé par une ligne que
  la confirmation verrouille est verrouillé avant cette ligne**, et **chaque ligne est
  vérifiée dès l'obtention de son verrou, avant l'attente du verrou suivant** ; une
  décision prise sur une lecture sans verrou est reprise sous les verrous.
  1. compte de l'agent (`users`, `FOR SHARE`) et revérification de sa disponibilité ;
  2. découverte **sans verrou** :
     - affectation : inactive → auteur de sa dernière modification, puis affectation,
       verrouillés : `403` avant toute recherche de l'identifiant ;
     - opération existante : rejeu sous les mêmes deux verrous, ou `409` ;
     - statut et fenêtre de la campagne : refus décidé sous les verrous de l'affectation
       et de la campagne, pris après ceux de l'auteur de l'affectation et du créateur de
       la campagne, toujours sans recherche de l'identifiant ;
     - recherche de la session par HMAC : inconnue → `INVALID` sous les mêmes verrous ;
     - comptes référencés par les lignes à verrouiller : créateur de la campagne
       (`created_by_user_id`), créateur de l'événement lié à la campagne (référence
       indirecte, voir ci-dessous), auteurs de la dernière modification de l'affectation
       et de l'inscription (`changed_by_user_id`) ;
  3. compte du participant (`users`, `FOR SHARE`) ;
  4. comptes référencés (`users`, `FOR SHARE`, en une requête triée par identifiant) ;
  5. affectation (`FOR SHARE`), revérifiée : révoquée → `403`, sans écriture ; sinon,
     son auteur doit appartenir au plan ;
  6. campagne (`FOR SHARE`) ; son créateur et le créateur de son événement doivent
     appartenir au plan ;
  7. Passport (`FOR UPDATE`) ; son titulaire doit appartenir au plan ;
  8. nouvelle lecture de la session par son identifiant (`FOR UPDATE`) ; son titulaire
     doit appartenir au plan ;
  9. inscription (`FOR SHARE`) ; son auteur doit appartenir au plan ;
  10. aux étapes 5 à 9, une référence hors du plan (modification staff concurrente) fait
      **recommencer** la tentative **aussitôt**, sans attendre le verrou suivant et sans
      aucune écriture ; au plus deux redémarrages, puis `503
      PRESENCE_CONFIRMATION_BUSY` ;
  11. T1 : une lecture de `clock_timestamp()`, puis toutes les décisions ;
  12. T2 : consommation atomique au moment de l'écriture.
  - **Pourquoi** (revue de `19b7f6c7`, migration 0067) : une suppression définitive
    verrouille sa ligne `users`, puis les lignes qui la référencent, en `CASCADE`
    (passports, sessions, inscriptions, affectations de l'agent) ou en `SET NULL`
    (`presence_campaigns.created_by_user_id`, `presence_agent_assignments.
    changed_by_user_id`, `presence_registrations.changed_by_user_id`). Un participant
    qui a créé la campagne ou modifié l'affectation, ou un membre du staff qui a modifié
    l'inscription et l'affectation, était supprimé dans l'ordre inverse de la
    confirmation. Les interblocages correspondants sont reproduits sur `19b7f6c7`.
  - **Comptes avant lignes** : le compte de l'agent, puis celui du participant, puis
    les comptes référencés, avant l'affectation et la campagne. L'affectation reste
    contrôlée **avant toute recherche de session** (lecture sans verrou, refus confirmé
    sous verrou) et revérifiée sous verrou avant toute écriture.
  - **Plan de verrous sur tous les chemins** (revue de `c886f870`) : les refus
    anticipés (affectation inactive, campagne fermée ou hors fenêtre, identifiant
    inconnu) et les rejeux (opération existante, rejeu après un conflit d'unicité)
    verrouillent eux aussi les comptes référencés avant l'affectation et la campagne.
    Chaque ligne est vérifiée dès l'obtention de son verrou : la tentative ne garde
    jamais une ligne dont un compte référencé n'est pas verrouillé pendant qu'elle
    attend le verrou suivant. Le rejeu après un conflit d'unicité suit la même boucle
    de tentatives, donc la même limite de deux redémarrages.
  - **Dépendance indirecte par l'événement** (revue de `48aa1a27`) : la suppression
    définitive du créateur d'un événement supprime l'événement (`CASCADE` sur
    `local_events.created_by_user_id`), ce qui met à `NULL`
    `presence_campaigns.local_event_id`, donc modifie la ligne de campagne que la
    confirmation tient. Sur `48aa1a27`, avec un créateur devenu auteur de l'inscription
    après la découverte, cette suppression **interbloquait** avec la confirmation
    (`deadlock detected`, suppression annulée), dans les deux ordres possibles des
    déclencheurs `ON DELETE` de `users` (PostgreSQL les exécute dans l'ordre de leur
    nom, qui porte l'OID). Le créateur de l'événement est désormais traité comme une
    référence de la campagne : lu à la découverte, verrouillé avec les autres comptes
    avant les lignes métier, revérifié dès le verrou de la campagne (lecture sans
    verrou de l'événement, dans une requête séparée ; le créateur n'est écrit qu'à la
    création de l'événement). La ligne d'événement n'est pas verrouillée.
  - **Priorité du `403`** : une affectation révoquée sous son verrou donne `403` avant
    la vérification de son auteur. Ce refus n'écrit rien et n'attend aucun autre verrou ;
    il ne provoque donc aucun redémarrage et garde sa priorité, même à la dernière
    tentative (décision CTO sur `466f9360`).
  - **Garde** : un test lit le catalogue PostgreSQL. Toute nouvelle clé étrangère vers
    `users` d'une table verrouillée le fait échouer, et oblige à l'ajouter au plan. Un
    second test, sur le schéma **migré** par Alembic, liste les chaînes indirectes
    `users` →(`CASCADE`) table → table verrouillée : toute nouvelle chaîne le fait
    échouer.
  - **Limite des redémarrages** (décision CTO sur `466f9360`) : 2. Chaque tentative
    vérifie son plan de verrous. Si une référence change encore à la troisième
    tentative, la transaction est annulée et la requête reçoit `503
    PRESENCE_CONFIRMATION_BUSY` : aucune opération, aucune présence, aucune
    consommation de la session. Le client **réessaie avec la même
    `client_operation_id`** : aucune opération n'a été enregistrée sous cette clé, la
    nouvelle tentative est donc traitée comme une première demande. Aucune tentative
    n'est plus exécutée sans vérification, ce qui supprime le risque résiduel
    d'interblocage de la version précédente.
  - **Nuance E7, révocation concurrente** (décision CTO sur `466f9360`) :
    - affectation **déjà inactive** au contrôle initial d'une tentative → `403`
      confirmé sous son verrou, **avant** toute recherche de session. Ce contrôle
      initial ouvre **chaque** tentative, redémarrages compris : une révocation
      validée avant un redémarrage est refusée sans nouvelle recherche ;
    - affectation **révoquée pendant** la tentative, après le contrôle initial : la
      recherche interne de la session a pu avoir lieu. La revérification sous verrou
      (étape 5) renvoie le même `403` fixe, octet pour octet celui d'un agent non
      affecté : aucune donnée de session dans la réponse, aucune écriture, aucune
      consommation. Cette lecture interne est acceptée par le CTO.
  - **Le compte de l'agent est verrouillé et revérifié en premier** (décision A1, option
    C) : une suspension, une demande de suppression ou une suppression définitive de
    l'agent ne peut ni interbloquer la confirmation ni être validée pendant celle-ci.
    Compte devenu indisponible avant l'obtention du verrou : mêmes réponses que
    l'authentification (`401 UNAUTHORIZED` si le compte n'existe plus, `403
    ACCOUNT_PENDING_DELETION`, `403 ACCOUNT_SUSPENDED`), **sans** opération, présence ni
    consommation. Agent et participant identiques : les deux `FOR SHARE` portent sur la
    même ligne dans la même transaction, sans attente, et le refus d'auto-validation
    s'applique.
  - **Aucune session n'est verrouillée avant le Passport** : c'est l'ordre de l'émission
    01B (Passport puis sessions), ce qui exclut l'interblocage avec la purge des sessions
    expirées. Le verrou du Passport sérialise les confirmations d'un même participant ;
    les contraintes uniques restent un filet de sécurité.
  - **Rejeu après un conflit d'unicité de la clé** (revue de `19b7f6c7`) : il a lieu dans
    une **nouvelle** transaction, la précédente ayant libéré ses verrous. Le compte de
    l'agent, l'auteur de l'affectation puis l'affectation sont donc revérifiés sous
    verrou (plan de verrous) avant de relire l'opération. Résultat : rejeu idempotent pour un agent autorisé, `403` si
    l'affectation a été révoquée, `401` si le compte a été supprimé, sans écriture.
  - Audit du 2026-11-28 : aucun flux de l'application ne verrouille `users` puis une ligne
    de présence ou de Passport. Les flux suivants ne verrouillent que `users` et des tables
    hors présence : suspension staff, demande ou annulation de suppression, drapeau de
    test. Le statut admin du Passport et l'émission 01B ne prennent qu'un `KEY SHARE` sur
    `users`, par leurs clés étrangères, compatible avec `FOR SHARE`. L'authentification ne
    fait que lire.
- **Ordre des contrôles (amendement CTO E2 de 01C ; compléments après les revues)**, dans
  une transaction : drapeau → authentification et débit → compte de l'agent revérifié
  sous verrou → affectation (`403` avant toute recherche de l'identifiant) → opération
  existante (rejeu ou `409`) → statut et fenêtre de la campagne → session introuvable
  (`INVALID`) → **tous les verrous restants** (comptes, affectation, campagne, Passport,
  session, inscription) → **une seule lecture de `clock_timestamp()` après le dernier
  verrou** → sur cette horloge : statut et fenêtre de la campagne → session disparue
  (`INVALID`) → auto-validation → expirée (`EXPIRED`) → Passport et compte actifs →
  inscription `confirmed` → présence existante (`already_processed`, sans consommer) →
  session déjà consommée (`USED`) → consommation atomique → insertion de la présence et
  de l'opération `posted` → commit.
  - La consommation atomique compare **une seule valeur** de `clock_timestamp()` à
    l'expiration de la session **et** à la fenêtre de la campagne. Cette valeur devient
    `consumed_at` et `validated_at` de la présence : une présence n'est jamais
    horodatée hors de `opens_at <= t < closes_at`.
  - Une session expirée encore présente renvoie `EXPIRED` ; si 01B l'a déjà purgée,
    `INVALID`. Le client traite les deux par un nouveau scan.

## 8. Audit et rétention

- Chaque validation (y compris `rejected` et `already_processed`) produit **une** ligne
  `presence_operations` : agent, campagne, participant (si résolu), résultat, motif,
  horodatage, identifiant d'opération, source. **Jamais** de QR, code, haché d'identifiant,
  IP ni User-Agent (B9). L'empreinte stockée est un HMAC poivré (§ 7) : elle ne permet
  aucun rattachement à une session sans le poivre. Les refus antérieurs à l'autorisation
  (agent non affecté) ne sont pas rattachables à une campagne autorisée : ils sont
  journalisés (sans secret) et limités en débit, pas enregistrés en base.
- **Refus persistés (amendement CTO E3 de 01C)** : campagne non ouverte, hors fenêtre,
  identifiant inconnu, expiré ou déjà utilisé, auto-validation, Passport ou compte
  inactif, non inscrit, inscription annulée → une ligne `rejected`. **Aucune ligne** pour :
  authentification, affectation, débit, indisponibilité Redis, réutilisation incorrecte
  d'une clé (`409 IDEMPOTENCY_KEY_REUSED`), identifiant ou corps mal formé.
- Résolution : lecture seule, non auditée en base (journalisée sans secret).
- Rétention (provisoire, B9) : 12 mois pour le pilote ; 30 jours pour les données
  `is_test`. **Purge automatisée : ticket de suivi obligatoire avant production.**

## 9. Modèle de menace (STRIDE)

| Menace | Vecteur | Contre-mesure | Test |
|---|---|---|---|
| **S** usurpation de participant | capture d'écran / photo du QR, transmission du code | TTL 60 s, consommation unique, agent affecté physiquement présent, aperçu minimisé | expiré, consommé, rejoué |
| **S** usurpation d'agent | compte non affecté | affectation `active` vérifiée en premier ; pas de rôle global | agent non affecté / révoqué |
| **S** auto-validation | participant affecté comme agent | refus `SELF_VALIDATION_FORBIDDEN` (scan et code) | dédié |
| **T** falsification d'identité | identifiant participant fourni par le client | jamais accepté : participant dérivé de la session | — (aucun paramètre) |
| **T** rejeu | même requête renvoyée | idempotence + consommation + unicité | double scan, même clé |
| **T** course | deux agents / deux requêtes simultanées | contraintes uniques + relecture | concurrence (deux sessions) |
| **R** répudiation | agent nie une validation | `presence_operations` immuable + `presence_admin_actions` | présence de la ligne |
| **I** oracle de jeton | sondage par un non-agent | autorisation avant recherche ; réponses uniformes | non-agent → 403 quel que soit le jeton |
| **I** fuite de PII | résolution | B6 : nom d'affichage, initiale, Passport masqué, état d'inscription uniquement | schéma de réponse |
| **I** fuite de secret | logs, URL, erreurs, Sentry | identifiants uniquement en corps POST ; jamais journalisés ; erreurs sans écho | capture des logs |
| **I** vol de base | lecture de `presence_sessions` | HMAC poivré ; TTL 60 s | — |
| **D** force brute du code | 2^40 combinaisons | débit par agent et par utilisateur ; affectation requise ; TTL ; au plus 3 codes vivants par Passport (D1 de 01B) | dépassement → 429 |
| **D** inondation de sessions | émission en boucle | débit par utilisateur (150 / h) ; plafond de 3 sessions vivantes par Passport, contrôlé sous verrou, `429 PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After` (D1 de 01B) ; purge des sessions expirées à l'émission ; débit par IP (600 / h) **secondaire uniquement** (D3 de 01B) : la confiance accordée à `X-Forwarded-For` sur Railway n'est pas prouvée (`PROXY-TRUSTED-CLIENT-IP-01`) et cette limite n'est pas une garantie | dépassement → 429 ; plafond sous concurrence |
| **D** contournement de la limitation de débit (D2 de 01B) | Redis absent ou indisponible | drapeau actif sans `REDIS_URL` → refus au démarrage, dans tous les environnements ; Redis indisponible à l'exécution → `503`, aucune session créée | configuration ; Redis en panne → 503 sans écriture |
| **E** élévation | appel d'une route staff | garde staff existante ; 404 si drapeau désactivé | non-staff → 403 |
| **E** effets économiques | présence déclenchant un avantage | aucun import des hooks Yunimoney / réputation / défis / tampons / remise | test statique + aucune ligne `yuni_transactions` |
| **E/R** abus ou erreur d'un membre du staff (amendement D1) | inscription, affectation, statut de campagne ou `is_test` modifiés à tort ou sans droit | autorisation staff stricte (`moderation.manage` ou `system.admin`, jamais anonyme ni utilisateur ordinaire, D4) ; **acteur enregistré** dans `presence_admin_actions` à chaque changement effectif, dans la même transaction. Risque résiduel : la table d'audit n'est pas protégée en base contre un rôle SQL privilégié (même niveau que les autres `*_admin_actions`) | anonyme 401, non-staff 403, `actor_user_id` présent dans l'audit, PUT sans changement → aucun audit |
| **T** `is_test` sans effet dans les anciens flux (amendement D1) | compte `is_test` utilisant `YNCP1`, tampons ou remise avant le ticket de suivi | **aucun branchement aux récompenses dans 01A** ; risque **résiduel documenté** ; exclusion dans les flux existants = **suivi obligatoire avant pilote réel** | — (hors 01A, ticket § 5) |
| **D/T** fenêtre de compatibilité pendant la migration (amendement D1) | `alembic upgrade` exécuté pendant que l'ancienne version sert | ancienne et nouvelle versions compatibles : `users.is_test` garde `DEFAULT false` (l'ancienne version l'ignore) ; `is_system_account` et `force_password_reset` toujours fournis par l'ORM (`default=False`, déjà le cas à `ea1edf11`, aucun INSERT SQL brut sur `users`) ; **aucune réécriture de lignes** ; `0068` convergente et idempotente ; exécution Preview **surveillée** (§ 11) | migration 0066→0067→0068 + downgrade, scénario historique, compilation des INSERT ORM, parité modèle / schéma migré |
| **I** écho d'un identifiant dans une erreur 422 (C5 de 01C) | valeur rejetée recopiée par la validation automatique (FastAPI 0.136.1 renvoie l'entrée rejetée, vérifié le 2026-11-28) | routes agent **sans corps Pydantic** : **parseur local sécurisé** (lecture bornée du corps, décodage JSON et validation contrôlés dans le domaine présence), réponse contrôlée `422 PRESENCE_CREDENTIAL_INVALID` sans aucun fragment de la requête ; aucune modification globale de FastAPI ; l'OpenAPI décrit le schéma séparément | chaîne trop longue, objet, liste, nombre, enveloppe incorrecte, JSON malformé contenant un marqueur secret : 422 sans écho, rien dans les journaux, aucune écriture |
| **D** interblocage confirmation / purge 01B (C1 de 01C) | session verrouillée avant le Passport pendant qu'une émission tient le Passport et purge cette session | ordre unique des verrous (§ 7, E1) : aucune session verrouillée avant le Passport | purge pendant une confirmation en attente → `INVALID`, sans interblocage |
| **T** horloge périmée après une attente de verrou (revue P1 de `e824f6bb`) | décision de fenêtre ou d'expiration prise sur une heure lue avant l'attente du verrou d'inscription : présence après la fermeture, `already_processed` hors fenêtre | horloge lue **après le dernier verrou** ; consommation atomique bornée par l'expiration **et** la fenêtre sur une seule valeur d'horloge | verrou d'inscription tenu au-delà de `presence_closes_at` ou de l'expiration, avec et sans présence existante ; consommation directe hors fenêtre refusée |
| **E** compte suspendu ou en suppression pendant une confirmation (revue P2 de `e824f6bb`) | `UPDATE users` validé entre le contrôle du compte et l'insertion de la présence | `users` `FOR SHARE` avant le Passport (§ 7) | suspension et demande de suppression dans les deux ordres ; suppression définitive concurrente sans interblocage |
| **E** / **D** compte de l'agent indisponible ou supprimé pendant sa confirmation (A1, revue de `ab596b53`) | authentification périmée pendant la transaction ; suppression définitive de l'agent interbloquée (affectation tenue, puis clé étrangère vers l'agent) | compte de l'agent `FOR SHARE` et revérifié **avant** l'affectation (§ 7) | suspension, demande de suppression et suppression définitive de l'agent dans les deux ordres ; refus sans écriture |
| **D** suppression définitive d'un compte référencé en `SET NULL` par une ligne verrouillée (revue de `19b7f6c7`) | participant créateur de la campagne ou auteur de la modification de l'affectation ; membre du staff auteur des modifications de l'inscription et de l'affectation : la cascade verrouille `users` puis ces lignes, la confirmation faisait l'inverse | tout compte référencé verrouillé avant sa ligne ; référence modifiée entre-temps → nouvelle tentative ; test de garde sur le catalogue (§ 7) | suppressions dans les deux ordres pour chaque rôle ; changement de référence pendant la découverte ; garde sur les clés étrangères vers `users` |
| **E** rejeu après conflit d'unicité sans nouvelle autorisation (revue de `19b7f6c7`) | verrous libérés par le rollback, puis relecture de l'opération : affectation révoquée ou compte supprimé entre-temps (`500` si le compte avait disparu) | compte de l'agent puis affectation revérifiés sous verrou dans la nouvelle transaction (§ 7) | rejeu autorisé, affectation révoquée (`403`), compte supprimé (`401`), sans écriture |
| **D** plan de verrous instable (décision CTO sur `466f9360`) | modifications staff répétées des références de compte pendant une même confirmation | chaque tentative vérifie son plan ; au-delà de deux redémarrages : rollback et `503 PRESENCE_CONFIRMATION_BUSY`, réessayable avec la même clé ; plus aucune tentative non vérifiée (§ 7) | limite atteinte : `503`, zéro présence, zéro opération, zéro consommation, puis succès avec la même clé |
| **I** oracle par révocation concurrente (nuance E7 acceptée, décision CTO sur `466f9360`) | affectation révoquée entre le contrôle initial et le verrou de l'affectation : la session a été recherchée en interne | revérification sous verrou : `403` fixe identique à celui d'un agent non affecté, sans écriture ; affectation déjà inactive → `403` avant toute recherche, à chaque tentative (§ 7) | révocation après la recherche ; révocation avant la première, la deuxième et la troisième tentative (aucune recherche dans la tentative refusée) |
| **D** ligne tenue pendant une attente de verrou alors qu'un compte qu'elle référence n'est pas verrouillé (revue de `c886f870`) | refus anticipés et rejeux verrouillant l'affectation et la campagne sans leurs comptes référencés ; référence modifiée détectée seulement après le dernier verrou | plan de verrous sur tous les chemins ; chaque ligne vérifiée dès son verrou, redémarrage avant l'attente suivante ; `403` d'une affectation révoquée prioritaire (§ 7) | suppression de l'auteur en cours pendant un refus anticipé ou un rejeu (attente sur son compte, puis réponse inchangée) ; référence modifiée sur l'affectation ou la campagne, verrou suivant tenu (redémarrage déjà fait au moment de l'attente) ; révocation par un nouvel auteur → `403` sans redémarrage |
| **D** suppression définitive du créateur de l'événement lié à la campagne (revue de `48aa1a27`) | dépendance indirecte `users` → `local_events` (`CASCADE`) → `presence_campaigns.local_event_id` (`SET NULL`) ; créateur devenu auteur de l'inscription après la découverte : interblocage reproduit sur `48aa1a27` | créateur de l'événement verrouillé avant les lignes métier et revérifié dès le verrou de la campagne ; garde du catalogue migré sur les chaînes indirectes (§ 7) | schéma migré par Alembic : suppression concurrente dans les deux ordres de déclencheurs, les deux transactions aboutissent ; attente sur le compte du créateur (refus anticipé et chemin complet) ; événement changé avant le verrou de la campagne → redémarrage avant l'attente suivante |
| **I** différence de réponse avant authentification (D7) | anonyme envoyant un JSON **syntaxiquement** malformé à une route staff qui accepte un corps | FastAPI 0.136.1 décode le corps avant de résoudre les dépendances : réponse `422 json_invalid` **avant** authentification. **Limite acceptée pour 01A (D7)** : la réponse ne dépend que de la syntaxe du corps, jamais de l'existence de la campagne ni de l'utilisateur ; aucun code `*_NOT_FOUND`, aucune donnée métier, aucune écriture. Un corps syntaxiquement valide mais invalide métier est traité **après** l'authentification (401). **Aucun contournement global de FastAPI** dans ce lot | `test_anonymous_malformed_json_reveals_nothing_about_resources` (422 `json_invalid`, réponse identique pour une ressource existante ou inconnue, aucune écriture) ; `test_anonymous_is_refused_everywhere_without_existence_oracle` (401 sur les six routes, corps conforme ou non au schéma, aucune écriture) |

Environnements : bases et poivres distincts par environnement ; une session émise en
Preview n'existe pas en production.

## 10. Drapeau

`PRESENCE_VALIDATION_ENABLED` (`bool`, défaut **`false`**). Désactivé → **404** sur toutes
les routes du domaine (participant, agent, staff), sans lecture ni écriture. Activation
Preview uniquement après validation explicite.

Drapeau actif : `PRESENCE_TOKEN_PEPPER` valide (§ 6) **et** `REDIS_URL` renseignée sont
exigés **dans tous les environnements** (amendement CTO D2 de 01B, 2026-11-27) ; sinon la
configuration est refusée au démarrage. Redis indisponible à l'exécution → `503`, aucune
session créée.

Drapeau actif : `RATE_LIMIT_KEY_PEPPER` est aussi exigé, avec au moins 32 caractères, et
doit différer de `PRESENCE_TOKEN_PEPPER`, `JWT_SECRET_KEY` et `REFRESH_TOKEN_PEPPER`
(correction P3-1 de la revue 01B). La clé de comptage par IP vaut
`HMAC(RATE_LIMIT_KEY_PEPPER, "presence-ip:" + IP)` : le domaine explicite la sépare de
tout autre usage de ce poivre, y compris pour un `X-Forwarded-For` choisi par le client.
Aucune valeur de poivre n'apparaît dans les messages d'erreur.

## 11. Migration et retour arrière

- Révision `20261126_0067_passport_presence` (parent `20261103_0066`) : création des sept
  tables, index et contraintes ; ajout `users.is_test`. **Additive.**
- `downgrade` : suppression des tables dans l'ordre inverse, puis de `users.is_test`.
- Révision `20261126_0068_users_flags_no_server_default` (parent `20261126_0067`,
  amendement D1/D3) : **convergence**. `20260608_0040` (`is_system_account`) et
  `20260614_0052` (`force_password_reset`) retirent le `DEFAULT false` après remplissage,
  mais s'interrompent si la colonne existe déjà ; une base dont la colonne les précédait
  garde l'ancien défaut. `0068` impose la postcondition « aucun défaut serveur »
  (`ALTER COLUMN … DROP DEFAULT`) : idempotente, verrou bref, **aucune ligne réécrite**,
  aucune valeur modifiée, aucun index ni contrainte créé.
- `downgrade` de `0068` : **no-op motivé**. L'état canonique, avant comme après, est
  « sans défaut serveur » ; restaurer `DEFAULT false` recréerait l'état non conforme.
- Exécution sur la Preview à la fusion (`preDeployCommand`) : `0066 → 0067 → 0068`,
  **surveillée** (statut de déploiement terminé, `alembic_version = 20261126_0068`,
  santé, route du domaine en 404 drapeau faux).
- Ordre d'exploitation : déployer avec drapeau `false` (aucun effet), puis activer.
- Retour arrière : 1) drapeau `false` (immédiat, sans perte) ; 2) si nécessaire,
  `alembic downgrade 20261103_0066` après export des données d'audit utiles (`0068` :
  no-op ; `0067` : suppression des sept tables et de `users.is_test`).
- Aucune migration distante ni activation n'est exécutée par ce ticket.

## 12. Conséquences

- **+** Domaine isolé, testable, sans effet sur la remise ni Yunimoney.
- **+** Réutilise garde staff, limitation de débit, conventions de migration et d'audit.
- **−** Nouvelle variable secrète (`PRESENCE_TOKEN_PEPPER`) à provisionner par l'humain ops.
- **−** Purge de rétention et exclusion `is_test` des flux existants : tickets de suivi.

## 13. Historique

| Date | Changement |
|---|---|
| 2026-11-26 | Création (PROPOSED) |
| 2026-11-26 | Amendement sur arbitrage CTO provisoire (D1, D3, D4) : migration de convergence `0068` (§ 2, § 11), règle « toute FK indexée » et inventaire des index (§ 3), trois risques ajoutés au modèle de menace (§ 9). Statut **inchangé** : `PROPOSED`, approbation formelle après les résultats de vérification. |
| 2026-11-27 | GO BUILD formel (CTO, Architecture Authority) : statut **APPROVED** avec les amendements D1 à D7. Ajout au § 9 de la limite D7 (`422 json_invalid` avant authentification pour un JSON syntaxiquement malformé, acceptée sans contournement global de FastAPI). Base de la branche 01A : `7f11d6bf` (D5). Aucun GO MERGE ni GO DEPLOY. |
| 2026-11-27 | Amendements CTO D1 à D4 du lot 01B. D1 : au plus 3 sessions vivantes par Passport, contrôle sous verrou, `429 PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After` (§ 4, § 9). D2 : `REDIS_URL` obligatoire si le drapeau est actif, `503` si Redis est indisponible (§ 9, § 10). D3 : limite par IP de 600 / h, secondaire uniquement, et ticket `PROXY-TRUSTED-CLIENT-IP-01` (§ 9). D4 : horloge `clock_timestamp()` (§ 6). Correction de la probabilité de collision du code, `N / 2⁴⁰` (§ 6). Statut **inchangé** : `APPROVED`. |
| 2026-11-27 | Correction P3-1 de la revue 01B (option A du CTO) : domaine `presence-ip:` pour la clé de comptage par IP et exigences sur `RATE_LIMIT_KEY_PEPPER` quand le drapeau est actif (§ 10). Statut **inchangé** : `APPROVED`. |
| 2026-11-28 | Arbitrages CTO E1 à E12 et règle C5 du lot 01C : ordre unique des verrous et des contrôles, réévaluation de la session sous `clock_timestamp()` après le verrou du Passport (§ 7) ; empreinte HMAC versionnée `operation-fingerprint:v1:` (§ 7, § 8) ; refus persistés ou non (§ 8) ; parseur local sans écho et interblocage exclu (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-28 | Revue CTO de `e824f6bb` (NO-GO, P1 et P2). Corrections proposées, à valider : horloge lue après le dernier verrou et consommation atomique bornée par la fenêtre (§ 7, P1) ; compte du participant `FOR SHARE` avant le Passport, après audit de l'ordre des verrous des flux de suspension et de suppression (§ 7, P2) ; deux risques ajoutés (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-28 | Revue CTO de `ab596b53` : ordre « compte participant avant Passport » **validé** ; A1, option C : compte de l'agent `FOR SHARE` et revérifié avant l'affectation, ordre complet en dix étapes (§ 7) ; risque ajouté (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-29 | Revue CTO de `19b7f6c7` (deux P2, GO de correction locale). Ordre réellement implémenté (§ 7) : découverte sans verrou, puis tous les comptes référencés avant leurs lignes, vérification du plan de verrous avec nouvelle tentative ; rejeu après conflit d'unicité réautorisé sous verrou. Deux risques ajoutés (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-30 | Décisions CTO sur `466f9360` : plan de verrous encore instable après deux redémarrages → rollback et `503 PRESENCE_CONFIRMATION_BUSY`, réessayable avec la même clé ; plus de tentative non vérifiée. Nuance E7 consignée pour une révocation concurrente (§ 5, § 7). Deux risques ajoutés (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-30 | Revue de `c886f870` : plan de verrous appliqué aux refus anticipés et aux rejeux ; chaque ligne vérifiée dès son verrou, avant l'attente du verrou suivant ; `403` d'une affectation révoquée prioritaire (§ 7). Un risque ajouté (§ 9). Statut **inchangé** : `APPROVED`. |
| 2026-11-30 | Revue de `48aa1a27` : interblocage reproduit sur le schéma migré par la dépendance indirecte créateur d'événement → événement → campagne ; créateur de l'événement ajouté au plan de verrous, garde du catalogue migré sur les chaînes indirectes (§ 7). Un risque ajouté (§ 9). Statut **inchangé** : `APPROVED`. |
