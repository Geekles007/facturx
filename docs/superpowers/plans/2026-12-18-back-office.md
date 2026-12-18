# Back-office de l'éditeur Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** une page `GET /serveur/operateur`, en lecture seule et faite pour un téléphone, qui montre à l'éditeur seul les chiffres d'activité de facturx et le fil des dernières activités.

**Architecture:** un module `serveur/src/operateur/` : `activite.ts` lit la base en rôle système et rend un objet `Activite` ; `page.ts` rend cet objet en HTML complet sans script (`hono/html`, échappement automatique) ; `route.ts` vérifie la session et la liste `FACTURX_OPERATEURS`, sinon répond exactement comme une adresse inconnue (404 `INTROUVABLE`).

**Tech Stack:** Hono 4 (`hono/html`), postgres.js, Vitest, Postgres local de test.

**Spec:** `docs/superpowers/specs/2026-12-18-back-office-design.md`

## Global Constraints

- Lecture seule : aucune écriture en base, aucun bouton qui modifie quoi que ce soit.
- Tout autre visiteur reçoit 404, comme pour une adresse inconnue : même statut, même corps que `app.notFound` (`{ code: 'INTROUVABLE', message: 'Cette adresse n’existe pas.' }`).
- Jamais d'adresse électronique, jamais le contenu d'une facture (client, montants, lignes), jamais une clé ni un identifiant de Dodo dans la page.
- Variable `FACTURX_OPERATEURS` : identifiants de comptes (`utilisateurs.id`) séparés par des virgules ; absente ou vide → la page n'existe pour personne.
- En-têtes de la page : `Cache-Control: no-store`, `X-Robots-Tag: noindex`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.
- Jours, semaine et mois à l'heure de Paris (`Europe/Paris`) ; « 7 jours » = depuis minuit (Paris) six jours avant aujourd'hui.
- Fil : 50 activités au plus, des 30 derniers jours, de la plus récente à la plus ancienne.
- Une entreprise se nomme par `entreprises.profil->>'name'` ; vide ou absent → « Entreprise sans nom ».
- Liens en bas de page : `/stats/`, `/stats/compteurs.html`, `https://www.npmjs.com/package/facturx-sdk`.
- Page en français seulement.
- Dépôt public : ni identifiant de compte réel, ni nom d'hôte, ni clé dans le code, les tests ou la doc.
- Migrations 0001 à 0005 intactes ; ce plan n'ajoute aucune migration.
- Messages de commit en français, sans aucune mention de Claude ni d'Anthropic.

## Review Focus

- Un nom d'entreprise contenant du HTML (`<script>alert(1)</script>`, `"><img>`) s'affiche comme du texte, échappé (Task 2).
- Un compte connecté mais absent de la liste reçoit un 404 identique, octet pour octet dans le corps, à celui d'une adresse inconnue (Task 2).
- `FACTURX_OPERATEURS` avec espaces, virgules en trop ou entrées vides (` a , ,b,`) donne `['a','b']` (Task 1).
- Une facture émise à 23 h 30 UTC un 31 décembre compte dans « aujourd'hui » du 1er janvier à Paris, et dans le mois de janvier (Task 1).
- Une entreprise dont le profil porte une adresse de contact, et un compte dont l'adresse est connue : aucun `@` de ces données n'apparaît dans la page (Task 2).

---

### Task 1: Configuration et lecture de l'activité

**Files:**
- Modify: `serveur/src/config.ts` (champ `operateurs`)
- Modify: `serveur/coolify.compose.yml` (`FACTURX_OPERATEURS: ${FACTURX_OPERATEURS:-}`), `serveur/.env.example`
- Create: `serveur/src/operateur/activite.ts`
- Test: `serveur/test/config.test.ts`, `serveur/test/operateur/activite.test.ts`

**Interfaces:**
- Produces:
  - `Config.operateurs: readonly string[]` (lu par `lireConfig`, jamais obligatoire).
  - `lireActivite(sql: Sql, maintenant: Date): Promise<Activite>` avec :

