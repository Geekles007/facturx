# L'API en vitrine — plan d'exécution

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mettre l'API en avant sur le site : lien de menu, encart d'accueil, page d'entrée `/api/`, tarifs `/api/tarifs/` et documentation détaillée `/api/docs/`, en français et en anglais.

**Architecture:** Pages HTML statiques écrites à la main dans `site/`, dans le style de `site/style.css`, comme les pages actuelles. Les pages API sont des pages du compte (`PAGES_DU_COMPTE`, `scripts/publier-site.mjs`) : les sous-dossiers `api/tarifs/` et `api/docs/` partent avec `api/` sur un site sans compte, et tout lien qui y mène depuis une page publique porte `data-compte`. Des tests Vitest (`scripts/*.test.mjs`) lient les pages au contrat réel : routes d'`openapi.json`, codes d'erreur, quotas d'`OFFRES`.

**Tech Stack:** HTML/CSS statiques, Vitest (`vitest.site.config.mts`), `scripts/publier-site.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-16-api-vitrine-design.md` (et, pour le contrat, `docs/superpowers/specs/2026-12-14-api-et-abonnements-design.md` § 6 à 8).

## Global Constraints

- Prix (par mois) : Découverte 0 €, Starter 29 €, Pro 119 €, Business 399 €. Quotas lus d'`OFFRES` (`serveur/src/api/offres.ts`) : 10/100/1 clé, 100/1 000/2, 500/5 000/5, 2 000/20 000/10. Prix par facture : —, 0,29 €, 0,24 €, 0,20 €.
- Offres payantes : libellé « Bientôt » / « Coming soon », **aucun bouton ni lien de paiement**. Mention fiscale générique (« prix hors taxes applicables » / « excluding applicable taxes ») tant que le statut n'est pas fixé.
- Base de l'API : `https://api.facturx.ibird.dev/v1`. Exemples de clé : `fx_test_votre_cle` / `fx_live_votre_cle` (FR), `fx_test_your_key` / `fx_live_your_key` (EN), jamais une vraie clé.
- Chaque page : `<head>` complet comme `site/api/index.html` (canonical, hreflang fr/en/x-default, og), chemins relatifs (`../../style.css` depuis un sous-dossier).
- Aucun script ni ressource tierce (CSP du site) ; un menu latéral en CSS seul (`position: sticky`).
- Anciennes ancres de `api/#…` (`demarrage`, `contrat`, `erreurs`…) : la page d'entrée garde des ancres de même nom qui renvoient vers la section correspondante de `docs/`.

## Review Focus

- Un site construit **sans** compte : aucune page publiée ne mène à `api/`, `api/tarifs/` ou `api/docs/` (la publication échoue sinon) → test Task 1 et Task 4.
- Un exemple de requête de la doc qui ne passe plus le contrat (champ renommé, route retirée) → test Task 1 sur les routes et codes d'`openapi.json`.
- Les quotas affichés sur les tarifs divergent d'`OFFRES` → test Task 2.
- Petit écran (375 px) : le menu latéral de la doc passe au-dessus du contenu, les tableaux de tarifs défilent horizontalement sans déborder → vérification Task 5.
- Version anglaise incomplète (section manquante) → test de parité Task 4.

---

### Task 1: La documentation `/api/docs/` (FR)

