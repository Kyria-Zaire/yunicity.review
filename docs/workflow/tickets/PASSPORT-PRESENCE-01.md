# PASSPORT-PRESENCE-01 — Validation de présence par un agent affecté (contrat backend)

> **Statut : En cours — lots 01A (`dcf30975`), 01B (`31aae36e`) et 01C (`14031590`)
> fusionnés et déployés sur la Preview, drapeau désactivé. Aucune activation du drapeau
> ni des routes sans nouvelle autorisation.**
> Ouvert le 2026-11-26 sur
> décision CTO (GO 0015B). ⛔ **ZONE ROUGE** (jetons porteurs, autorisations, PII,
> migration). Aucune migration distante, aucun déploiement, aucune activation Preview
> sans décision explicite.
>
> **Base** : `ea1edf11` (`feat/c3-videos-refonte-final`, version déployée sur la Preview
> `dazzling-wisdom` le 2026-11-22). Intégration vers `feat/c3-videos-refonte-final`.
> `main` (246 commits en retard) **n'est pas** utilisé — voir `MAIN-RECONCILIATION-01`.
>
> Documents : [PRD](../../prd/PRD-PASSPORT-PRESENCE-01-validation-presence.md) ·
> [ADR + modèle de menace](../../adr/ADR-PASSPORT-PRESENCE-01-validation-presence.md).
> Consommateur : Yunimobile `YUNIMOBILE-0015B` (suivi) puis `YUNIMOBILE-0015C`
> (intégration mobile et recette à deux appareils).

## 1. Pourquoi

Le pilote (roadmap Yunimobile R1, backlog PILOT-05, planche PART-01, runbook pilote
§ 9.1 et § 11.3) exige qu'un **agent autorisé** valide la **présence** d'un participant
**inscrit** à une campagne, **une seule fois**, avec un statut relisible après un résultat
incertain et un journal d'audit persistant. Rien de cela n'existe sur `ea1edf11` :

| Capacité | État `ea1edf11` |
|---|---|
| Campagne / inscription / présence / affectation d'agent | absentes (`EventInterest` seulement) |
| QR Passport | `YNCP1:<qr_token>` statique, en clair, réservé à la remise (`/scan/*`) |
| Auto-tampon `/passport/stamps/claim` | existe, **exclu** comme preuve de présence |
| `is_test` | absent |
| Audit persistant | modèle `*_admin_actions` réutilisable |
| Idempotence | modèle `client_request_id` + empreinte (publications) réutilisable |

## 2. Arbitrages CTO (2026-11-26) — texte consigné mot pour mot

B1. Base ea1edf11 ; intégration vers feat/c3-videos-refonte-final.
    Ouvrir séparément une dette de réconciliation de main.
B2. Nouvelle entité presence_campaigns ; organization_id obligatoire ;
    local_event_id facultatif.
B3. Inscription administrative minimale confirmed/cancelled. Le parcours
    public PILOT-04, la capacité et la liste d’attente restent séparés.
B4. Dans 0015B, création des campagnes, inscriptions et affectations
    réservées au staff Yunicity.
B5. YNCP2 opaque, aléatoire >= 128 bits, stocké haché, TTL 60 s,
    renouvellement à 30 s, consommé atomiquement lors de la confirmation.
B6. Résolution minimisée : nom d’affichage, initiale si disponible,
    Passport masqué et état d’inscription. Aucun e-mail, téléphone,
    date de naissance, solde, identifiant complet ou photo.
B7. Code manuel Crockford Base32 aléatoire de 8 caractères, lié à la même
    session éphémère, haché, TTL 60 s, insensible à la casse et rate-limité.
    Il ne doit pas être dérivé par simple découpage du jeton QR.
B8. presence_opens_at et presence_closes_at explicites. Heure serveur UTC,
    aucune tolérance implicite.
B9. Aucun IP ni User-Agent. Aucun QR dans l’audit. Conservation pilote :
    12 mois ; données is_test : 30 jours. Politique provisoire avant prod.
B10. is_test sur utilisateurs et campagnes, contrôlé par le staff ;
     exclusion des récompenses, métriques et exports réels.
B11. PRESENCE_VALIDATION_ENABLED=false par défaut, fail-closed ;
     Preview seulement après validation ; routes désactivées => 404.
B12. YNCP1 fait l’objet d’un ticket sécurité séparé. Ne pas le modifier ici.
B13. Ticket PASSPORT-PRESENCE-01, PRD, ADR et modèle de menace obligatoires.

### Clarifications de contrat (CTO, mot pour mot)

- uncertain est un état client mobile, jamais un état final en base.
- client_operation_id doit être idempotent et associé à une empreinte de
  requête. Même identifiant avec une autre charge => erreur explicite.
- Un second traitement valide répond already_processed sans nouvelle
  présence ni nouvel avantage.
- Le jeton est consommé dans la même transaction que la présence.
- Aucun crédit Yunimoney.
- Aucun endpoint public d’administration dans ce lot.
- Aucun changement Web Yunicity.

**Interprétation retenue — confirmée par le CTO (D4, 2026-11-26)** : « aucun endpoint public
d'administration » = aucune route d'administration accessible hors staff. Les opérations
staff (B4) sont exposées sous `/api/v1/admin/presence/*`, protégées par la garde staff
existante (`moderation.manage` ou `system.admin`), derrière le même drapeau (404 si
désactivé), et auditées.

## 3. Découpage

| Lot | Contenu | Branche (proposée) |
|---|---|---|
| **01-DOCS** | ticket, PRD, ADR + modèle de menace, dette `MAIN-RECONCILIATION-01` | `feature/passport-presence-01-docs` |
| **01A** | modèles, migration Alembic additive et réversible, contraintes, drapeau, `is_test` (utilisateurs, campagnes), administration staff-only auditée, tests | `feature/passport-presence-01a-foundation` |
| **01B** | session éphémère : jeton `YNCP2` et code manuel, stockage HMAC, TTL, renouvellement, limitation de débit, tests de sécurité | `feature/passport-presence-01b` |
| **01C** | `assigned`, `resolve`, `confirm`, statut d'opération, idempotence, `already_processed`, audit, tests de concurrence | `feature/passport-presence-01c-validation` |

Chaque lot : PR distincte vers `feat/c3-videos-refonte-final` ; **aucune fusion qui
déclencherait une migration distante ni aucun déploiement** sans décision explicite.

**Conditions de fusion (CTO, 2026-11-26)** — toutes requises, chacune consignée :

1. suite complète Linux/PostgreSQL verte sur le SHA exact de la PR ;
2. revue satisfaisante des migrations du lot (01A : `0067` et `0068`) ;
3. approbation explicite du PRD et de l'ADR — **satisfaite** (GO BUILD du 2026-11-27) ;
4. validation des gates BUILD (PRD § 13) — **satisfaite** (GO BUILD du 2026-11-27) ;
5. revue sécurité humaine explicite, distincte de l'auto-revue de l'agent (D6).