```ts
export interface Chiffres {
  comptes: number;      // utilisateurs créés
  factures: number;     // factures émises, toutes origines
  facturesApi: number;  // dont origine = 'api'
  validations: number | null; // compteurs mensuels seulement : null pour jour et semaine
  cles: number;         // clés d'API créées
}
export interface Activite {
  genereLe: string; // instant ISO = maintenant
  periodes: { jour: Chiffres; semaine: Chiffres; mois: Chiffres };
  abonnements: { starter: number; pro: number; business: number; enRetard: number };
  alertes: Alerte[];
  fil: Evenement[];
}
export interface Alerte {
  type: 'en_retard' | 'suspendu' | 'suppression';
  entreprise: string; // nom affichable
  depuis: string;     // instant ISO
}
export interface Evenement {
  le: string; // instant ISO
  type: 'compte' | 'factures' | 'cle_creee' | 'cle_revoquee' | 'abonnement' | 'suppression';
  texte: string; // en français, sans adresse électronique
}
```

Règles :
- `abonnements.starter/pro/business` : lignes `statut in ('actif','en_retard')` par offre ; `enRetard` : lignes `en_retard` ou `suspendu`.
- Alertes : une par ligne `abonnements` en `en_retard` ou `suspendu` (`depuis = modifie_le`), une par entreprise dont `suppression_demandee_le` n'est pas nul (`depuis` = cette date) ; plus récentes d'abord.
- Fil, textes exacts :
  - `compte` : `compte créé (fr)`, `compte créé (en)` ou `compte créé` si la langue est nulle (`utilisateurs.cree_le`, `utilisateurs.langue`) ;
  - `factures` : regroupées par entreprise, origine et heure de Paris (`date_trunc('hour', emise_le at time zone 'Europe/Paris')`), `le` = la plus récente du groupe : `<n> facture(s) <par le Studio|importée(s)|par l'API> — <entreprise>` (`emise` → « par le Studio », `importee` → « importée(s) », `api` → « par l'API ») ; au singulier pour 1 : `1 facture par l'API — X` ;
  - `cle_creee` / `cle_revoquee` : `clé d'API créée (live|test) — <entreprise>` / `clé d'API révoquée — <entreprise>` ;
  - `abonnement` : `abonnement <Starter|Pro|Business> <actif|en retard|suspendu|résilié> — <entreprise>` (`le = modifie_le`) ;
  - `suppression` : `suppression demandée — <entreprise>`.
- Toutes les requêtes dans un seul `systeme(sql, q => …)` (import de `serveur/src/db.ts`), avec `maintenant` passé en paramètre (jamais `now()`), pour que les tests soient déterministes.

- [ ] **Step 1: Tests de configuration (échouent)**

Dans `serveur/test/config.test.ts` : `lireConfig` sans `FACTURX_OPERATEURS` → `operateurs` vaut `[]` ; avec `' a , ,b,'` → `['a', 'b']` ; avec `''` → `[]`.

- [ ] **Step 2: Tests de lecture (échouent)**

`serveur/test/operateur/activite.test.ts`, contre la base de test (même mise en place que les tests qui écrivent en système, par exemple `serveur/test/purger.test.ts`) ; chaque test crée ses propres entreprises et filtre ses assertions sur elles ou compare des écarts avant/après, la base étant partagée :
- `compte les factures du jour, de la semaine et du mois à l'heure de Paris` : avec `maintenant = 2027-01-01T10:00:00Z`, une facture `emise_le = 2026-12-31T23:30:00Z` compte dans `jour` et `mois` ; une à `2026-12-31T22:30:00Z` compte dans `semaine` mais ni dans `jour` ni dans `mois` ; une `origine = 'api'` incrémente `factures` et `facturesApi`.
- `validations par mois seulement` : `periodes.jour.validations` et `periodes.semaine.validations` valent `null` ; `periodes.mois.validations` est la somme de `compteurs_validations` du mois de Paris de `maintenant`.
- `abonnements et alertes` : une ligne `actif` pro, une `en_retard` starter, une `suspendu` business donnent `pro` +1, `starter` +1, `business` +0, `enRetard` +2, et deux alertes `en_retard` et `suspendu` au nom des entreprises ; une entreprise avec `suppression_demandee_le` donne une alerte `suppression`.
- `fil regroupé et trié` : trois factures API d'une entreprise « Atelier Test » dans la même heure de Paris donnent un seul événement `3 factures par l'API — Atelier Test` ; le fil est trié par `le` décroissant et compte au plus 50 éléments ; un événement de 31 jours avant `maintenant` n'y est pas.
- `nom de repli` : une entreprise dont `profil->>'name'` est vide apparaît comme `Entreprise sans nom`.

Run: `pnpm --filter facturx-serveur exec vitest run test/config.test.ts test/operateur/activite.test.ts`
Expected: FAIL (`operateurs` absent, module introuvable)

- [ ] **Step 3: Implémenter `operateurs` dans `config.ts`, la variable dans Compose et `.env.example`, puis `lireActivite` dans `serveur/src/operateur/activite.ts`**

- [ ] **Step 4: Tests verts**

Run: même commande ; puis `pnpm serveur:typecheck`.
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add serveur/src/config.ts serveur/coolify.compose.yml serveur/.env.example serveur/src/operateur/activite.ts serveur/test/config.test.ts serveur/test/operateur/activite.test.ts
git commit -m "Back-office : liste des opérateurs et lecture de l'activité"
```

### Task 2: La page et son accès

**Files:**
- Create: `serveur/src/operateur/page.ts`, `serveur/src/operateur/route.ts`
- Modify: `serveur/src/app.ts` (montage de `GET /serveur/operateur`)
- Test: `serveur/test/operateur/route.test.ts`

**Interfaces:**
- Consumes: `lireActivite(sql, maintenant)` et `Activite` (Task 1) ; `Config.operateurs` ; `session(c)` de `serveur/src/auth/index.ts` (rend `Utilisateur | undefined`, `userId`).
- Produces: `pageActivite(a: Activite): string` (HTML complet) ; `operateur(deps: Dependances): Handler`.

Règles de la page (`pageActivite`) :
- `<!doctype html>`, `lang="fr"`, `<meta name="viewport" content="width=device-width, initial-scale=1">`, `<meta name="robots" content="noindex">`, titre `facturx · activité`, une seule balise `<style>`, aucun `<script>`, aucune image ni police externe.
- En-tête : `facturx · activité` et l'heure de génération à Paris (`18 déc. 14:05`).
- Tableau à trois colonnes `Aujourd'hui`, `7 jours`, `Ce mois` ; lignes `Comptes créés`, `Factures`, `dont API`, `Validations` (`—` quand la valeur est `null`), `Clés créées`.
- Ligne `Abonnements : Starter <n> · Pro <n> · Business <n> · en retard <n>`.
- Section `Alertes` seulement s'il y en a : `Paiement en retard — <entreprise> (depuis le <date>)`, `Paiement suspendu — <entreprise> (depuis le <date>)`, `Suppression demandée — <entreprise> (le <date>)`.
- Section `Dernières activités` : heure `HH:MM` si l'événement est du jour de Paris, `hier` la veille, sinon la date courte (`12 déc.`), puis le texte ; `Rien pour l'instant.` si le fil est vide.
- Pied : liens `Visites` (`/stats/`), `Compteurs` (`/stats/compteurs.html`), `npm` (`https://www.npmjs.com/package/facturx-sdk`).
- Toute valeur passe par l'échappement de `hono/html` (jamais `raw` sur une donnée).
- Lisible au pouce : texte d'au moins 16 px, largeur max ~40 rem, chiffres alignés à droite.

Règles d'accès (`operateur`) :
- Pas de session, session d'un compte absent de `deps.config.operateurs`, ou liste vide → `c.notFound()` (donc la réponse de `app.notFound`).
- Sinon 200 `text/html; charset=utf-8` avec les en-têtes de Global Constraints.
- Montée en `app.get('/serveur/operateur', operateur(deps))`, avant `app.notFound`, sans `exigerSession` (qui répondrait 401). Le `exigerOrigine` de `/serveur/*` laisse passer GET et HEAD (`serveur/src/origine.ts`) : rien à changer.

- [ ] **Step 1: Tests (échouent)**

`serveur/test/operateur/route.test.ts`, avec le harnais `serveur/test/routes/harnais.ts` (`demarrer` accepte une configuration ; `creerCompte` rend un compte et sa session) :
- `sans session : 404 comme une adresse inconnue` : statut et corps égaux à ceux de `GET /serveur/adresse-inconnue`.
- `compte connecté hors liste : 404 identique`.
- `liste vide : 404 même pour un compte connecté`.
- `opérateur : 200, HTML, en-têtes` : `content-type` commence par `text/html`, `cache-control` = `no-store`, `x-robots-tag` = `noindex`, CSP exacte de Global Constraints ; le corps contient `facturx · activité`, `Aujourd'hui`, `Dernières activités` et ne contient pas `<script`.
- `nom d'entreprise échappé` : une entreprise nommée `<script>alert(1)</script>` qui émet une facture → le corps contient `&lt;script&gt;alert(1)&lt;/script&gt;` et pas `<script>alert(1)`.
- `aucune adresse électronique` : avec un profil d'entreprise dont `contact.email` est renseigné et l'adresse du compte de l'opérateur connue, le corps ne contient aucun `@`.
- Test pur de `pageActivite` : un `Activite` construit à la main avec `validations: null` affiche `—` ; un fil vide affiche `Rien pour l'instant.` ; sans alerte, pas de section `Alertes`.

Run: `pnpm --filter facturx-serveur exec vitest run test/operateur/route.test.ts`
Expected: FAIL (route absente : 404 attendu seulement pour l'opérateur)

- [ ] **Step 2: Implémenter `page.ts`, `route.ts` et le montage dans `app.ts`**

- [ ] **Step 3: Tests verts**

Run: même commande ; puis `pnpm serveur:test` et `pnpm serveur:typecheck`.
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add serveur/src/operateur/page.ts serveur/src/operateur/route.ts serveur/src/app.ts serveur/test/operateur/route.test.ts
git commit -m "Back-office : la page d'activité, réservée aux opérateurs"
```

### Task 3: Documentation

**Files:**
- Modify: `docs/compte.md` (nouvelle section après § 8quater : « 8quinquies. Le back-office »), `docs/decisions.md` (D85), `CHANGELOG.md` (entrée non publiée, « Ajouté (serveur) »)

- [ ] **Step 1: Écrire**

`docs/compte.md` : à quoi sert la page ; son adresse `https://facturxsdk.com/serveur/operateur` ; comment trouver son identifiant de compte (dans le terminal de la base : `psql -U postgres -d facturx -Atc "select id from utilisateurs where email = '<adresse>'"`) et le poser dans `FACTURX_OPERATEURS` du service `serveur` (plusieurs : séparés par des virgules), puis redéployer ; se connecter d'abord au Studio sur le téléphone ; ce que montre la page et ce qu'elle ne montre pas (ni adresses, ni contenu de factures, validations au mois seulement) ; vérification : un autre compte et une session absente reçoivent 404. D85 : la page, ses règles (lecture seule, 404 pour les autres, liste par identifiants) et ce qu'elle coûte (une requête agrégée par affichage). CHANGELOG : une ligne.

- [ ] **Step 2: Vérifier**

Run: `pnpm site:check`
Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add docs/compte.md docs/decisions.md CHANGELOG.md
git commit -m "Back-office : guide et D85"
```
