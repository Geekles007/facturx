# Quitter Supabase — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** remplacer Supabase (Auth, PostgREST, Storage, Edge Functions, `pg_cron`) par un Postgres 17 sur Coolify et un serveur Node à nous, sans rien changer à ce que voit l'utilisateur, puis basculer les comptes existants.

**Architecture :** un paquet `serveur/` (Node 22, Hono, AGPL) sert `/serveur/*` sur l'origine du site. Better Auth y tient les comptes dans notre base. Les routes de données passent sous RLS par le rôle `facturx_utilisateur`. Les chemins système (émission, import, relances, purge) passent par `facturx_systeme`. Les fichiers vont chez Scaleway par S3. Le code des Edge Functions est repris : ce sont déjà des gestionnaires `(req: Request) => Promise<Response>`, montés tels quels dans Hono. Le Studio remplace `supabase-js` par un client `fetch` typé, injecté là où il recevait un `SupabaseClient`.

**Tech Stack :** Node 22, TypeScript, Hono et `@hono/node-server`, Better Auth, `postgres` (postgres.js, déjà employé), `@aws-sdk/client-s3` et `@aws-sdk/s3-request-presigner`, `bcryptjs`, Vitest ; Postgres 17, pgTAP, `pg_prove` ; Docker Compose (Postgres, MinIO, Mailpit) ; Brevo ; `age`.

**Spec :** [docs/superpowers/specs/2026-12-14-sortie-de-supabase-design.md](../specs/2026-12-14-sortie-de-supabase-design.md). Elle s'appuie sur celle des comptes, [2026-11-03-comptes-et-suivi-design.md](../specs/2026-11-03-comptes-et-suivi-design.md), dont les règles restent en vigueur.

## Global Constraints