**État pour 01A (PR #206, SHA `b2fd2705281be72b25b186c574e8454852929a1e`)** : les cinq
conditions sont levées.

- **Condition 1** (suite Linux/PostgreSQL) : **satisfaite**. L'essai 3, verdict officiel,
  compte 2182 passed, 0 failed, 0 error, 19 skipped et 7 xfailed, avec le code de sortie
  0. Il a été validé par la revue CTO du 2026-11-27. Les essais 1 (invalide : mauvais port
  Redis) et 2 (non concluant : harness incomplet) ainsi que le rejeu ciblé (diagnostic)
  sont conservés dans la PR.
- **Condition 2** (migrations `0067` et `0068`) : **satisfaite**, approuvée par le CTO le
  2026-11-27.
- **Conditions 3 et 4** : **satisfaites** (GO BUILD du 2026-11-27).
- **Condition 5** (revue sécurité humaine) : **satisfaite**, approuvée par le CTO le
  2026-11-27. Aucune anomalie P0, P1 ou P2. Un P3 documentaire a été relevé : la
  docstring de `require_presence_validation_enabled` affirmait une exécution avant le
  décodage du corps, ce que D7 contredit. Il a été corrigé dans le premier commit de 01B
  (option A), sans changement de comportement ni du SHA validé de 01A.

**État pour 01B (PR #207, SHA `4d0a6004e7dbf2b952bbc29655c48e2288fc7f4b`)** : les cinq
conditions sont levées et le GO MERGE distinct a été accordé le 2026-11-28.

- **Condition 1** (suite Linux/PostgreSQL) : **satisfaite** sur le SHA exact `4d0a6004`.
  2273 passed, 0 failed, 0 error, 19 skipped et 7 xfailed ; code de sortie pytest 0. Images
  épinglées par digest, identiques à celles de l'essai 3 de 01A ; skips identiques ligne à
  ligne. L'hôte a été suspendu pendant 4 h 20 au cours de l'essai (VM WSL gelée d'un bloc,
  aucun processus tué) : seule la durée est affectée, elle n'est pas comparable.
- **Condition 2** (migrations) : **sans objet**. Le lot n'ajoute ni ne modifie aucune
  migration (`git diff --name-only dcf30975 4d0a6004` ne contient aucun fichier Alembic) ;
  la tête reste `20261126_0068`.
- **Conditions 3 et 4** : **satisfaites** (GO BUILD du 2026-11-27 ; GO 01B et arbitrages
  D1 à D4 du 2026-11-27).
- **Condition 5** (revue sécurité humaine) : **satisfaite**, approuvée par le CTO le
  2026-11-28 avec la revue finale technique. Aucune anomalie P0, P1 ou P2.

Contrôles locaux complémentaires sur `4d0a6004` : 134 tests du domaine présence verts sous
Windows ; `ruff` OK ; `mypy --strict --platform linux` OK. Mutations : remplacer
`clock_timestamp()` par `now()` fait échouer le test D4 ; retirer `FOR UPDATE` fait échouer
les deux tests de suspension concurrente. Publication `dcf30975..4d0a6004` :
`git diff --check` OK, 19 fichiers en LF, gitleaks v8.21.2 (digest épinglé) sur les cinq
commits : aucune fuite.

**État pour 01C (PR #209, tête `624ba445c0f4120e520d8344123eb156bbbcf3e9`, code testé
`72869318719bd537cf70a6092bf4b328bf2d3395`)** : les cinq conditions sont levées et le GO
MERGE distinct a été accordé le 2026-12-01. Commit livré : merge commit
`14031590150710bcd620ae3f345e500d9a73ce04` (voir « Preuves après déploiement de 01C »).

- **Condition 1** (suite Linux/PostgreSQL) : **satisfaite**, validée par le CTO le
  2026-12-01. Suite verte sur le SHA exact `72869318` : 2500 passed, 0 failed, 0 error,
  19 skipped et 7 xfailed ; code de sortie pytest 0 (détail ci-dessous). `624ba445` ne
  modifie que ce ticket. Le CTO a accepté l'équivalence du backend entre `72869318` et le
  résultat simulé de la fusion de `624ba445` sur `ec2f00a7` (nouvelle tête de la base,
  commit `frontend/` seul) : arbre `backend/` `c81bbea9` identique dans les deux.
- **Condition 2** (migrations) : **sans objet**. `git diff --name-only 21717d62 72869318`
  (17 fichiers) ne contient aucun fichier Alembic.
- **Conditions 3 et 4** : **satisfaites** (GO BUILD du 2026-11-27 ; arbitrages E1 à E12
  et règle C5 du 2026-11-28).
- **Condition 5** (revue sécurité humaine) : **satisfaite**. Contrôles du diff de
  `72869318` déclarés au vert par le CTO le 2026-11-30 ; revue sécurité humaine de 01C
  approuvée explicitement par le CTO le 2026-12-01.

Suite Linux sur `72869318` :

- source : `git archive 72869318719bd537cf70a6092bf4b328bf2d3395` (identifiant de commit
  inscrit dans l'archive identique), SHA-256 de l'archive
  `60fbc031d71f35a1c1a9a6c7ba143746e7e733c3d0892af4989ae2c2e44c383b` ;
- conteneurs neufs épinglés par digest, identiques à 01A et 01B :
  `postgis/postgis:16-3.4@sha256:44126d872ac91993766c341e369c539e8196614321765d36a6f1bab0419a5fa5`,
  `redis:7-alpine@sha256:8b81dd37ff027bec4e516d41acfbe9fe2460070dc6d4a4570a2ac5b9d59df065` ;
  Python 3.12.14 (`python:3.12-slim` épinglé), dépendances par `uv sync --frozen` ;
- commande : `python -m pytest -p no:cacheprovider -q -rfEs` (dossier `backend`) ;
  pytest 16:53:02Z → 22:36:21Z (5 h 43 min 19 s), sans suspension de l'hôte ;
- résultat : **2500 passed, 0 failed, 0 error, 19 skipped, 7 xfailed**, code de sortie 0.
  Les 19 skips sont les tests d'intégration conditionnés par `DATABASE_URL` /
  `TEST_DATABASE_URL` ou par une fabrique de session absente, comme pour 01A et 01B
  (mêmes nombres de skips et d'xfails) ;
- 84 avertissements, aucun émis par le code applicatif du lot : 18 viennent du nouveau
  module `test_presence_validation_migrated_schema.py`, qui reconstruit le schéma par
  Alembic à chacun de ses 6 tests (causes préexistantes : `path_separator` absent
  d'`alembic.ini`, `SAWarning` « geography » des migrations 0053 et 0054) ; les 66 autres
  viennent de fichiers de test hors de ce lot.

Gitleaks sur `72869318` : **aucune fuite**. Gitleaks v8.21.2 (digest
`sha256:0e99e8821643ea5b235718642b93bb32486af9c8162c8b8731f7cbdc951a7f46`), plage
`21717d62..72869318`, configuration du dépôt (`.gitleaks.toml`, `.gitleaksignore`,
inchangés dans le lot), `--redact` : 30 commits analysés, rapport JSON vide (`[]`), code de
sortie 0. Publication `21717d62..72869318` : `git diff --check` OK, 17 fichiers en LF,
aucun binaire, aucune URL ajoutée hors de la base `http://test` des tests ASGI.

Les lots suivants restent soumis aux cinq conditions, à reconsigner pour leur propre PR.

**Base 01A (D5, dérogation approuvée sous contrôle)** : la branche du lot 01A part de
`7f11d6bf` (tête de `feat/c3-videos-refonte-final`, fusion de #205), et non de
`ea1edf11` ; `ea1edf11..7f11d6bf` ne contient que les quatre documents de #205.

## 4. Critères d'acceptation (synthèse — détail dans le PRD § 3 et § 9)

- [ ] `PRESENCE_VALIDATION_ENABLED` vaut `false` par défaut ; toutes les routes du domaine
  répondent **404** quand il est désactivé ; aucune écriture.
- [ ] Migration additive, `upgrade` / `downgrade` testés ; aucune table existante modifiée
  hormis : l'ajout de `users.is_test` (booléen, défaut `false`) ; la migration de
  convergence `20261126_0068`, **sans réécriture de données**, qui garantit l'absence de
  défaut serveur sur `users.is_system_account` et `users.force_password_reset`
  (amendement CTO D3, 2026-11-26).
- [ ] Agent non affecté, campagne non ouverte, hors fenêtre, inscription absente ou annulée,
  jeton ou code inconnu / expiré / déjà consommé, auto-validation : **refus**, aucune
  présence.
- [ ] Une seule présence par participant et campagne, y compris sous requêtes
  concurrentes (test dédié) ; second traitement valide → `already_processed`.
- [ ] Même `client_operation_id` + même empreinte → même résultat rejoué ; autre charge →
  `409 IDEMPOTENCY_KEY_REUSED`.
- [ ] Jeton consommé dans la transaction de la présence.
- [ ] Journal d'audit persistant (agent, campagne, participant, résultat, horodatage,
  identifiant d'opération, source) sans QR, code, IP ni User-Agent.
- [ ] Aucune écriture `yuni_transactions`, réputation, défi, tampon ou remise (tests).
- [ ] Jeton, code et hachés jamais dans les logs, URL ou réponses d'erreur (tests).
- [ ] `ruff`, `mypy`, `pytest` (unitaire et intégration) verts.
- [ ] 01B (amendements CTO D1 à D4, 2026-11-27) :
  - au plus 3 sessions vivantes par Passport (`consumed_at IS NULL AND expires_at >
    clock_timestamp()`), contrôlées sous le verrou du Passport ; au-delà, `429
    PRESENCE_SESSION_LIMIT_REACHED` avec `Retry-After`, sans invalider une session
    vivante ni révéler de jeton ou de condensat ;
  - drapeau actif sans `REDIS_URL` → refus au démarrage ; Redis indisponible → `503`,
    aucune session ;
  - `expires_at` calculé par `clock_timestamp()` après le verrou ;
  - collisions de condensat rejouées dans un savepoint, trois tentatives au plus, sans
    ligne partielle ;
  - suspension concurrente du Passport testée dans les deux ordres de verrouillage ;
  - aucun secret, code manuel ni QR en clair dans les logs, Redis, erreurs ou colonnes.
- [ ] 01C (arbitrages CTO E1 à E12 et règle C5, 2026-11-28) :
  - ordre unique des verrous (ADR § 7, ordre réellement implémenté après la revue de
    `19b7f6c7`) : compte de l'agent `FOR SHARE` et revérifié → découverte sans verrou
    (affectation contrôlée avant toute recherche de session) → compte du participant →
    comptes référencés par les lignes à verrouiller → affectation → campagne → Passport
    `FOR UPDATE` → session relue `FOR UPDATE` → inscription ; tout compte référencé
    verrouillé avant sa ligne, sur tous les chemins (refus anticipés et rejeux compris,
    revue de `c886f870`), y compris le créateur de l'événement lié à la campagne
    (dépendance indirecte, revue de `48aa1a27`) ; chaque ligne vérifiée dès son verrou, référence modifiée →
    nouvelle tentative avant l'attente du verrou suivant ; `403` d'une affectation
    révoquée prioritaire ; au-delà de deux redémarrages, rollback et `503
    PRESENCE_CONFIRMATION_BUSY` réessayable avec la même clé (décision du
    2026-11-30) ; aucune session verrouillée avant le Passport ;
  - nuance E7 : affectation déjà inactive → `403` avant toute recherche, à chaque
    tentative ; révocation concurrente → même `403` fixe sous verrou, sans écriture ;
  - rejeu après un conflit d'unicité réautorisé sous verrou (compte de l'agent puis
    affectation) ;
  - une seule lecture de `clock_timestamp()` après le dernier verrou, sur laquelle
    fenêtre, expiration et états sont évalués ; consommation atomique bornée par
    l'expiration et la fenêtre (revue P1) ;
  - refus métier persistés en `rejected` ; aucune opération pour authentification,
    affectation, débit, Redis indisponible, clé réutilisée ou corps mal formé ;
  - empreinte HMAC `operation-fingerprint:v1:` ; aucun condensat rattachable sans poivre ;
  - parseur local sécurisé : `422 PRESENCE_CREDENTIAL_INVALID` sans écho (chaîne trop
    longue, objet, liste, nombre, enveloppe incorrecte, JSON malformé avec marqueur) ;
  - `resolve` minimisé (E6) ; liste `assigned` sans campagnes archivées (E9) ; débits
    agent et manuel configurables (E11) ; aucune migration.

## 5. Hors périmètre

- `YNCP1`, `/scan/*`, `/passport/stamps/claim` et leurs effets Yunimoney (B12, D6 mobile).
- Parcours public d'inscription, capacité, liste d'attente (PILOT-04).
- Purge de rétention automatisée (politique B9 documentée ; implémentation = ticket de
  suivi avant production).
- Exclusion `is_test` dans les flux existants de récompense (remise, tampon) : ticket de
  suivi, ces flux n'étant pas modifiés ici.
- Web Yunicity, production, déploiement, activation Preview.
- Verrouillage des dépendances de l'image déployée. **Risque technique consigné le
  2026-11-27** : l'image Preview installe les dépendances par `pip install -e ".[dev]"`,
  sans `uv.lock`. Les versions déployées peuvent donc différer de celles validées par la
  suite Linux, qui utilise `uv sync --frozen`. La CI `backend-ci` présente le même écart.
  Ce risque ne bloque pas 01B ; un **suivi est obligatoire avant la production**.
- Fiabilité de l'IP client derrière le proxy Railway : ticket transversal
  `PROXY-TRUSTED-CLIENT-IP-01` (D3 de 01B). Dans ce ticket, la limite par IP n'est qu'une
  protection secondaire.

## 6. Journal

| Date | Événement |
|---|---|
| 2026-11-26 | Audit lecture seule ; version Preview établie (`ea1edf11`) ; arbitrages CTO B1–B13 ; ouverture du ticket et rédaction PRD / ADR |
| 2026-11-26 | Arbitrages CTO provisoires sur le dossier 01A (D1–D6, texte ci-dessous) ; amendements ADR (§ 2, § 3, § 9, § 11), PRD (§ 6) et ticket (§ 2, § 3, § 4). Statuts ADR `PROPOSED`, PRD `DESIGN` et ticket `DESIGN` **inchangés** ; gates non cochées. |
| 2026-11-27 | GO BUILD formel accordé par le CTO agissant comme Product Authority et Architecture Authority. ADR approuvé avec les amendements D1 à D7 ; PRD approuvé en phase BUILD ; six gates BUILD approuvées. Base `7f11d6bf` autorisée. Le comportement FastAPI `422 json_invalid` avant authentification pour un JSON syntaxiquement malformé est accepté et documenté, sans modification globale du framework. Cette décision autorise les commits, le push et l’ouverture d’une PR en brouillon, mais n’autorise ni fusion ni déploiement Preview. |
| 2026-11-27 | Suite Linux/PostgreSQL complète sur `b2fd2705` : l'essai 3, verdict officiel, est vert (2182 passed, 0 failed, 0 error, code de sortie 0). Il a été validé par la revue CTO. Condition 1 levée. |
| 2026-11-27 | Le CTO approuve la revue des migrations `0067` / `0068` et la revue sécurité humaine de 01A sur `b2fd2705`. Conditions 2 et 5 levées. Un P3 documentaire est consigné ; option A : correction dans le premier commit de 01B. |
| 2026-11-27 | GO MERGE et GO DEPLOY Preview pour 01A. La PR #206 est fusionnée dans `feat/c3-videos-refonte-final` par le commit `dcf309753435ad57193e4ddb1a8914fe0ef2e9b1`, à condition que la tête soit `b2fd2705`. Ses parents sont `7f11d6bf` et `b2fd2705`, et son arbre est identique à celui de `b2fd2705`. Preuves après déploiement sur la Preview `dazzling-wisdom` : voir ci-dessous. |
| 2026-11-27 | Le CTO valide le contrôle après déploiement, puis donne le GO 01B. Premier commit de 01B : correction de la docstring P3 et mise à jour du ticket. |
| 2026-11-27 | Branche `feature/passport-presence-01b` poussée à `a348097c` (sans PR). Plan 01B présenté ; GO 01B avec les arbitrages D1 à D4 et deux corrections techniques (texte ci-dessous). Amendements de l'ADR (§ 4, § 6, § 9, § 10) et du PRD (§ 3, § 6, § 7). Création du ticket transversal `PROXY-TRUSTED-CLIENT-IP-01`. |
| 2026-11-27 | Étapes 2 à 5 de 01B poussées jusqu'à `7178562f`, sans PR. Relecture de l'agent sur les neuf points demandés : aucune anomalie P0, P1 ou P2 ; deux P3. Option A retenue par le CTO : corriger avant la suite Linux. P3-1 : domaine `presence-ip:` pour la clé IP ; drapeau actif → `RATE_LIMIT_KEY_PEPPER` d'au moins 32 caractères, différent de `PRESENCE_TOKEN_PEPPER`, `JWT_SECRET_KEY` et `REFRESH_TOKEN_PEPPER`. P3-2 : `403 ACCOUNT_SUSPENDED` et `403 ACCOUNT_PENDING_DELETION` documentés dans le PRD. |
| 2026-11-27 | Corrections P3-1 et P3-2 poussées dans `4d0a6004`. Suite Linux/PostgreSQL complète lancée sur ce SHA exact (14:38:32Z → 23:58:54Z) : verte (voir § 3). Condition 1 levée. |
| 2026-11-28 | PR #207 ouverte en brouillon vers `feat/c3-videos-refonte-final` (5 commits, 19 fichiers, aucune migration). Le CTO approuve la revue finale technique et la revue sécurité humaine de 01B sur `4d0a6004`, sans P0, P1 ni P2 ; aucun GO MERGE à ce stade. |
| 2026-11-28 | GO MERGE et GO DEPLOY Preview pour 01B. Contrôles juste avant la fusion : tête `4d0a6004e7dbf2b952bbc29655c48e2288fc7f4b`, base `dcf309753435ad57193e4ddb1a8914fe0ef2e9b1`, `MERGEABLE` / `CLEAN`. La PR #207 est fusionnée à 03:12:13Z par le merge commit `31aae36ebabb3ad367e1310b4a51876e92f7390c` (fusion verrouillée sur la tête attendue, branche conservée). Ses parents sont `dcf30975` et `4d0a6004`, et son arbre est identique à celui de `4d0a6004`. Preuves après déploiement : voir ci-dessous. |
| 2026-11-28 | Branche documentaire `docs/passport-presence-01b-closure` créée depuis `31aae36e` : consignation des preuves de 01B et correction du P3 documentaire du § 3 (nom de branche réel `feature/passport-presence-01b`). Lot 01C non démarré. |
| 2026-11-28 | GO MERGE de la PR documentaire #208 : merge commit `21717d6240b361139c30160d38106a613a6c8d98`, redéploiement Preview conforme (aucune migration, routes présence 404, configuration inchangée). Nettoyage local autorisé effectué. |
| 2026-11-28 | Cadrage 01C présenté (audit en lecture seule, écarts C1 à C5). Arbitrages CTO E1 à E12 et règle C5 (texte ci-dessous). GO 01C **en local** : branche `feature/passport-presence-01c-validation` depuis `21717d62`. Amendements ADR (§ 5, § 7, § 8, § 9) et PRD (§ 6). Ni push, ni PR, ni fusion, ni déploiement, ni activation sans nouveau GO. |
| 2026-11-28 | Lot 01C implémenté en local jusqu'à `18e28118` et rapport présenté. Arbitrage CTO E6 définitif (option A complétée) et validation des trois choix de conception (texte ci-dessous) ; amendement du PRD (§ 6). Suite autorisée en local : correction E6 en commit atomique, tests ciblés, analyse statique, mutations, auto-revue de `21717d62..HEAD`, rapport de sécurité. Suite Linux et gitleaks reportées après la revue humaine du diff final. Ni push, ni PR, ni déploiement, ni activation. |
| 2026-11-28 | Corrections E6 (`60654844`), `Content-Length` non ASCII (`ea185ed0`) et ADR (`e824f6bb`). Domaine présence sur `e824f6bb` : 307 passed. Revue CTO de `e824f6bb` : O1 et O2 confirmés, **NO-GO** pour publication (P1 horloge périmée après le dernier verrou, P2 course sur la désactivation du compte ; texte ci-dessous). Audit de l'ordre des verrous des flux de suspension et de suppression ; corrections P1 et P2 en local, amendement de l'ordre E1 proposé (ADR § 7). Ni suite Linux, ni gitleaks, ni push, ni PR. |
| 2026-11-28 | Corrections P1 (`fcd8a64d`), P2 (`6a96e598`) et preuves (`ab596b53`) : domaine présence 322 passed, mutations M1–M17 tuées. Revue CTO de `ab596b53` : ordre « compte participant avant Passport » **validé** ; constat A1 (suppression définitive de l'agent pendant sa confirmation : interblocage), **option C** retenue (texte ci-dessous). `ab596b53` n'est plus le SHA définitif. Ni suite Linux, ni gitleaks, ni push, ni PR. |
| 2026-11-28 | Correction A1 option C (`19b7f6c7`) : domaine présence 329 passed, mutations M1–M20 tuées. Pièces v3 préparées pour la revue. |
| 2026-11-29 | Revue CTO de `19b7f6c7` : deux P2 (ordre des verrous pour les comptes référencés en `SET NULL` ; autorisation du rejeu après le conflit d'unicité). GO de correction locale (texte ci-dessous). ADR § 7 mis à jour avec l'ordre réellement implémenté. Ni suite Linux, ni gitleaks, ni push, ni PR. |
| 2026-11-29 | Corrections sur `466f9360` (4 commits depuis `19b7f6c7`) : domaine présence 340 passed, mutations M1–M25 tuées. Pièces v4 préparées pour la revue. |
| 2026-11-30 | Décisions CTO sur `466f9360` (texte ci-dessous) : `503 PRESENCE_CONFIRMATION_BUSY` au-delà de deux redémarrages, nuance E7 consignée (ADR § 5, § 7, § 9 ; PRD § 6). GO local ; ni suite Linux, ni gitleaks, ni publication. |
| 2026-11-30 | Corrections sur `c886f870` : domaine présence 345 passed, mutations M1–M29 tuées ; pièces v5 transmises en ZIP. Bilan v5 accepté sur le fond par le CTO ; `503 PRESENCE_CONFIRMATION_BUSY` et réessai avec la même clé retenus pour `YUNIMOBILE-0015C`. Revue du diff de `c886f870` : plan de verrous à appliquer aux refus anticipés, chaque référence vérifiée dès le verrou de sa ligne (texte ci-dessous). GO Linux et gitleaks en attente de la revue. |
| 2026-11-30 | Corrections v6 sur `48aa1a27` : domaine présence 355 passed, mutations M1–M37 tuées. Demande de vérification d'une dépendance indirecte sur le schéma migré (texte ci-dessous) : **interblocage confirmé** sur `48aa1a27`, corrigé (créateur de l'événement dans le plan de verrous). Résultat consigné avant toute suite Linux ou gitleaks, qui restent non lancées. |
| 2026-11-30 | Revue de `72869318` : contrôles du diff au vert ; GO Linux et gitleaks sur ce SHA (texte ci-dessous). Gitleaks : aucune fuite (30 commits). Suite Linux/PostgreSQL complète sur `72869318719bd537cf70a6092bf4b328bf2d3395` : 2500 passed, 0 failed, 0 error, code de sortie 0 (voir § 3). `72869318` reste la référence du code testé ; ce commit ne modifie que le ticket. Branche locale ; ni push, ni PR avant le GO de publication. |
| 2026-11-30 | GO de publication (push et brouillon uniquement, texte ci-dessous). Branche poussée avec `624ba445` en tête ; PR #209 ouverte en brouillon vers `feat/c3-videos-refonte-final` (31 commits, 17 fichiers, aucune migration), SHA testé `72869318`, conditions 1 et 5 laissées ouvertes. La base avait avancé à `ec2f00a7` (commit R-PAN, fichiers `frontend/` seuls, sans recouvrement ni conflit). |
| 2026-12-01 | Le CTO accepte l'équivalence du backend entre `72869318` et la fusion simulée de `624ba445` sur `ec2f00a7`, valide la condition 1 et approuve explicitement la revue sécurité humaine de 01C (condition 5) ; décisions consignées dans la PR #209 (texte ci-dessous). |
| 2026-12-01 | GO MERGE et GO DEPLOY Preview pour 01C (texte ci-dessous). Contrôles juste avant la fusion : tête `624ba445c0f4120e520d8344123eb156bbbcf3e9`, base `ec2f00a7cc2a983f8dcb86a57b6ca6ddeb16b0dd`, inchangées ; `MERGEABLE` / `CLEAN`. La PR #209, sortie du brouillon, est fusionnée à 2026-11-30T23:14:52Z (00:14:52 heure de Paris le 2026-12-01) par le merge commit `14031590150710bcd620ae3f345e500d9a73ce04` (fusion verrouillée sur la tête attendue, branche conservée). Ses parents sont `ec2f00a7` et `624ba445` ; son arbre (`1bcd6c0a`) est identique à celui de la fusion simulée. Preuves après déploiement : voir ci-dessous. |
| 2026-12-01 | Branche documentaire `docs/passport-presence-01c-closure` créée depuis `14031590` : consignation de la livraison et des preuves de 01C. Conteneurs de test locaux arrêtés ; worktrees conservés jusqu'à la clôture documentaire. |

### Preuves après déploiement de 01A (Preview, 2026-11-27)

- **Déploiement réellement terminé** : le service backend `unified-media-preview` est en
  `SUCCESS` sur `dcf30975`, et le déploiement précédent (`7f11d6bf`) est passé à
  `REMOVED`. Le déploiement GitHub de `dcf30975` est en `success`, et non plus seulement en
  `in_progress`. Le service Web `yunicity.review` a aussi été redéployé en `SUCCESS` sur le
  même commit ; ce lot ne modifie aucun fichier Web.
- **Migrations** : le journal de pré-déploiement montre `Running upgrade 20261103_0066 ->
  20261126_0067`, puis `20261126_0067 -> 20261126_0068`. L'application démarre ensuite
  normalement.
- **`alembic_version` = `20261126_0068`** est **déduit** de ces journaux de migration
  (`alembic upgrade head` réussi jusqu'à la tête). Il n'y a **pas eu de lecture SQL
  directe** : la base Preview n'a pas d'URL publique, et le CTO a décidé de ne pas
  accepter de clé SSH Railway pour répéter cette preuve. Le CTO a accepté cette preuve
  comme équivalente au contrôle attendu.
- **`/api/v1/health`** : 200. **`/api/v1/ready`** : 200, avec `status: ready`, base `ok`
  et Redis `ok`.
- **`/api/v1/admin/presence/campaigns`** : 404 `{"detail":"Not Found"}`, réponse identique
  à celle d'une route inconnue.
- **Drapeau** : aucune variable `PRESENCE_*` n'est définie sur les services Preview, donc
  `PRESENCE_VALIDATION_ENABLED` vaut `false`. Il est inchangé.
- **Journaux** : aucune ligne `ERROR`, `WARNING`, `CRITICAL` ni `Traceback` après le
  démarrage. Le worker et la tâche cron s'exécutent sans échec (`j_failed=0`).

### Preuves après déploiement de 01B (Preview, 2026-11-28)

- **Déploiement réellement terminé** : le service backend `unified-media-preview` est en
  `SUCCESS` sur `31aae36e` (build 03:12:15Z, `SUCCESS` observé à 03:13:42Z ; healthcheck
  Railway réussi), et le déploiement précédent (`dcf30975`) est passé à `REMOVED`. Le
  déploiement GitHub de `31aae36e` est en `success`. Le service Web `yunicity.review` a
  aussi été redéployé en `SUCCESS` sur le même commit (déploiement `dcf30975` passé à
  `REMOVED`) ; ce lot ne modifie aucun fichier Web.
- **Migrations** : le journal de pré-déploiement montre l'exécution d'Alembic (`Context
  impl PostgresqlImpl`, `Will assume transactional DDL`) **sans aucune ligne `Running
  upgrade`**. Le lot ne contient aucune migration et aucun fichier ne descend de
  `20261126_0068`.
- **`alembic_version` = `20261126_0068`** est **déduit**, comme pour 01A, de ce journal et
  de l'absence de migration dans le lot. Il n'y a **pas eu de lecture SQL directe**.
- **`/api/v1/health`** : 200. **`/api/v1/ready`** : 200, avec `status: ready`, base `ok`
  et Redis `ok`.
- **Routes présence** : `POST` et `GET /api/v1/passport/me/presence-session`, `GET` et
  `POST /api/v1/admin/presence/campaigns` répondent 404 `{"detail":"Not Found"}`, réponse
  identique à celle d'une route inconnue (également sondée). Le journal d'accès de
  l'application confirme ces codes.
- **Drapeau et configuration** : aucune variable `PRESENCE_*` n'est définie sur les
  services Preview, donc `PRESENCE_VALIDATION_ENABLED` vaut `false`. Il est inchangé. Les
  noms de variables et une empreinte de leurs valeurs (hors variables `RAILWAY_*`), relevés
  sur les deux services avant puis après la fusion, sont **identiques** : aucune variable
  ni configuration distante n'a été ajoutée ou modifiée.
- **Journaux** : aucune ligne `ERROR`, `WARNING`, `CRITICAL` ni `Traceback` après le
  démarrage (`Application startup complete`). Le worker et la tâche cron s'exécutent sans
  échec (`j_failed=0`).

### Preuves après déploiement de 01C (Preview, 2026-12-01)

- **Commit livré** : merge commit `14031590150710bcd620ae3f345e500d9a73ce04` de la PR #209
  (parents `ec2f00a7` et `624ba445`). Backend identique à celui de `72869318`, SHA testé.
- **Déploiement réellement terminé** : le service backend `unified-media-preview` est en
  `SUCCESS` sur `14031590` (déploiement créé à 23:14:54Z le 2026-11-30, conteneur démarré
  à 23:16:30Z ; healthcheck Railway réussi), et le déploiement précédent (`ec2f00a7`) est
  passé à `REMOVED`. Le service Web `yunicity.review` a aussi été redéployé en `SUCCESS`
  sur le même commit (déploiement `ec2f00a7` passé à `REMOVED`) ; ce lot ne modifie aucun
  fichier Web. Le déploiement GitHub de `14031590` est en `success`.
- **Migrations** : le journal de pré-déploiement montre l'exécution d'Alembic (`Context
  impl PostgresqlImpl`, `Will assume transactional DDL`) **sans aucune ligne `Running
  upgrade`**, ni dans le journal de déploiement ni dans celui du build. Le lot ne contient
  aucune migration.
- **Révision Alembic `20261126_0068` déduite des journaux** : elle est déduite, comme pour
  01A et 01B, de ce journal et de l'absence de migration dans le lot. Il n'y a **pas eu
  de lecture SQL directe** de `alembic_version`.
- **`/api/v1/health`** : 200. **`/api/v1/ready`** : 200, avec `status: ready`, base `ok`
  et Redis `ok`.
- **Routes présence** : 404 `{"detail":"Not Found"}`, réponse identique à celle d'une
  route inconnue (également sondée), pour :
  - `POST` et `GET /api/v1/passport/me/presence-session` ;
  - `GET` et `POST /api/v1/admin/presence/campaigns` ;
  - les routes agent de 01C : `GET /api/v1/presence/campaigns/assigned`, `POST
    …/campaigns/{campaign_id}/resolve`, `POST …/campaigns/{campaign_id}/confirmations`,
    `GET …/campaigns/{campaign_id}/operations/{client_operation_id}` (identifiants
    fictifs).

  Le journal d'accès de l'application confirme ces codes.
- **Drapeau et configuration** : aucune variable `PRESENCE_*` n'est définie sur les
  services Preview, donc `PRESENCE_VALIDATION_ENABLED` vaut `false`. Il est inchangé. Les
  noms de variables et une empreinte de leurs valeurs (hors variables `RAILWAY_*`), relevés
  sur les deux services avant puis après la fusion, sont **identiques** : aucune variable
  ni configuration distante n'a été ajoutée ou modifiée.
- **Journaux** : aucune ligne `ERROR`, `WARNING`, `CRITICAL` ni `Traceback` après le
  démarrage (`Application startup complete`). Le worker et la tâche cron s'exécutent sans
  échec (`j_failed=0`).

### Arbitrages CTO du lot 01C (2026-11-28) — mot pour mot

« Le cadrage est solide. Je valide l’architecture générale, avec deux ajustements
importants sur l’expiration et la protection des réponses 422. »

| Décision | Arbitrage |
|---|---|
| **E1** | **Validée.** Ordre unique : affectation → campagne → recherche sans verrou → Passport `FOR UPDATE` → nouvelle lecture de session `FOR UPDATE` → inscription. Aucune session ne doit être verrouillée avant le Passport. |
| **E2** | **Validée avec précision.** Après le verrou Passport, la session doit être relue et tous ses états réévalués avec `clock_timestamp()`. Une session expirée encore présente renvoie `EXPIRED`; si 01B l’a déjà purgée, elle renvoie `INVALID`. Le mobile traite les deux par un nouveau scan. |
| **E3** | **Validée.** Les refus métier listés sont persistés en `rejected`. Authentification, affectation, débit, indisponibilité Redis, réutilisation incorrecte d’une clé et identifiant mal formé ne créent aucune opération. Chaque nouveau scan utilise un nouveau `client_operation_id`. |
| **E4** | **Validée.** Conserver le format Yunicity `{detail, code, errors, metadata}` avec `operation_id` et `replayed` dans `metadata`. Amender le PRD et signaler ce contrat à YUNIMOBILE-0015C. |
| **E5** | **Validée avec durcissement.** Utiliser un HMAC versionné et séparé, par exemple `operation-fingerprint:v1:` sur le JSON canonique contenant `action`, `campaign_id`, `source` et `credential_hmac`. Aucun condensat permettant un rattachement sans le poivre ne doit être stocké. |
| **E6** | **Validée.** `display_name` public non vide, sinon premier mot normalisé de `full_name`; initiale du dernier mot uniquement s’il existe au moins deux mots; jamais le nom complet. `passport_masked` expose uniquement les quatre derniers caractères; si le numéro fait moins de quatre caractères, renvoyer `null`. |
| **E7** | **Validée.** Campagne inconnue ou agent non affecté : même 403 `PRESENCE_AGENT_NOT_ASSIGNED`, sans lecture de l’identifiant ni écriture. |
| **E8** | **Validée.** Compte participant indisponible ou Passport non actif : `PASSPORT_NOT_ACTIVE`. |
| **E9** | **Validée.** Affectations actives, campagnes archivées exclues. Les campagnes fermées peuvent rester visibles comme historique. |
| **E10** | **Validée pour 01C.** Aucun blocage selon `is_test`, mais le suivi devient obligatoire avant le pilote réel. |
| **E11** | **Validée pour le pilote.** 600/h par agent, partagés entre `resolve`, `confirm` et lecture d’opération; 30/10 min pour les identifiants manuels. Valeurs configurables avec défauts, aucune nouvelle variable obligatoire. |
| **E12** | **Validée.** Un agent révoqué ne peut plus relire ses opérations. Le contrat mobile doit gérer l’état `uncertain`. |

Règle obligatoire pour C5, mot pour mot :

« Le simple champ Pydantic `str` sans `max_length` ne suffit pas : Pydantic peut encore
recopier une valeur rejetée lorsqu’elle a un mauvais type.

La route doit utiliser un **parseur local sécurisé**, sans modifier globalement FastAPI :

- lecture bornée du corps de la requête ;
- décodage JSON et validation contrôlés dans le domaine présence ;
- aucune erreur Pydantic brute renvoyée ;
- aucun corps, jeton, code ou fragment de valeur dans les réponses, journaux ou traces ;
- réponse contrôlée `422 PRESENCE_CREDENTIAL_INVALID`;
- tests avec chaîne trop longue, objet, liste, nombre, enveloppe incorrecte et JSON
  syntaxiquement malformé contenant un marqueur secret.

L’OpenAPI peut décrire le schéma attendu séparément, mais ne doit pas réintroduire la
validation automatique qui fait écho à la donnée. »

« GO pour PASSPORT-PRESENCE-01C en local […] Aucun push, aucune PR, aucune fusion, aucun
déploiement et aucune activation du drapeau sans nouveau GO. Les worktrees 01A/01B
restent intacts. »

### Publication, conditions et fusion de 01C (2026-11-30 et 2026-12-01) — mot pour mot

GO de publication (2026-11-30) :

« GO publication pour 01C. Pousse la branche avec 624ba445 en tête et ouvre la PR en
brouillon vers feat/c3-videos-refonte-final. Indique 72869318 comme le SHA testé et précise
que 624ba445 modifie uniquement le ticket. Laisse les conditions 1 et 5 ouvertes en
attendant mon approbation explicite. Ce GO couvre le push et le brouillon uniquement. »

Conditions 1 et 5 (2026-12-01) :

« Pour la PR #209, j’accepte l’équivalence du backend entre 72869318, le SHA testé, et le
résultat simulé de la fusion de 624ba445 sur ec2f00a7. Je valide la condition 1 et
j’approuve explicitement la revue sécurité humaine de 01C pour la condition 5. Consigne
ces deux décisions dans la PR. Le GO MERGE fera l’objet d’une décision séparée. »

GO MERGE (2026-12-01) :

« GO MERGE pour la PR #209 et le redéploiement automatique de la Preview. Juste avant la
fusion, confirme que la tête est toujours 624ba445 et la base ec2f00a7. Si l’un des deux
SHA a changé, revérifie l’équivalence et rapporte le résultat avant de fusionner. Sinon,
fusionne en conservant la branche. Garde PRESENCE_VALIDATION_ENABLED=false. Après le
déploiement, confirme que /api/v1/health et /api/v1/ready répondent 200, que les routes de
présence répondent 404 et qu’aucune nouvelle migration n’a été appliquée. »

Clôture documentaire (2026-12-01) :

« Crée une branche de documentation depuis 14031590 et ouvre une PR de clôture qui modifie
uniquement le ticket PASSPORT-PRESENCE-01. Consigne le commit livré, les contrôles Preview
et le fait que la révision Alembic est déduite des journaux, sans lecture SQL directe.
Arrête les conteneurs de test locaux ytest-presence-pg et ytest-presence-redis. Conserve
les worktrees jusqu’à la clôture documentaire. »

### GO Linux et Gitleaks sur `72869318` (2026-11-30) — mot pour mot

« GO pour lancer la suite Linux complète et Gitleaks sur 72869318. Consigne le SHA complet
et les résultats. Attends le GO de publication avant le push ou l’ouverture de la PR. »

« Les contrôles du diff sont au vert. La suite Linux tourne sur `72869318`. Laisse le PC
branché, couvercle ouvert et veille désactivée jusqu’au résumé final de pytest.

Pour le **GO de publication**, il reste à consigner le résultat complet de pytest et le
verdict explicite de Gitleaks sur le même SHA. Si la mise à jour du ticket crée un nouveau
commit, conserve `72869318` comme référence du code testé. D’ici là, on garde la branche
locale. »

Résultats : § 3, « État pour 01C ».

### Demande sur `48aa1a27` (2026-11-30) — mot pour mot

« Sur 48aa1a27, vérifie ce scénario avec un test PostgreSQL ciblé sur le schéma migré. La
campagne est liée à un événement dont le créateur devient éditeur de l’inscription après
la lecture initiale. Vérifie si sa suppression définitive peut interbloquer avec la
confirmation. Si le test confirme le cycle, couvre cette dépendance indirecte avant de
verrouiller les lignes métier et vérifie que les deux transactions se terminent. Préserve
le 403 prioritaire et les deux redémarrages maximum. Consigne le résultat avant de lancer
la suite Linux ou Gitleaks. »

Résultat :

- **Schéma migré.** Le test reconstruit la base par `alembic upgrade head` depuis un
  schéma vide (le reste de la suite utilise `create_all`). Chaîne indirecte relevée dans
  le catalogue : `users` →(`CASCADE`) `local_events.created_by_user_id` →(`SET NULL`)
  `presence_campaigns.local_event_id`.
- **Cycle confirmé sur `48aa1a27`.** La confirmation tient la campagne et attend le
  Passport ; la suppression du créateur met à `NULL` l'auteur de l'inscription, puis
  attend la campagne ; la confirmation attend alors l'inscription. PostgreSQL détecte
  l'interblocage (`deadlock detected`) et annule la suppression. Le cycle se produit
  dans l'ordre des déclencheurs du schéma migré **et** dans l'ordre inverse (contrainte
  recréée), ordre qui dépend des OID d'une base donnée.
- **Correctif.** Le créateur de l'événement est une référence de la campagne : lu à la
  découverte, verrouillé avec les autres comptes avant l'affectation et la campagne,
  revérifié dès le verrou de la campagne. Les deux transactions se terminent : la
  confirmation (`201`, sans redémarrage) puis la suppression (événement supprimé,
  références mises à `NULL`).
- **Inchangés** : `403` prioritaire d'une affectation révoquée et limite de deux
  redémarrages (tests et mutants existants).
- **Garde** : une seconde chaîne indirecte existe (`passports` → `presence_sessions`),
  déjà couverte (participant verrouillé d'abord, Passport avant ses sessions). Un test du
  catalogue migré échoue si une nouvelle chaîne apparaît.

### Demande après la revue de `c886f870` (2026-11-30) — mot pour mot

« applique le plan de verrous aussi aux refus anticipés et vérifie chaque référence dès
l’acquisition du verrou de sa ligne, avant d’attendre le suivant. Ajoute des tests
PostgreSQL ciblés pour les deux chemins, en conservant les réponses 403 attendues et
l’absence de consommation en cas d’échec. Fige ensuite le nouveau SHA pour la revue. »

Application (ADR § 7) :

- refus anticipés (affectation inactive, campagne fermée ou hors fenêtre, identifiant
  inconnu) : auteur de l'affectation et créateur de la campagne verrouillés avant ces
  lignes ;
- même règle pour les rejeux (opération existante, rejeu après un conflit d'unicité),
  qui verrouillent aussi l'affectation : le principe « tout compte référencé avant sa
  ligne » couvre tous les chemins. Le rejeu après un conflit d'unicité passe par la
  boucle de tentatives, donc par la même limite ;
- chaque ligne verrouillée (affectation, campagne, Passport, session, inscription) est
  vérifiée aussitôt ; une référence hors du plan relance la tentative avant l'attente du
  verrou suivant ;
- une affectation révoquée sous son verrou donne `403` avant la vérification de son
  auteur : ce refus n'écrit rien et n'attend aucun autre verrou. Il garde ainsi sa
  priorité à la dernière tentative, comme l'a confirmé le CTO dans son bilan de la v5.

### GO local après la revue de `466f9360` (2026-11-30) — mot pour mot

« GO local sur PASSPORT-PRESENCE-01C, depuis 466f9360. Remplace la tentative non vérifiée
après deux redémarrages par un rollback et une 503 réessayable. Documente le code et la
réutilisation de la même clé d’idempotence. Ajoute un test déterministe qui atteint la
limite et vérifie zéro présence, zéro opération et zéro consommation.

Consigne la nuance E7 dans l’ADR et le PRD. Couvre l’affectation déjà inactive au contrôle
initial, la révocation pendant la confirmation et la révocation avant une nouvelle
tentative. Garde les garanties du rejeu après conflit d’unicité, de T1 et de T2.

Rejoue les tests ciblés, la suite présence, Ruff, mypy strict et git diff --check. Fournis
le nouveau SHA, le delta depuis 19b7f6c7, le rapport actualisé et le manifeste SHA-256. La
suite Linux, Gitleaks et la publication restent hors de ce GO. »

Décisions détaillées transmises avec ce GO, mot pour mot :

« 1. Arrêter la confirmation si les références ne se stabilisent pas. Garde la limite de
deux redémarrages. Si une référence change encore, annule la transaction et renvoie une
503 réessayable, sans enregistrer d’opération ni consommer la session. Réutilise un code
existant s’il décrit ce cas. Sinon, je recommande d’autoriser un code dédié, documenté
dans le PRD. Le client doit pouvoir réessayer avec la même clé d’idempotence.

2. Accepter la nuance E7 pour une révocation concurrente. Une affectation déjà inactive au
contrôle initial doit toujours donner 403 avant toute recherche de session. Si elle est
révoquée pendant la requête, j’accepte la lecture interne issue du contrôle initial, à
condition que la revérification sous verrou renvoie 403, sans donnée de session dans la
réponse ni écriture. Documente cette distinction dans l’ADR et le PRD, et vérifie qu’elle
s’applique aussi après chaque redémarrage. »

Application : aucun code existant ne décrit ce cas (`RATE_LIMIT_BACKEND_UNAVAILABLE` :
Redis indisponible ; `PRESENCE_SESSION_UNAVAILABLE` : émission 01B). Code dédié `503
PRESENCE_CONFIRMATION_BUSY`, documenté au PRD § 6.

### GO de correction locale après la revue de `19b7f6c7` (2026-11-29) — mot pour mot

« GO pour corriger en local les deux P2 relevés sur PASSPORT-PRESENCE-01C.

Repars du SHA 19b7f6c7e60a07ac91dad9477bb37dfc2b79d1cc. Vérifie la branche et l’état du
worktree, puis relis CLAUDE.md, le ticket, l’ADR § 7 et § 9 et le PRD § 6. Préserve le
travail existant.

1. P2 — Ordre des verrous quand le participant cumule plusieurs rôles

Le verrou du compte agent en premier règle A1 dans les cas couverts. Il reste un cas où la
confirmation verrouille la campagne ou l’affectation avant le compte du participant, alors
que la suppression définitive de ce compte suit l’ordre inverse à cause des références ON
DELETE SET NULL.

Vérifie dans la migration 0067 les références concernées, notamment
presence_campaigns.created_by_user_id et presence_agent_assignments.changed_by_user_id.
Corrige l’ordre des verrous en tenant compte du cycle complet. Préserve le contrôle de
l’affectation avant toute recherche de session, l’ordre Passport → session et les
garanties T1/T2. Toute décision fondée sur une lecture préalable doit être revérifiée
sous les verrous de la transaction.

Ajoute des tests PostgreSQL déterministes dans les deux ordres pour un participant qui a
créé la campagne et pour un participant qui a modifié l’affectation de l’agent. Vérifie
la fin des deux transactions, l’absence d’interblocage et l’état final des présences,
opérations et sessions. Utilise une synchronisation explicite ou l’observation des
attentes PostgreSQL.

2. P2 — Autorisation après le rollback du conflit d’unicité

Dans _replay_committed(), la transaction précédente a libéré ses verrous. Reprends le
contrôle du compte agent puis de l’affectation dans la nouvelle transaction, avant de
relire ou de renvoyer l’opération. Réutilise la logique du chemin normal si possible.

Couvre le rejeu autorisé, la révocation de l’affectation et la suppression du compte entre
le rollback et la relecture. Attendus : rejeu idempotent pour l’agent autorisé, 403 pour
l’affectation révoquée, 401 pour le compte supprimé. Aucune écriture supplémentaire et
aucun 500 dans ces cas.

Livraison attendue

- Commits locaux ciblés et mise à jour de l’ADR et du ticket avec l’ordre réellement
  implémenté.
- Résultats des tests ciblés, de la suite du domaine présence, de Ruff et de mypy strict.
- Nouveau SHA, delta depuis 19b7f6c7, rapport de sécurité actualisé et manifeste SHA-256
  pour la revue.

Périmètre du GO : corrections et vérifications locales. Suite Linux complète et Gitleaks
après revue du nouveau SHA. Push, PR, fusion, déploiement et activation du drapeau restent
hors de ce GO. »

### Revue CTO de `ab596b53` (2026-11-28) — mot pour mot

« Les corrections P1/P2 sont maintenant convaincantes : **je valide l’ordre “compte
participant avant Passport”**. Les tests dans les deux ordres, la reproduction de l’ancien
deadlock et les mutants M13–M17 apportent les preuves attendues.

Pour **A1, je choisis l’option C**.

### Pourquoi C plutôt que le P3 proposé

Un interblocage reproductible lors d’une suppression définitive n’est pas seulement
documentaire, même si l’opération vient aujourd’hui d’un script de maintenance :

- PostgreSQL annule réellement une opération ;
- la suppression devient imprévisible et nécessite une reprise manuelle ;
- une future purge automatisée hériterait du défaut ;
- l’authentification de l’agent peut devenir périmée pendant la transaction.

L’option B supprimerait probablement le deadlock, mais verrouiller le compte sans
revérifier son état laisserait un agent suspendu ou en suppression terminer une
confirmation commencée auparavant.

### Ordre amendé retenu

Le compte de l’agent doit être verrouillé en `FOR SHARE` et revérifié **avant
l’affectation**. Ensuite, conserver l’ordre déjà corrigé pour le participant :

1. compte agent `FOR SHARE` + disponibilité ;
2. affectation `FOR SHARE` ;
3. campagne `FOR SHARE` ;
4. recherche de session sans verrou ;
5. compte participant `FOR SHARE` + disponibilité ;
6. Passport `FOR UPDATE` ;
7. session `FOR UPDATE` ;
8. inscription `FOR SHARE` ;
9. T1, décisions ;
10. T2 atomique au moment de l’écriture.

Cette règle suit le principe global : **verrouiller les comptes avant leurs lignes
métier dépendantes**.

### Preuves supplémentaires requises

Avant de figer le prochain SHA :

- suppression définitive de l’agent dans les deux ordres ;
- suspension de l’agent dans les deux ordres ;
- demande de suppression de l’agent dans les deux ordres ;
- confirmation refusée si son compte devient indisponible avant l’obtention du verrou ;
- aucune présence, opération ou consommation lors du refus ;
- mutant sans verrou agent ;
- mutant verrou agent placé après l’affectation ;
- mutant supprimant la revérification de disponibilité.

Le cas agent = participant doit également rester sans deadlock et aboutir au refus
d’auto-validation prévu.

Donc :

- **ordre participant amendé : validé** ;
- **A1 : option C** ;
- **`ab596b53` n’est plus le SHA définitif**, puisqu’une correction est requise ;
- toujours pas de Linux, Gitleaks, push ou PR avant le nouveau diff figé. »

### Revue CTO de `e824f6bb` (2026-11-28) — mot pour mot

« ### Arbitrages

- **O1 confirmé** : conserver le rendu existant, aplati :
  ```json
  {
    "detail": "...",
    "code": "...",
    "errors": [],
    "operation_id": "...",
    "replayed": false
  }
  ```
  Ici, « métadonnées » désigne des champs additionnels, pas un objet `metadata`. Aucun
  changement du gestionnaire global.

- **O2 confirmé** : avec un pseudonyme distinct, `display_name` utilise ce pseudonyme et
  `initial` reste dérivée du dernier mot de `full_name` lorsqu’il comporte au moins deux
  mots. Le nom complet n’est jamais renvoyé.

Les limites sur le pseudonyme et `no-store` sont acceptables comme P3 documentés. Le suivi
`is_test` reste bloquant avant le pilote réel. »

« Globalement, le lot est sérieux et bien construit : parser local borné, idempotence,
HMAC, ordre des verrous, minimisation des données et tests de mutation sont de bon niveau.
Les empreintes des fichiers correspondent aussi au manifeste.

Mais mon verdict est **NO-GO pour publication sur le SHA `e824f6bb`**. J’ai trouvé un
défaut transactionnel réel.

### P1 — Horloge périmée après le dernier verrou

Le code lit `clock_timestamp()` après le verrou du Passport, puis attend encore le verrou
de l’inscription. Après cette attente, il réutilise l’ancienne heure […].

Conséquences possibles pendant l’attente du verrou d’inscription :

- une présence peut être enregistrée après la fermeture de la campagne ;
- une présence déjà existante peut renvoyer `already_processed` avant même la
  revérification de la fenêtre ;
- l’expiration peut également être évaluée dans le mauvais ordre.

Le test actuel ne bloque que le Passport, pas l’inscription. La phrase du rapport
affirmant une relecture « après les verrous » est donc incorrecte.

Correction attendue :

1. Relire `clock_timestamp()` après le verrou de l’inscription.
2. Revérifier fenêtre et expiration avant `recorded_presence`.
3. Idéalement, protéger atomiquement la consommation avec la fenêtre de campagne, comme
   l’expiration l’est déjà.
4. Ajouter un test où le verrou d’inscription est conservé jusqu’après
   `presence_closes_at`, plus le cas d’expiration.
5. Ajouter un mutant supprimant cette nouvelle relecture.

### P2 — Course sur la désactivation du compte

`participant_account()` lit `User.is_active` et `deletion_requested_at` sans verrou […].

Une désactivation ou demande de suppression peut donc être validée juste après cette
lecture, puis la présence être enregistrée malgré tout. Il faut auditer l’ordre des
verrous des flux de suspension/suppression, sérialiser cette vérification et ajouter les
tests concurrents dans les deux ordres. Je déconseille d’ajouter simplement un verrou sans
cet audit, car cela pourrait créer un interblocage avec les flux existants.

### Décision

- Ne pas lancer encore la suite Linux ni Gitleaks.
- Ne pas pousser et ne pas ouvrir de PR.
- Corriger ces deux points, rejouer les tests présence et les mutations, puis refaire la
  revue humaine sur le nouveau SHA.

Le reste du lot me paraît sain. Ce n’est pas une « usine à gaz » : la revue vient
justement d’attraper deux courses que les 307 tests actuels ne couvrent pas. »

Les « […] » remplacent des liens vers des lignes du diff, qui pointaient vers un
environnement de revue externe.

### Arbitrage CTO E6 définitif et choix de conception de 01C (2026-11-28) — mot pour mot

« Je retiens **l’option A**, avec un complément indispensable pour respecter réellement
« jamais le nom complet ».

Arbitrage E6 définitif

1. Normaliser `display_name` et `full_name` avec NFC, espaces fusionnés, `strip()` et
   comparaison insensible à la casse.
2. Si `display_name` est non vide et différent de `full_name` normalisé : l’utiliser.
3. Sinon, si `full_name` contient au moins deux mots :
   - `display_name` = premier mot ;
   - `initial` = première lettre du dernier mot.
4. Si `full_name` ne contient qu’un seul mot :
   - `display_name = null` ;
   - `initial = null`.
5. Ne jamais renvoyer directement `full_name`.
6. Conserver `passport_masked`; il permettra encore de distinguer le participant.

Tests obligatoires : profil initialisé avec le nom complet, différences de
casse/espaces/Unicode, pseudonyme légitime, nom composé et nom à un seul mot.

Choix de conception

- Participant ou Passport inactif : **validé**, 403 sans aperçu.
- Corps borné lu avant l’affectation mais analysé après : **validé**, à condition que
  l’authentification et les limites de débit soient déjà passées et qu’aucun contenu
  brut ne soit journalisé.
- Présence supprimée : **validé**, rejeu avec `presence_id: null`. Le PRD doit préciser
  que l’identité de la réponse est garantie sauf pour les références effacées
  ultérieurement au titre de la suppression des données.

Suite autorisée en local

1. Corriger E6 dans un commit atomique.
2. Rejouer les tests ciblés, l’analyse statique et les mutations.
3. Faire l’auto-revue complète de `21717d62..HEAD`.
4. Préparer le rapport de sécurité et le diff final pour notre revue humaine.

N’exécute pas encore la longue suite Linux : faisons d’abord la revue du diff final pour
éviter de devoir la recommencer après une correction.

Toujours aucun push, aucune PR, aucun déploiement et aucune activation du drapeau. Après
notre revue humaine, nous lancerons la suite Linux et gitleaks sur le SHA définitif, puis
je trancherai la publication. »

Lecture appliquée (signalée au CTO) : les points 3 et 4 sont les deux branches du « sinon »
du point 2 ; un pseudonyme retenu au point 2 est donc renvoyé même si `full_name` ne compte
qu'un mot. `initial` suit l'E6 d'origine (dernier mot de `full_name`, au moins deux mots),
y compris avec un pseudonyme.

### Décisions CTO du 2026-11-28 (revues et fusion de 01B) — mot pour mot

- « J'approuve la revue finale technique et la revue sécurité humaine de
  PASSPORT-PRESENCE-01B sur le SHA 4d0a6004e7dbf2b952bbc29655c48e2288fc7f4b. Aucun P0, P1
  ou P2 n'est relevé. Les suivis P3 et dettes déjà consignés sont acceptés et ne bloquent
  pas ce lot. »
- « Aucun GO MERGE n'est encore accordé. »
- « GO MERGE PR #207 et GO DEPLOY Preview automatique, uniquement si juste avant la
  fusion : tête exacte : 4d0a6004e7dbf2b952bbc29655c48e2288fc7f4b ; base exacte :
  feat/c3-videos-refonte-final à dcf30975… ; état fusionnable et sans conflit ; fusion par
  merge commit, sans squash, rebase ni suppression de branche. » (liste d'origine rendue
  en ligne)
- « Si un contrôle échoue, arrêter et rapporter l’écart. Ne pas activer le drapeau. »
- « Pas d’autorisation de fusionner cette PR documentaire sans nouveau GO. Ne pas démarrer
  01C. »

### Décisions CTO du 2026-11-27 (revues, fusion, déploiement, 01B) — mot pour mot

- « J’approuve la revue des migrations 0067 et 0068 ainsi que la revue sécurité humaine de
  PASSPORT-PRESENCE-01A sur b2fd2705281be72b25b186c574e8454852929a1e. Les conditions 2 et
  5 peuvent être levées. »
- « Pour le P3 documentaire de presence_feature.py, je retiens l’option A : le consigner
  maintenant dans le corps de la PR #206 et corriger la docstring dans le premier commit de
  01B. Aucun changement ne doit être apporté au SHA validé de 01A. »
- « GO MERGE et GO DEPLOY Preview pour PASSPORT-PRESENCE-01A. […] Cette autorisation couvre
  le redéploiement automatique de la Preview et l’exécution surveillée des migrations 0067
  puis 0068. Le drapeau PRESENCE_VALIDATION_ENABLED doit rester désactivé. »
- « J’accepte donc cette preuve comme équivalente au contrôle attendu d’`alembic_version`. »
- « GO pour démarrer PASSPORT-PRESENCE-01B, conformément au PRD, à l’ADR, au modèle de
  menace et au ticket. »
- « L’écart des dépendances Preview non verrouillées doit être consigné comme risque
  technique et faire l’objet d’un suivi avant la production, mais il ne bloque pas 01B. »
- « Aucun changement du drapeau en Preview et aucune activation des routes sans nouvelle
  autorisation. »

### Arbitrages CTO du lot 01B (2026-11-27) — mot pour mot

| Décision | Arbitrage CTO |
|---|---|
| D1 — Sessions vivantes | **3 maximum par Passport.** Au-delà : `429`, sans invalider une session encore active. Ajouter `Retry-After` calculé sur la première expiration. Amender l’ADR et documenter le code d’erreur. |
| D2 — Redis | **`REDIS_URL` obligatoire dès que le drapeau est actif**, dans tous les environnements. URL absente : refus au démarrage. Redis indisponible à l’exécution : `503`, aucune session créée. |
| D3 — Limite IP | **600/h acceptée comme protection secondaire uniquement.** Elle ne doit jamais être présentée comme une garantie de sécurité tant que la confiance accordée à `X-Forwarded-For` sur Railway n’est pas prouvée. Créer immédiatement un ticket transversal sur les IP de proxy fiables. |
| D4 — Horloge | **Horloge PostgreSQL obligatoire**, mais utiliser `clock_timestamp()` et non `now()`. |

« Pourquoi `clock_timestamp()` : dans PostgreSQL, `now()` reste figé au début de la
transaction. Une requête ayant attendu le verrou du Passport pourrait donc créer une
session dont une partie des 60 secondes est déjà consommée. Utiliser l’horloge réelle :
après acquisition du verrou pour calculer `expires_at` ; dans les prédicats d’expiration
et de consommation de 01C ; dans les tests de concurrence. »

« Deuxième correction : la probabilité de collision du code n’est pas exactement `2⁻⁴⁰`
si les condensats historiques restent stockés. Elle est approximativement proportionnelle
au nombre de codes déjà conservés, soit `N / 2⁴⁰` pour le prochain tirage. Le mécanisme
de trois tentatives reste acceptable, mais le texte et les tests doivent employer la
formulation correcte. »

Ordre de travail validé :

1. commit documentaire dédié : ADR, PRD et ticket avec D1 à D4, le plafond,
   `Retry-After`, `clock_timestamp()` et le ticket transversal `X-Forwarded-For` ;
2. types et fonctions pures de génération, normalisation et HMAC, avec tests unitaires ;
3. repository et service transactionnel ;
4. endpoint et rate limiting fail-closed ;
5. tests d’intégration, concurrence, absence de secrets et isolation ;
6. revue sécurité, puis suite Linux sur le SHA exact avant toute PR.

Exigences supplémentaires, mot pour mot :

- « Le plafond de trois doit être contrôlé **sous le verrou du Passport**. »
- « Le décompte doit utiliser uniquement `consumed_at IS NULL AND expires_at >
  clock_timestamp()`. »
- « Un `429` lié au plafond ne doit révéler aucun jeton ni condensat. »
- « Les collisions doivent être rejouées dans un savepoint sans laisser de ligne ou
  d’audit partiel. »
- « La suspension concurrente doit être testée dans les deux ordres de verrouillage. »
- « Aucun secret, code manuel ou QR en clair dans les logs, Redis, erreurs ou colonnes. »
- « Le drapeau Preview reste désactivé. Aucun déploiement ni activation pendant 01B. »

### Arbitrages CTO D1–D6 (2026-11-26) — texte consigné mot pour mot

| Décision | Arbitrage CTO |
|---|---|
| **D1 — ADR** | **Accord conditionnel avec amendement.** Ne pas encore passer à `APPROVED`. Ajouter `0068`, compléter les index, les erreurs et les trois risques. Approbation formelle après les résultats. |
| **D2 — PRD** | **Aucune gate cochée pour l’instant.** Les six gates seront arbitrées individuellement après le §7 complet. |
| **D3 — Ticket §4** | **Amender le critère.** Autoriser explicitement `users.is_test` et la convergence sans réécriture de données de `is_system_account` et `force_password_reset`. `0068` reste dans le lot. |
| **D4 — Administration** | **Confirmé.** « Aucun endpoint public d’administration » signifie : routes `/admin/presence/*`, accessibles exclusivement au staff autorisé, jamais anonymes ni ouvertes aux utilisateurs ordinaires. |
| **D5 — Base** | **Dérogation approuvée sous contrôle.** Repartir de `7f11d6bf`, à condition de vérifier que `ea1edf11..7f11d6bf` ne contient que les documents annoncés et que `7f11d6bf` appartient bien à la lignée de la branche cible. L’ancienne branche sans commit reste intacte. |
| **D6 — Sécurité** | **Approuvé.** Ajouter une cinquième condition de fusion : revue sécurité humaine explicite, distincte de l’auto-revue de l’agent. |

Compléments CTO (2026-11-26), mot pour mot :

- « Les contrôles D5 sont concluants : la dérogation pour repartir de `7f11d6bf` est
  désormais validée définitivement. »
- « J’approuve également l’ajout de `PRESENCE_CAMPAIGN_NOT_FOUND` au PRD. Puisque ce code
  est implémenté, il fait partie du contrat API et doit être documenté. »

### GO BUILD formel (CTO, 2026-11-27) — D7 et conditions restantes, mot pour mot

D7 — JSON syntaxiquement malformé. Option recommandée **acceptée** :

- un JSON syntaxiquement malformé peut produire `422 json_invalid` avant authentification
  en raison du fonctionnement de FastAPI 0.136.1 ;
- ce comportement est accepté pour 01A parce qu’il ne révèle ni l’existence de la campagne
  ni une donnée métier, ne produit aucun code `*_NOT_FOUND` et n’effectue aucune écriture ;
- un corps syntaxiquement valide mais métier invalide reste traité après authentification ;
- aucun contournement global de FastAPI ne doit être introduit dans ce lot ;
- cette limite et ses preuves doivent être ajoutées à l’ADR §9.

La fusion restera interdite jusqu’à :

- suite Linux/PostgreSQL complète verte ;
- revue satisfaisante de `0067` et `0068` ;
- revue sécurité humaine explicite.

« GO BUILD accordé. Aucun GO MERGE ni GO DEPLOY n’est accordé. »