**Files:**
- Create: `site/api/docs/index.html`
- Modify: `site/style.css` (mise en page à menu latéral : `.doc-layout`, `.doc-nav`, `.doc-body`, onglets d'exemples par `<details>`)
- Create: `scripts/api-pages.test.mjs`

**Interfaces:**
- Produces: les identifiants de section de la doc, que Task 2 (ancres de compatibilité) et Task 4 (parité) utilisent : `demarrage`, `authentification`, `mode-test`, `emettre`, `contrat`, `champs`, `lire`, `pdf`, `compte`, `valider`, `quotas`, `erreurs`, `idempotence`, `openapi`.
- Produces: `scripts/api-pages.test.mjs` exporte rien ; ses tests lisent `site/…` directement.

- [ ] **Step 1: Write the failing tests** dans `scripts/api-pages.test.mjs`

```js
const docs = lire('site/api/docs/index.html');
const openapi = JSON.parse(lire('site/api/openapi.json'));
it('la doc couvre chaque route du schéma', () => {
  for (const chemin of Object.keys(openapi.paths)) expect(docs).toContain(`/v1${chemin}`);
});
it('la doc explique chaque code d’erreur de /v1', () => {
  // codes : l'enum du champ `code` des réponses d'erreur d'openapi.json
  for (const code of codesErreur(openapi)) expect(docs).toMatch(new RegExp(`<code>${code}</code>`));
});
it('la doc a ses sections et des exemples curl, Node et Python', () => {
  for (const id of SECTIONS) expect(docs).toContain(`id="${id}"`);
  for (const langue of ['curl', 'Node', 'Python']) expect(docs).toContain(`<summary>${langue}</summary>`);
});
```

`codesErreur(openapi)` : parcourt le document et rend l'enum qui contient `CLE` ; le test échoue s'il n'en trouve aucune.

- [ ] **Step 2: Run** `npx vitest run --config vitest.site.config.mts scripts/api-pages.test.mjs` — Expected: FAIL (fichier absent).

- [ ] **Step 3: Écrire `site/api/docs/index.html`** : reprendre tout le contenu de `site/api/index.html` (aucun fait perdu), le répartir dans les sections ci-dessus, et ajouter : la référence de chaque champ du corps de `POST /v1/factures` (tableau nom, type, obligatoire, exemple, d'après `serveur/src/api/contrat.ts`), la réponse complète de chaque route, un exemple `curl` / Node (`fetch`) / Python (`urllib.request` ou `requests`) par route en `<details><summary>`, et pour chaque erreur sa cause et sa correction. Menu latéral `<nav class="doc-nav">` listant les sections.

- [ ] **Step 4: Run** le test — Expected: PASS.

- [ ] **Step 5: Commit** `git add site/api/docs/index.html site/style.css scripts/api-pages.test.mjs && git commit -m "site : documentation de l'API (/api/docs/)"`

### Task 2: Entrée `/api/` et tarifs `/api/tarifs/` (FR)

**Files:**
- Modify: `site/api/index.html` (réécrite en page d'entrée)
- Create: `site/api/tarifs/index.html`
- Modify: `scripts/api-pages.test.mjs`, `site/style.css` (grille des offres)

**Interfaces:**
- Consumes: les ids de section de Task 1 (liens `docs/#…`).
- Produces: les liens `api/`, `api/docs/`, `api/tarifs/` que Task 3 utilise.

- [ ] **Step 1: Write the failing tests**

```js
import { OFFRES } from '../serveur/src/api/offres.ts';
it('les tarifs affichent les quotas d’OFFRES et les prix de la spec', () => {
  const t = lire('site/api/tarifs/index.html');
  for (const [offre, q] of Object.entries(OFFRES)) {
    const carte = carteDe(t, offre); // <article id="offre-${offre}">…</article>
    expect(carte).toContain(fr(q.factures)); expect(carte).toContain(fr(q.validations));
  }
  expect(carteDe(t, 'starter')).toContain('29&nbsp;€');
  expect(carteDe(t, 'pro')).toContain('119&nbsp;€');
  expect(carteDe(t, 'business')).toContain('399&nbsp;€');
});
it('aucune offre payante ne se souscrit encore', () => {
  for (const o of ['starter', 'pro', 'business']) {
    expect(carteDe(t, o)).toContain('Bientôt');
    expect(carteDe(t, o)).not.toMatch(/<a [^>]*href=/);
  }
});
it('l’entrée mène à la doc et aux tarifs, et garde les anciennes ancres', () => {
  const e = lire('site/api/index.html');
  expect(e).toContain('href="docs/"'); expect(e).toContain('href="tarifs/"');
  for (const id of ['demarrage', 'contrat', 'erreurs']) expect(e).toContain(`href="docs/#${id}"`);
});
```

`fr(n)` formate comme la page : `1&nbsp;000`.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Écrire les deux pages** : l'entrée (ce que fait l'API, trois étapes, ce qui la distingue : elle émet, numérote, conserve ; cartes vers docs et tarifs ; un court bloc « anciens liens » avec les ancres renvoyant à `docs/#…`) ; les tarifs (quatre `<article class="offre" id="offre-…">`, Découverte « Disponible » avec lien vers le Studio, FAQ : quota dépassé `402 QUOTA`, mode test sans limite de volume, Studio gratuit, mention fiscale générique).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "site : page d'entrée de l'API et tarifs"`

### Task 3: Menu et encart d'accueil (FR)

**Files:**
- Modify: chaque page FR portant `<nav aria-label="Navigation principale">` (lister par `grep -rl 'Navigation principale' site --include=index.html`, hors `en/`)
- Modify: `site/index.html` (encart)
- Modify: `scripts/api-pages.test.mjs`

- [ ] **Step 1: Write the failing tests** : chaque page FR du menu contient `<a data-compte href="…api/">API</a>` (chemin relatif juste) ; `site/index.html` contient un `<section … data-compte id="api">` avec `href="api/docs/"` et `href="api/tarifs/"`. Et via `publier()` de `scripts/publier-site.mjs` sans compte : aucune page publiée ne contient `api/` dans un `href`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Ajouter le lien** entre « Validateur » et « Preuves » (là où Validateur figure ; sinon après Studio) et l'encart (une phrase, un `curl` de cinq lignes, deux boutons) après la section `#code`.
- [ ] **Step 4: Run** le test et `npx vitest run --config vitest.site.config.mts scripts/publier-site.test.mjs` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "site : l'API dans le menu et sur l'accueil"`

### Task 4: Versions anglaises

**Files:**
- Create: `site/en/api/docs/index.html`, `site/en/api/tarifs/index.html` → nommer `site/en/api/pricing/index.html` (URL anglaise), et lier FR↔EN par hreflang
- Modify: `site/en/api/index.html`, pages EN du menu, `site/en/index.html`
- Modify: `scripts/api-pages.test.mjs`

- [ ] **Step 1: Write the failing tests** : parité FR/EN — mêmes `id="…"` de section dans `docs/` ; mêmes cartes `offre-…` et mêmes quotas dans `pricing/` (« Coming soon », aucun lien) ; menu EN et encart EN comme en Task 3 ; chaque page API a son `hreflang` vers sa jumelle.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Traduire** les trois pages et ajouter lien de menu et encart EN.
- [ ] **Step 4: Run** tous les tests du site — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "site : l'API en anglais (entrée, pricing, docs)"`

### Task 5: Vérification

- [ ] **Step 1:** `pnpm lint` et `pnpm site:check` — Expected: verts.
- [ ] **Step 2:** servir `site/` en local et ouvrir `/api/`, `/api/tarifs/`, `/api/docs/` (FR et EN) à 1280 px et 375 px : menu latéral sticky à large écran, au-dessus du contenu en petit ; tableaux sans débordement ; aucune erreur de console ; liens internes valides.
- [ ] **Step 3:** publier sans compte dans un dossier temporaire (`node scripts/publier-site.mjs <tmp>`) — Expected: succès, aucun `api/` publié.