- Messages de commit en français, dans le style du dépôt ; **aucune mention de Claude ni d'Anthropic**, ni trailer `Co-Authored-By`, ni « Generated with ».
- Commentaires en français, à la densité du code voisin ; Biome (2 espaces, guillemets simples, 100 colonnes) ; `pnpm lint` passe à chaque commit.
- `serveur/` est sous **AGPL-3.0-or-later**, avec son `LICENSE`, comme `supabase/` aujourd'hui. Le reste du dépôt reste sous MIT.
- **Postgres 17**, jamais exposé sur Internet. **Node 22**.
- Rôles : `facturx_proprietaire` (migrations), `facturx_utilisateur` (sans connexion, sous RLS), `facturx_systeme` (sans connexion, `BYPASSRLS`, aucun droit sur le schéma), `facturx_serveur` (connexion, membre des deux précédents). Le réglage de l'utilisateur courant s'appelle **`facturx.utilisateur`**.
- Le Studio parle au serveur sous **`/serveur/`**, sur l'origine du site. Cookie de session `Secure`, `HttpOnly`, `SameSite=Strict`, propre à l'hôte. Cookie témoin **`facturx_connecte=1`**, non `HttpOnly`. Toute requête autre que `GET` ou `HEAD` sans en-tête `Origin` égal à `FACTURX_ORIGINE` reçoit 403 `ORIGINE`.
- Buckets Scaleway `fr-par` : **`facturx-factures`** et **`facturx-fichiers`**, privés. Chemins inchangés : `{entreprise_id}/{facture_id}.pdf` et `{entreprise_id}/…`. URL présignées valables **60 secondes**.
- Les règles des comptes restent : `emettre` **60 par heure** et par compte ; relances **une par facture tous les 3 jours**, **20 par jour** ; corps de **10 Mio** au plus ; logo PNG ou JPEG **1 Mo**, police TTF **2 Mo**, type vérifié par les octets ; délai de grâce **30 jours** ; PDF orphelins effacés après **1 jour**.
- Mot de passe : **8 caractères** au moins à l'inscription et au changement ; un compte migré avec un mot de passe plus court se connecte toujours.
- Erreurs au format actuel `{ code, message, details? }`, mêmes statuts et codes ; une session absente ou expirée donne **401 `SESSION`**, partout.
- Tout libellé ajouté au Studio existe en français et en anglais dans `site-src/studio/i18n.ts`.
- Sans compte, le Studio ne charge rien du code du compte (`import()` à la première connexion, comme aujourd'hui).
- Variables d'environnement du serveur : `DATABASE_URL`, `FACTURX_ORIGINE`, `FACTURX_SECRET_AUTH` (32 octets au moins), `S3_ENDPOINT`, `S3_REGION`, `S3_CLE`, `S3_SECRET`, `S3_BUCKET_FACTURES`, `S3_BUCKET_FICHIERS`, `BREVO_API_KEY`, `COMPTE_EXPEDITEUR`, `RELANCES_EXPEDITEUR`, `FACTURX_TESTS`.
- Journaux du serveur : une ligne JSON par erreur, comme `traiter` aujourd'hui ; jamais de corps de requête, de cookie, de mot de passe, de jeton ni d'en-tête `Authorization`.
- Rien n'est supprimé de `supabase/` avant la tâche 18 : la production tourne dessus jusqu'à la bascule.

## Review Focus

1. **Compte migré au mot de passe court.** Un compte créé avec 6 caractères (le minimum de Supabase) se connecte après la migration, et son empreinte passe en scrypt. Test : tâche 5, « compte migré, mot de passe de 6 caractères ».
2. **Compte migré non confirmé.** Ses anciens liens de confirmation sont morts. Il doit pouvoir en demander un nouveau, confirmer, puis émettre. Test : tâche 16, « non confirmé à la migration : renvoi, confirmation, émission ».
3. **Adresse en majuscules.** `Marie@Exemple.fr` à la connexion trouve le compte migré `marie@exemple.fr`. Supabase rangeait les adresses en minuscules. Test : tâche 5, « adresse en majuscules ».
4. **Identifiant d'une autre entreprise dans l'adresse.** `GET /serveur/donnees/factures/<id d'une autre entreprise>` répond 404, comme un identifiant inexistant, sans rien révéler. Un chemin de fichier avec `..`, `%2e%2e` ou un autre `entreprise_id` répond 400. Tests : tâche 9, « facture d'une autre entreprise : 404 » ; tâche 10, « chemin hors de l'entreprise ».
   *Note du 14 décembre 2026 (revue finale de la branche) : l'identifiant d'une autre entreprise placé dans un chemin de fichier ne donne pas 400. Le chemin est toujours rangé sous le dossier de l'entreprise de l'appelant : `<autre id>/logo` devient le sous-dossier `<son id>/<autre id>/logo` de sa propre entreprise, qui n'existe pas, et la réponse est 404. Aucun objet d'une autre entreprise n'est atteint ; c'est aussi sûr que le 400 prévu. Pas de changement de code.*
5. **Deux émissions simultanées avec le nouveau pool.** Elles obtiennent deux numéros consécutifs, sans doublon ni trou, et le quota horaire compte les deux. Test : tâche 7, « deux émissions simultanées ».

---

## Phase A — Le socle

### Task 1: Paquet `serveur/`, pile locale, santé

**Files:**
- Create : `serveur/package.json`, `serveur/tsconfig.json`, `serveur/LICENSE` (copie de `supabase/LICENSE`), `serveur/vitest.config.ts`, `serveur/src/config.ts`, `serveur/src/app.ts`, `serveur/src/index.ts`, `serveur/test/sante.test.ts`, `docker-compose.yml` (racine), `docker/postgres-pgtap.Dockerfile`
- Modify : `pnpm-workspace.yaml` (ajouter `serveur`), `package.json` (scripts), `LICENSE` (dossier `serveur/` sous AGPL), `biome.json` si besoin

**Interfaces :**
- Produces : `lireConfig(env = process.env): Config`, qui lève une erreur nommant la première variable manquante. `Config` a un champ par variable des Global Constraints, en camelCase.
- Produces : `creerApp(deps: Dependances): Hono`, où `Dependances = { config: Config; sql: Sql; stockage: Stockage; auth: Auth }`. Les champs s'ajoutent tâche après tâche. Les tests construisent l'app avec leurs propres dépendances.
- Produces : `docker compose up -d` démarre :
  - `postgres` : Postgres 17 avec pgTAP, port 54329 ;
  - `minio` : ports 9000 et 9001, avec les deux buckets créés au démarrage ;
  - `mailpit` : SMTP 1025, interface web 8025 ; API HTTP 8025 pour les tests.
- Produces : scripts racine `serveur:dev`, `serveur:test`, `serveur:migrer`, `serveur:build`.

- [ ] **Step 1 :** test `sante.test.ts` : `GET /serveur/sante` → 200 `{ base: 'ok' }` quand `select 1` répond ; 503 `{ base: 'indisponible' }` avec un `sql` qui lève.
- [ ] **Step 2 :** `pnpm serveur:test` → FAIL (`creerApp` absent).
- [ ] **Step 3 :** écrire `config.ts`, `app.ts` (route santé, `traiter` des erreurs au format `{code,message,details?}`), `index.ts` (`@hono/node-server`, port `PORT` ou 3000), `docker-compose.yml`.
- [ ] **Step 4 :** `docker compose up -d && pnpm serveur:test` → PASS.
- [ ] **Step 5 :** commit « serveur : paquet, pile locale et route de santé ».

### Task 2: Migrations

**Files:**
- Create : `serveur/src/migrer.ts`, `serveur/src/migrer-cli.ts`, `serveur/test/migrer.test.ts`

**Interfaces :**
- Produces : `migrer(sql: Sql, dossier: string): Promise<string[]>`, qui renvoie les fichiers appliqués :
  - fichiers `NNNN_nom.sql` pris dans l'ordre ;
  - chacun appliqué dans sa propre transaction ;
  - noté dans `public.migrations (nom text primary key, empreinte text not null, appliquee_le timestamptz not null default now())`.
- Produces : `pnpm serveur:migrer`, qui applique `serveur/migrations/` avec `DATABASE_URL_PROPRIETAIRE`. C'est la commande de pré-déploiement de Coolify.

- [ ] **Step 1 :** tests :
  - « applique dans l'ordre et une seule fois » : deux appels, le second rend `[]` ;
  - « une migration déjà appliquée et modifiée lève `MIGRATION_MODIFIEE` » ;
  - « une migration en échec n'est pas notée et n'a rien laissé ».
- [ ] **Step 2 :** FAIL.
- [ ] **Step 3 :** implémenter. L'empreinte est le SHA-256 du fichier.
- [ ] **Step 4 :** PASS.
- [ ] **Step 5 :** commit « serveur : migrations ».

### Task 3: Socle SQL, rôles et tests pgTAP

**Files:**
- Create : `serveur/migrations/0001_socle.sql`, `serveur/tests/sql/00-aide.sql`, `serveur/tests/sql/01-isolation.test.sql` … `07-avoir-devise.test.sql` (portés de `supabase/tests/`, sauf `04-stockage`), `serveur/tests/sql/08-roles.test.sql`, `scripts/serveur-test-sql.mjs`

**Interfaces :**
- Produces : le schéma des 8 migrations de `supabase/migrations/`, moins `storage.*`, `pg_cron`, `pg_net` et `vault`. Concrètement :
  - les rôles des Global Constraints ;
  - `anon` et `authenticated` remplacés par `facturx_utilisateur` dans les droits par colonne et dans les déclencheurs ;
  - `service_role` remplacé par `facturx_systeme` ;
  - `mes_entreprises()` lit `current_setting('facturx.utilisateur', true)::uuid` ;
  - `paiements.cree_par` est fixé par le déclencheur depuis ce même réglage.
- Produces : les tables de Better Auth dans `public`, sans aucun droit pour `facturx_utilisateur`. Les colonnes viennent de `npx @better-auth/cli generate` avec la configuration de la tâche 5 :
  - `utilisateurs` : `id uuid`, `email` unique en minuscules, `email_verifie boolean`, `nom`, `image`, `cgu_version text not null`, `cree_le`, `modifie_le` ;
  - `comptes_auth`, avec `mot_de_passe` ;
  - `sessions` ;
  - `verifications`.
- Produces : `membres.user_id`, `factures.emise_par` et `paiements.cree_par` référencent `utilisateurs(id)`. La clé de `membres` garde `on delete cascade`.
- Produces : le déclencheur `creer_entreprise_a_l_inscription` passe sur `after insert on utilisateurs`. Il lit `new.cgu_version`, qui doit valoir `AAAA-MM`, sinon il lève `CGU_ABSENTES`. Le reste de son corps est inchangé.
- Produces : les aides de test `tests.creer_utilisateur(email text) returns uuid` (adresse confirmée, CGU `2026-11`) et `tests.agir_comme(uid uuid)`, qui pose `facturx.utilisateur` puis `set local role facturx_utilisateur`.
- Produces : `pnpm serveur:test:sql` lance `pg_prove` dans le conteneur `postgres` sur une base recréée et migrée.

- [ ] **Step 1 :** porter les tests pgTAP 01, 02, 03, 05, 06 et 07. Seuls changent les noms de rôle et l'aide `tests.*`. Les assertions ne bougent pas.
- [ ] **Step 2 :** écrire `08-roles.test.sql` :
  - `facturx_utilisateur` ne lit ni `utilisateurs`, ni `comptes_auth`, ni `sessions`, ni `verifications` ;
  - `facturx_systeme` ne peut pas `create table` ni `alter table` ;
  - `facturx_serveur` peut `set role` vers les deux rôles, mais pas vers `facturx_proprietaire` ;
  - sans `facturx.utilisateur`, `mes_entreprises()` est vide.
- [ ] **Step 3 :** `pnpm serveur:test:sql` → FAIL (pas de socle).
- [ ] **Step 4 :** écrire `0001_socle.sql` à partir des 8 migrations, dans leur ordre.
- [ ] **Step 5 :** `pnpm serveur:test:sql` → tous les fichiers PASS.
- [ ] **Step 6 :** commit « serveur : socle SQL sans Supabase, rôles, tests pgTAP portés ».

## Phase B — Le serveur

### Task 4: Accès à la base et aux fichiers

**Files:**
- Create : `serveur/src/db.ts`, `serveur/src/stockage.ts`, `serveur/test/db.test.ts`, `serveur/test/stockage.test.ts`, `serveur/test/aide.ts`

**Interfaces :**
- Produces : `connecter(url: string): Sql`, avec les options de `supabase/functions/_shared/db.ts` (`prepare: false` en moins, `max: 10`).
- Produces : `systeme<T>(sql: Sql, fn: (q: Sql) => Promise<T>): Promise<T>`, une transaction ouverte par `set local role facturx_systeme`.
- Produces : `enTantQue<T>(sql: Sql, userId: string, fn: (q: Sql) => Promise<T>): Promise<T>`, une transaction ouverte par `set_config('facturx.utilisateur', userId, true)` puis `set local role facturx_utilisateur`.
- Produces : `interface Stockage`. `bucket` vaut `'factures' | 'fichiers'`, traduit en nom réel par la config :
  - `deposer(bucket, chemin, octets: Uint8Array, type: string, { remplacer: boolean }): Promise<void>` ; un dépôt sans remplacement sur un chemin existant lève `EXISTE` ;
  - `lire(bucket, chemin): Promise<Uint8Array | undefined>` ;
  - `supprimer(bucket, chemins: string[]): Promise<void>` ;
  - `lister(bucket, prefixe: string): AsyncIterable<{ chemin: string; taille: number; modifieLe: Date }>` ;
  - `urlSignee(bucket, chemin, secondes = 60): Promise<string>`.
- Produces : `s3Stockage(config: Config): Stockage`.
- Produces (pour les tests) : `aide.ts` :
  - `baseDeTest(): Promise<Sql>` : une base neuve, migrée ;
  - `creerUtilisateur(sql, email, { confirme = true }): Promise<string>` ;
  - `stockageDeTest(): Stockage`, sur MinIO, avec un préfixe unique par test.

- [ ] **Step 1 :** tests :
  - « `enTantQue` ne voit que son entreprise » : deux utilisateurs, `select from clients` ;
  - « `enTantQue` ne peut pas écrire `factures` » ;
  - « `systeme` lit tout » ;
  - « dépôt sans remplacement lève `EXISTE` » ;
  - « URL signée lisible puis expirée » : à 1 seconde, lue avant, 403 après 2 secondes ;
  - « lister rend tout au-delà de 1 000 objets ».
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « serveur : transactions par rôle et stockage S3 ».

### Task 5: Authentification

**Files:**
- Create : `serveur/src/auth/index.ts`, `serveur/src/auth/mots-de-passe.ts`, `serveur/src/auth/courriels.ts`, `serveur/src/auth/gabarits.ts`, `serveur/src/origine.ts`, `serveur/test/auth.test.ts`, `serveur/test/mots-de-passe.test.ts`, `serveur/test/origine.test.ts`
- Modify : `serveur/src/app.ts`

**Interfaces :**
- Produces : `creerAuth(config: Config, sql: Sql, envoyer: Envoyeur): Auth`, où `Auth` est l'instance Better Auth montée sur `/serveur/auth/*`. Sa configuration :
  - noms de tables et de colonnes de la tâche 3 (`user.modelName: 'utilisateurs'`, `fields`) ;
  - `advanced.database.generateId: 'uuid'` ;
  - champ supplémentaire `cgu_version`, requis à l'inscription ;
  - `emailAndPassword` avec `requireEmailVerification: true`, `minPasswordLength: 8` et `password: { hash, verify }` de `mots-de-passe.ts` ;
  - `emailVerification.sendOnSignUp: true` ;
  - `user.changeEmail.enabled: true`, avec confirmation depuis l'ancienne adresse puis la nouvelle ;
  - cookies selon les Global Constraints ; limites de débit intégrées, stockées en base.
- Produces : `hacher(motDePasse: string): Promise<string>` (scrypt de Better Auth) et `verifier({ hash, password }): Promise<boolean>`. `verifier` traite une empreinte `$2a$`, `$2b$` ou `$2y$` par `bcryptjs`, scrypt sinon. Après une vérification bcrypt réussie, un crochet `after` de connexion remplace l'empreinte par une empreinte scrypt.
- Produces : la limite de 8 caractères ne s'applique qu'à l'inscription, à la réinitialisation et au changement. La connexion ne contrôle pas la longueur.
- Produces : `type Envoyeur = (m: { a: string; objet: string; html: string; texte: string }) => Promise<void>`. `brevoEnvoyeur(config)` envoie par l'API Brevo depuis `COMPTE_EXPEDITEUR`. `mailpitEnvoyeur` sert en local et dans les tests.
- Produces : gabarits FR et EN pour la confirmation, la réinitialisation et les deux temps du changement d'adresse. La langue vient du paramètre `langue` de la demande, `fr` par défaut.
- Produces : un crochet qui pose `facturx_connecte=1` (`Path=/`, `SameSite=Strict`, `Secure`) avec la session et l'efface à la déconnexion.
- Produces : le middleware `exigerOrigine(config)`, monté sur `/serveur/*` : toute méthode autre que `GET` ou `HEAD` sans `Origin` égal à `FACTURX_ORIGINE` reçoit 403 `ORIGINE`.
- Produces : `session(c): Promise<{ userId: string; email: string; confirme: boolean } | undefined>`.

- [ ] **Step 1 :** tests d'`auth.test.ts`, contre Mailpit :
  - « inscription sans CGU refusée » ;
  - « inscription, lien reçu, confirmation, connexion » ;
  - « mot de passe de 7 caractères refusé à l'inscription » ;
  - « **compte migré, mot de passe de 6 caractères** » : un utilisateur inséré avec une empreinte bcrypt de `abcdef` se connecte, puis son empreinte commence par autre chose que `$2` ;
  - « **adresse en majuscules** » ;
  - « réinitialisation » ;
  - « changement d'adresse : rien ne change avant les deux confirmations » ;
  - « déconnexion efface les deux cookies » ;
  - « session expirée : 401 `SESSION` ».
- [ ] **Step 2 :** tests d'`origine.test.ts` : un `POST` sans `Origin` ou d'une autre origine donne 403 `ORIGINE` ; un `GET` passe.
- [ ] **Step 3 :** FAIL. **Step 4 :** implémenter. **Step 5 :** PASS.
- [ ] **Step 6 :** commit « serveur : comptes avec Better Auth, mots de passe migrés, courriels Brevo ».

### Task 6: Le code partagé des fonctions, porté

**Files:**
- Create : `serveur/src/commun/` : `contexte.ts`, `corps.ts`, `dates.ts`, `erreurs.ts`, `factures.ts`, `fichiers.ts`, `pdf.ts`, `suppression.ts`, portés de `supabase/functions/_shared/`, avec leurs tests portés sous `serveur/test/commun/`
- Create : `serveur/polices/` (rempli à la construction depuis les mêmes paquets que `scripts/compte-polices.mjs`, non versionné)

**Interfaces :**
- Produces : les signatures exportées de `_shared/` restent les mêmes, avec ces différences :
  - `contexte(req: Request, deps): Promise<Contexte>` lit la session de la tâche 5 au lieu d'un jeton `Bearer`, puis le membre par `systeme()`. Les erreurs sont inchangées : 401 `SESSION`, 403 `DROITS`.
  - `projetHeberge()` disparaît. `aujourdhuiImpose` exige `FACTURX_TESTS === '1'` **et** `NODE_ENV !== 'production'`.
  - `pdf.ts` lit les polices du Studio dans `serveur/polices/`. `fichiers.ts` lit par `Stockage`.
  - Le CORS de `erreurs.ts` disparaît : le Studio est sur la même origine.
- Produces : le SDK et `site-src/shared/numerotation.ts` sont importés depuis le workspace (`facturx-sdk`, `workspace:*`), sans `_vendor/`.

- [ ] **Step 1 :** porter les tests unitaires de `_shared` (Deno `assert` → Vitest `expect`). Ajouter : « contexte sans cookie : 401 `SESSION` » ; « en-tête de date ignoré en production ».
- [ ] **Step 2 :** FAIL. **Step 3 :** porter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « serveur : code partagé des fonctions porté en Node ».

### Task 7: Émettre, importer, relancer, suppression du compte

**Files:**
- Create : `serveur/src/routes/emettre.ts`, `importer.ts`, `relancer.ts` (avec `brevo.ts` et `message.ts`), `suppression.ts`, `regles.ts` ; tests portés de `supabase/functions/tests/` sous `serveur/test/routes/`
- Modify : `serveur/src/app.ts`

**Interfaces :**
- Produces : `POST /serveur/emettre`, `POST /serveur/importer`, `POST /serveur/relancer`, `POST /serveur/compte/suppression` (`{ action: 'demander' | 'annuler' }`). Corps, réponses et codes d'erreur sont ceux des Edge Functions.
- Produces : chaque fonction exporte `gestionnaire(deps): (req: Request) => Promise<Response>`. `app.ts` la monte avec `c.req.raw`.
- Produces : transactions par `systeme()`. Les `set local facturx.emission` et `facturx.purge` restent où ils sont. Les écritures de fichiers passent par `Stockage`. Le mode `BREVO_API_KEY=simule` dépose ses traces dans `facturx-factures/simule/…` ; il est refusé quand `NODE_ENV=production`.

- [ ] **Step 1 :** porter les tests Deno de ces quatre fonctions en Vitest, contre `creerApp`, avec une session ouverte par l'aide de test. Les assertions ne changent pas.
- [ ] **Step 2 :** ajouter « **deux émissions simultanées** » : `Promise.all` de deux émissions de la même entreprise donne deux numéros consécutifs, et `factures` compte 2 lignes.
- [ ] **Step 3 :** ajouter « émettre pour une autre entreprise est impossible » : un `brouillonId` d'une autre entreprise donne 409 `BROUILLON_MODIFIE`, comme aujourd'hui.
- [ ] **Step 4 :** FAIL. **Step 5 :** porter. **Step 6 :** PASS.
- [ ] **Step 7 :** commit « serveur : émission, import, relances et suppression du compte ».

### Task 8: La purge de nuit

**Files:**
- Create : `serveur/src/purger.ts`, `serveur/src/purger-cli.ts`, `serveur/test/purger.test.ts` (porté de `purger/` et de ses tests)

**Interfaces :**
- Produces : `purger(deps, maintenant = new Date()): Promise<{ comptes: number; orphelins: number }>`. Il supprime, sans route HTTP :
  - les comptes échus : dans `systeme()` avec `facturx.purge`, l'entreprise (en cascade), puis les fichiers des deux buckets sous `{entreprise_id}/`, puis l'utilisateur, ses `sessions`, `comptes_auth` et `verifications` ;
  - les PDF de `facturx-factures` sans facture et de plus d'un jour.
- Produces : `node dist/purger-cli.js`, qui sort avec le code 0 ou 1 et écrit une ligne JSON de résumé.

- [ ] **Step 1 :** porter les tests de `purger`. Ajouter : « compte échu : plus d'utilisateur, de session ni de fichier » ; « PDF orphelin de 23 h gardé, de 25 h supprimé ».
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « serveur : purge de nuit en commande ».

### Task 9: Routes de données — entreprise, brouillons, catalogue, factures, suivi

**Files:**
- Create : `serveur/src/routes/donnees/entreprise.ts`, `brouillons.ts`, `catalogue.ts`, `factures.ts`, `suivi.ts`, `export.ts` ; `serveur/test/routes/donnees/*.test.ts`
- Modify : `serveur/src/app.ts`

**Interfaces :**
- Produces : toutes ces routes passent par `enTantQue(session.userId)`. Une ligne invisible sous RLS donne 404 `INTROUVABLE`. Pagination : `?depuis=<curseur>`, 1 000 lignes au plus, réponse `{ lignes, suivant?: string }`.

| Route | Corps / réponse | Remplace |
|---|---|---|
| `GET /serveur/compte` | `{ userId, email, confirme, entrepriseId, suppressionDemandeeLe }` | `membres` + `entreprises(suppression_demandee_le)` |
| `GET`, `PATCH /serveur/donnees/entreprise` | `{ profil, apparence_defaut }` | `entreprises` |
| `GET`, `PATCH /serveur/donnees/numerotation` | `{ gabarit, prochain, annuelle, annee }` ; la base refuse un recul | `numerotation` |
| `GET /serveur/donnees/brouillons` | résumés `{ id, version, modifie_le, numero, client }` | sélection de `persistence.ts:1346` |
| `GET`, `POST`, `DELETE /serveur/donnees/brouillons/:id` | `{ form, appearance, version }` | `brouillons` |
| `PUT /serveur/donnees/brouillons/:id` | `{ form, appearance, version }` ; version périmée : 409 `BROUILLON_MODIFIE` | mise à jour optimiste |
| `GET /serveur/donnees/clients`, `PUT`/`DELETE …/clients/:id` | `{ party, nom, email }` | `clients` |
| `GET /serveur/donnees/produits`, `PUT`/`DELETE …/produits/:id` | `{ fiche, nom }` | `produits` |
| `GET /serveur/donnees/factures`, `GET …/factures/:id` | colonnes de `factures` | `factures` |
| `GET /serveur/donnees/factures/:id/pdf` | `{ url, expire_le }`, URL de 60 s | `createSignedUrl` |
| `GET /serveur/donnees/suivi` | lignes de `suivi_factures` (mêmes filtres que `suivi.ts`) | vue |
| `GET /serveur/donnees/tableau?debut&fin` | lignes de `tableau_de_bord` | RPC |
| `GET`, `POST /serveur/donnees/factures/:id/paiements` | `{ date, montant, moyen, note }` | `paiements` |
| `POST /serveur/donnees/paiements/:id/annulation` | — | `update annule_le` |
| `GET /serveur/donnees/factures/:id/relances` | lignes de `relances` | `relances` |
| `GET /serveur/donnees/export/:table` | toutes les lignes de la table, paginées | `export.ts` |

- [ ] **Step 1 :** pour chaque famille, un test d'aller-retour et un test d'isolation : deux entreprises, et chaque route appelée avec un identifiant de l'autre. Y figure « **facture d'une autre entreprise : 404** », avec un corps identique à celui d'un UUID inexistant.
- [ ] **Step 2 :** tests des règles qui viennent de la base : recul de numérotation refusé, paiement au-delà du reste dû refusé, `PATCH entreprise` sur une colonne non admise ignoré ou refusé (400 `CORPS`).
- [ ] **Step 3 :** FAIL. **Step 4 :** implémenter. **Step 5 :** PASS.
- [ ] **Step 6 :** commit « serveur : routes de données sous RLS ».

### Task 10: Routes des fichiers

**Files:**
- Create : `serveur/src/routes/donnees/fichiers.ts`, `serveur/test/routes/donnees/fichiers.test.ts`

**Interfaces :**
- Produces : `GET /serveur/donnees/fichiers` (liste `{ chemin, taille, modifie_le }`), `GET`, `PUT` et `DELETE /serveur/donnees/fichiers/*`. Le chemin est relatif au dossier de l'entreprise.
- Produces : règles reprises de `000400_stockage.sql` et `000700` :
  - PNG ou JPEG jusqu'à 1 Mo, TTF jusqu'à 2 Mo, type reconnu aux octets ;
  - `PUT` et `DELETE` refusés (403 `SUPPRESSION`) pendant la suppression du compte ;
  - le chemin normalisé doit rester sous `{entreprise_id}/`.

- [ ] **Step 1 :** tests :
  - aller-retour PNG ;
  - PNG renommé `.ttf` refusé ;
  - 1 Mo + 1 octet refusé ;
  - « **chemin hors de l'entreprise** » : `../<autre>/logo.png`, `%2e%2e/…` et un chemin absolu donnent 400 `CHEMIN` ;
  - dépôt pendant la suppression : 403.
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « serveur : fichiers de l'entreprise ».

## Phase C — Le Studio

### Task 11: Client du serveur, session, construction du site

**Files:**
- Create : `site-src/studio/compte/serveur.ts`, `site-src/studio/compte/serveur.test.ts`
- Modify : `site-src/studio/compte/session.ts` (+ test), `scripts/build-site.mjs`, `scripts/publier-site.mjs`, `site-src/studio/compte/test-aide.ts`
- Delete : `site-src/studio/compte/client.ts`, `client.test.ts`, `scripts/cle-supabase.mjs` (+ test)

**Interfaces :**
- Produces : `interface Serveur`, avec une méthode par route des tâches 5, 7, 9 et 10, typée. Exemples de nommage, à suivre pour toutes :
  - `lireCompte(): Promise<CompteServeur>` ;
  - `enregistrerBrouillon(id: string, b: { form; appearance; version }): Promise<{ version: number }>` ;
  - `emettre(corps): Promise<{ id: string; numero: string }>` ;
  - `urlPdf(factureId: string): Promise<{ url: string; expire_le: string }>`.
- Produces : `serveurHttp(base = '/serveur'): Serveur`, qui utilise `fetch` avec `credentials: 'same-origin'`. Une réponse d'erreur lève `ErreurServeur { status, code, message, details }`. `compte/erreurs.ts` reçoit cette classe là où il recevait `FunctionsHttpError` et les erreurs de supabase-js : mêmes réactions, mêmes codes.
- Produces : `sessionProbable()` lit le cookie `facturx_connecte=1`. `oublierSession()` efface l'ancienne clé `sb-*-auth-token`, s'il en reste une, et le cookie témoin.
- Produces : `build-site.mjs` active le compte quand `FACTURX_COMPTE=1`. `__FACTURX_SUPABASE_URL__` et `__FACTURX_SUPABASE_KEY__` disparaissent.
- Produces : `test-aide.ts` démarre `creerApp` sur un port libre, devant la base et MinIO de test. Le site de test y fait passer `/serveur/*`.

- [ ] **Step 1 :** tests de `serveur.test.ts` (avec `fetch` simulé) :
  - 401 lève `ErreurServeur` code `SESSION` ;
  - 422 conserve `details.anomalies` ;
  - une coupure réseau lève `RESEAU`, comme aujourd'hui.
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS, et `pnpm site:build` sans variable Supabase réussit.
- [ ] **Step 5 :** commit « Studio : client du serveur à la place de supabase-js ».

### Task 12: Connexion et compte dans le Studio

**Files:**
- Modify : `site-src/studio/compte/index.ts`, `connexion.tsx`, `motdepasse.tsx`, `session.ts`, leurs tests

**Interfaces :**
- Consumes : `Serveur` (tâche 11) et les routes `/serveur/auth/*` de la tâche 5.
- Produces : `inscrire`, `connecter`, `renvoyerConfirmation`, `reinitialiser`, `changerAdresse`, `changerMotDePasse` et `deconnecter` gardent leurs signatures. `demarrer()` lit `GET /serveur/compte`.
- Produces : `retourDeLien()` reconnaît les retours de Better Auth : confirmation, réinitialisation avec jeton, changement d'adresse. Leurs paramètres sont choisis dans la tâche 5 et réécrits ici.
- Produces : le minimum de 8 caractères dans les formulaires d'inscription et de changement, avec un message FR et EN.

- [ ] **Step 1 :** adapter les tests existants (`index`, `connexion`, `session`, `deconnexion`) au nouveau client. Ajouter « mot de passe de 7 caractères : message, rien n'est envoyé ».
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « Studio : connexion par le serveur ».

### Task 13: Persistance, suivi, émission, import, relances, export, suppression

**Files:**
- Modify : `site-src/studio/compte/persistence.ts`, `suivi.ts`, `export.ts`, `emission.ts`, `import.ts`, `relances.ts`, `suppression.ts` et leurs tests ; `site-src/studio/app.tsx` et `main.tsx` là où ils construisent la persistance
- Modify : `package.json` (retirer `@supabase/supabase-js`)

**Interfaces :**
- Consumes : `Serveur`.
- Produces : `supabasePersistence(sb, entrepriseId, options)` devient `persistenceCompte(serveur: Serveur, entrepriseId: string, options)`. Son comportement est inchangé : `contratPersistence` de `persistence.contract.ts` et les tests du miroir, de la reprise et des brouillons passent sans changer leurs assertions.
- Produces : chaque appel `sb.from(...)`, `sb.storage…`, `sb.rpc…` et `sb.functions.invoke…` est remplacé par la méthode correspondante de `Serveur`. Aucun module de `compte/` n'importe plus `@supabase/supabase-js`.

- [ ] **Step 1 :** faire passer les tests existants sur le nouveau client, module par module, en commençant par `persistence` (contrat), puis `suivi`, `emission`, `import`, `relances`, `export`, `suppression`. Un commit par module si le diff le justifie.
- [ ] **Step 2 :** `grep -r "supabase" site-src` ne rend que des commentaires historiques ou rien.
- [ ] **Step 3 :** `pnpm check` → PASS.
- [ ] **Step 4 :** commit « Studio : données du compte par le serveur ; supabase-js retiré ».

## Phase D — Exploitation et bascule

### Task 14: Image, CI, déploiement Coolify

**Files:**
- Create : `serveur/Dockerfile`, `.github/workflows/serveur.yml`
- Modify : `.github/workflows/ci.yml`, `scripts/compte-test.mjs` (lance les trois suites sur la pile Compose), `package.json`

**Interfaces :**
- Produces : une image Node 22 alpine, utilisateur non root, contenant `dist/`, `migrations/` et `polices/`. Commande `node dist/index.js` ; pré-déploiement `node dist/migrer-cli.js`.
- Produces : CI à chaque push, avec services Postgres+pgTAP, MinIO et Mailpit. Elle lance `serveur:test:sql`, `serveur:test` et les tests du Studio contre le serveur.
- Produces : dans `docs/compte.md`, une section « Coolify », pas à pas :
  - application `serveur` (Dockerfile), réseau privé de la base ;
  - routage `facturx.ibird.dev/serveur/*` vers elle ;
  - variables d'environnement ;
  - tâche planifiée `node dist/purger-cli.js` à 03:17 Europe/Paris ;
  - les rôles Postgres créés une fois, à la main, par le superutilisateur.

- [ ] **Step 1 :** `docker build -f serveur/Dockerfile .` réussit. Le conteneur, lancé contre la pile Compose, répond `GET /serveur/sante` → 200.
- [ ] **Step 2 :** la CI passe sur la branche.
- [ ] **Step 3 :** commit « serveur : image, CI et guide Coolify ».

### Task 15: Sauvegarde et restauration

**Files:**
- Modify : `scripts/sauvegarde.sh`, `scripts/restaurer.sh`
- Create : `serveur/sauvegarde.Dockerfile` (pg_dump 17, age, client S3), `scripts/sauvegarde.test.sh`

**Interfaces :**
- Produces : `sauvegarde.sh` fait, dans l'ordre :
  - `pg_dump --format=custom` de la base entière ;
  - la copie des deux buckets ;
  - une archive chiffrée par `age` (`AGE_RECIPIENT`), déposée dans le bucket de sauvegarde ;
  - la suppression des archives de plus de 12 semaines.
  
  Les variables Supabase disparaissent. Le script tourne en tâche planifiée de Coolify à 02:23.
- Produces : `restaurer.sh <archive>` restaure dans une base et des buckets vides, puis vérifie qu'il y a autant d'`utilisateurs` et d'`entreprises` qu'au moment de la sauvegarde. Ces nombres sont écrits dans l'archive.

- [ ] **Step 1 :** `sauvegarde.test.sh`, sur la pile Compose :
  - remplir par les aides de test ;
  - sauvegarder, puis vider la base et les buckets ;
  - restaurer, puis comparer les comptes de lignes et les empreintes des fichiers.
- [ ] **Step 2 :** FAIL. **Step 3 :** adapter les scripts. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « sauvegarde : base Coolify et buckets Scaleway ».

### Task 16: Outil de migration et contrôles

**Files:**
- Create : `serveur/src/migration/transferer.ts`, `serveur/src/migration/controler.ts`, `serveur/src/migration/cli.ts`, `serveur/test/migration.test.ts`

**Interfaces :**
- Produces : `transferer({ source: Sql; cible: Sql; s3Source: Stockage; s3Cible: Stockage }): Promise<Rapport>`. La source est une base Supabase, lue en superutilisateur.
  - Utilisateurs : `auth.users` donne `utilisateurs` (`id`, `lower(email)`, `email_verifie = email_confirmed_at is not null`, `cgu_version` tirée de `raw_user_meta_data->>'cgu'`, `cree_le = created_at`).
  - Mots de passe : une ligne `comptes_auth` par utilisateur (`providerId = 'credential'`, `mot_de_passe = encrypted_password`).
  - Le déclencheur d'inscription est désactivé pendant l'import : on importe les entreprises existantes, on n'en crée pas.
  - Tables `public` dans l'ordre des clés étrangères, par `copy`, en gardant les identifiants. Les déclencheurs qui figent les données restent actifs, sauf ceux qu'une insertion déclencherait à tort : chacun est nommé dans le code avec sa raison.
  - Les séquences, s'il y en a, sont recalées.
  - Les objets des buckets `factures` et `fichiers` sont copiés vers `facturx-factures` et `facturx-fichiers`.
- Produces : `controler(...): Promise<{ ecarts: Ecart[] }>`, avec les contrôles du § 13 de la spec : lignes par table, utilisateurs avec empreinte et confirmation, factures, TTC, dernier numéro et numérotation par entreprise, SHA-256 de chaque PDF. `cli.ts controler` sort avec le code 1 au premier écart.
- Produces : `cli.ts transferer --source <url> --cible <url>` et `cli.ts controler …`, les deux appelés par le guide de bascule.

- [ ] **Step 1 :** tests. La source est la pile Supabase locale (`pnpm compte:start`), remplie par l'ancien `test-aide`, et la cible la pile Compose.
  - « transfert puis contrôle : aucun écart » ;
  - « un TTC modifié dans la cible : écart signalé » ;
  - « un PDF manquant : écart signalé » ;
  - « un utilisateur migré se connecte au nouveau serveur avec son mot de passe et lit sa facture » ;
  - « **non confirmé à la migration : renvoi, confirmation, émission** ».
- [ ] **Step 2 :** FAIL. **Step 3 :** implémenter. **Step 4 :** PASS.
- [ ] **Step 5 :** commit « migration : transfert depuis Supabase et contrôles ».

### Task 17: Documents et guide de bascule

**Files:**
- Modify : `docs/compte.md` (réécrit pour Coolify, Postgres, Scaleway, Better Auth ; avec un guide « Bascule » qui suit le § 12 de la spec pas à pas, avec les commandes de la tâche 16), `docs/decisions.md` (D76 : sortie de Supabase, qui remplace D75 ; les passages qui citent D75 renvoient à D76), `site/confidentialite/`, `site/en/…/confidentialite`, `site/sous-traitance/` (sous-traitants : l'hébergeur du serveur Coolify, dans l'UE, et Scaleway ; Supabase retiré), `site/cgu/` si elle cite Supabase, `README.md` si besoin
- Create : le texte de l'e-mail d'annonce, FR et EN, dans `docs/compte.md`

- [ ] **Step 1 :** `grep -rni supabase docs/compte.md site/confidentialite site/sous-traitance site/cgu` ne rend plus que l'historique daté.
- [ ] **Step 2 :** l'éditeur fournit le nom de l'hébergeur et le pays, à écrire dans la politique. Cette étape attend sa réponse.
- [ ] **Step 3 :** commit « docs : exploitation sans Supabase, D76, politique de confidentialité ».

### Task 18: Bascule, puis retrait de Supabase

Une tâche d'exploitation menée avec l'éditeur. Elle suit le guide de la tâche 17 et ne commence qu'avec son accord.

- [ ] **Step 1 :** répétition générale sur la base Coolify : transfert, `controler` sans écart, une restauration de la sauvegarde réussie. Puis la base est vidée.
- [ ] **Step 2 :** e-mail d'annonce envoyé par l'éditeur, quelques jours avant.
- [ ] **Step 3 :** jour J, dans l'ordre :
  - site en maintenance des comptes ;
  - `transferer`, puis `controler` sans écart ;
  - compte de test : connexion, lecture, PDF, émission, puis suppression du compte de test ;
  - déploiement du site avec `FACTURX_COMPTE=1` sur le nouveau serveur ;
  - réouverture.
  
  Au moindre écart avant la réouverture : retour au site actuel.
- [ ] **Step 4 :** après la réouverture, commit qui retire `supabase/`, `.github/workflows/compte-deploy.yml` et `sauvegarde.yml` (remplacé par la tâche planifiée), `scripts/compte-polices.mjs`, `compte-preparer.mjs` et leurs tests, et les scripts `compte:start` et `compte:preparer`. L'outil de la tâche 16 et ses tests sont retirés aussi : ils dépendent de la pile Supabase locale. Le `LICENSE` racine est mis à jour.
- [ ] **Step 5 :** 30 jours plus tard, sans incident et après une restauration réussie : dernier export archivé, puis suppression du projet Supabase par l'éditeur.
