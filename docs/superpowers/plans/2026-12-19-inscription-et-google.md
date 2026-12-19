# Inscription renforcée et connexion avec Google — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** compléter le dialogue d'inscription (confirmation, œil, jauge, mots de passe fuités,
piège à robots, erreurs par champ) et ajouter « Continuer avec Google » par redirection OAuth.

**Architecture :** côté serveur, Better Auth 1.7.30 (`serveur/src/auth/index.ts`) reçoit le
fournisseur `google`, une vérification Have I Been Pwned tolérante aux pannes dans `hacher`, et des
crochets pour les CGU, la langue, le rattachement et le piège. Une route relais transforme les
erreurs OAuth en fragment `#action=google-erreur&code=…` lu par le Studio. Côté Studio, le dialogue
`connexion.tsx` garde sa forme et gagne un bouton Google, un champ mot de passe à œil et une jauge.

**Tech Stack :** TypeScript, Hono, Better Auth 1.7.30, Postgres, Preact, Vitest, pnpm.

**Spec :** `docs/superpowers/specs/2026-12-19-inscription-et-google-design.md` (à lire avant toute
tâche).

## Global Constraints

- Better Auth reste en 1.7.30 ; aucune nouvelle dépendance du Studio ; côté serveur, aucune sauf si
  la signature d'un jeton de test l'exige (`jose`, déjà tiré par Better Auth, en dépendance de dev).
- Aucun script ni cadre tiers dans le Studio : `docker/csp.conf` ne change pas.
- Cookies de session et témoin : `SameSite=Strict`, `HttpOnly` (sauf témoin), `Secure`. Seul
  `facturx.state` passe en `Lax`.
- Longueur minimale : **10** caractères à l'inscription, à la réinitialisation et au changement ;
  aucune à la connexion (comptes repris de Supabase).
- Version des CGU : `AAAA-MM` (`CGU_VERSION` du Studio) ; langue : `fr` ou `en`.
- De Google, seuls l'adresse et l'identifiant (`compte_id`) sont gardés : `nom`, `image`,
  `jeton_acces`, `jeton_rafraichissement`, `jeton_id`, `portee` restent `null`.
- Google ne crée un compte que depuis le volet Créer un compte (`requestSignUp: true`).
- Sans `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET`, rien de Google n'est actif (routes coupées,
  bouton absent).
- Tout texte en français et en anglais dans `site-src/studio/i18n.ts`, apostrophe typographique `’`.
- Aucune mention de Claude ou d'Anthropic dans les commits.
- Vérification de fin : `pnpm lint`, `pnpm serveur:typecheck`, `pnpm serveur:test`,
  `pnpm site:check`.

## Review Focus

1. **Compte confirmé à mot de passe, entrée par Google depuis Se connecter** : il est rattaché et
   la session s'ouvre ; il ne reçoit pas `AUCUN_COMPTE` (tâche 3, test
   `google : un compte confirmé existant se rattache depuis Se connecter`).
2. **Annulation chez Google** (`error=access_denied`) : retour au Studio, dialogue rouvert avec un
   message, jamais une page 404 (tâche 4, test `relais : access_denied devient google-erreur`).
3. **Cookie d'état absent ou périmé** (onglet Google laissé ouvert trop longtemps) : Better Auth
   passe par `onAPIError.errorURL`, la relais répond, pas de 404 (tâche 4, test
   `relais : sans cookie d’état, le retour finit sur le Studio`).
4. **Compte repris de Supabase avec 6 caractères** : il se connecte toujours, et la vérification
   des fuites ne s'applique pas à la connexion (tâche 1, test
   `connexion : un mot de passe court repris de Supabase passe, sans appel à HIBP`).
5. **Have I Been Pwned injoignable ou lent** : l'inscription aboutit (tâche 1, test
   `inscription : HIBP injoignable ne bloque pas`), et l'attente est bornée à 3 s.

---

### Task 1 : mots de passe — 10 caractères, fuites, piège à robots (serveur)

**Files :**
- Create : `serveur/src/auth/fuites.ts`
- Modify : `serveur/src/auth/index.ts`, `serveur/src/auth/mots-de-passe.ts`
- Test : `serveur/test/auth.test.ts`, `serveur/test/fuites.test.ts`

**Interfaces :**
- Produces : `estFuite(motDePasse: string, delaiMs?: number): Promise<boolean>` (`fuites.ts`) —
  `true` seulement si le service répond et liste le suffixe ; `false` sur toute erreur ou au-delà
  de `delaiMs` (3 000 par défaut). Utilise `isPasswordCompromised` exporté par
  `better-auth/plugins/haveibeenpwned` si sa signature le permet, sinon le même appel
  (`GET https://api.pwnedpasswords.com/range/{5 premiers car. SHA-1 en majuscules}`, en-tête
  `Add-Padding: true`).
- Produces : code d'erreur `MOT_DE_PASSE_FUITE` (400), message fr « Ce mot de passe figure dans une
  fuite de données connue : choisissez-en un autre. ».
- Produces : champ leurre `site_web` dans le corps de `sign-up/email`.

- [ ] **Step 1 : tests `fuites.test.ts`** (fetch remplacé par `vi.spyOn(globalThis, 'fetch')`) :
  `estFuite : suffixe listé → true` ; `estFuite : suffixe absent → false` ;
  `estFuite : fetch rejette → false` ; `estFuite : réponse au-delà du délai → false` (délai 50 ms) ;
  et `n’envoie que 5 caractères` (l'URL appelée finit par `/range/` + 5 caractères hexadécimaux).
- [ ] **Step 2 : tests `auth.test.ts`** :
  - `inscription : 9 caractères refusés, 10 acceptés` ;
  - `inscription : mot de passe fuité refusé (400 MOT_DE_PASSE_FUITE)` ;
  - `inscription : HIBP injoignable ne bloque pas` ;
  - `réinitialisation et changement : mot de passe fuité refusé` ;
  - `connexion : un mot de passe court repris de Supabase passe, sans appel à HIBP` (empreinte
    bcrypt de 6 caractères posée par `creerUtilisateur`, `fetch` espionné : aucun appel à
    `pwnedpasswords`) ;
  - `inscription : site_web rempli → 200 comme une inscription, aucun utilisateur, aucun courriel`
    (`nombreDeCourriels` inchangé, `select count(*) from utilisateurs where email = …` vaut 0).
  Les tests existants qui inscrivent avec moins de 10 caractères passent à 10 ou plus.
- [ ] **Step 3 : lancer** `pnpm serveur:test -- fuites auth` → échecs attendus.
- [ ] **Step 4 : implémenter.** `minPasswordLength: 10`. Dans le crochet `before`, pour
  `/sign-up/email`, `/reset-password`, `/change-password`, lire le nouveau mot de passe
  (`password`, `newPassword`) et lever `MOT_DE_PASSE_FUITE` si `estFuite` ; ne pas utiliser le
  greffon tel quel (il bloque sur panne). Pour le piège : si `site_web` est une chaîne non vide,
  renvoyer `ctx.json({ user: null })` sans appeler la suite (vérifier la forme que le Studio attend
  de `sign-up/email` dans `site-src/studio/compte/serveur.ts` et la reproduire) ; `site_web` n'est
  pas un champ de l'utilisateur : le retirer du corps avant Better Auth.
- [ ] **Step 5 : lancer** `pnpm serveur:test` → tout passe.
- [ ] **Step 6 : commit** `Inscription : 10 caractères, mots de passe fuités, piège à robots`.

### Task 2 : configuration de Google (serveur)

**Files :**
- Modify : `serveur/src/config.ts`, `serveur/test/aide.ts`, `serveur/.env.example`,
  `serveur/src/auth/index.ts`
- Test : `serveur/test/config.test.ts`, `serveur/test/auth.test.ts`

**Interfaces :**
- Produces : `Config.google?: { clientId: string; clientSecret: string }`, lu de
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` ; présent seulement si les deux sont non vides ; un
  seul des deux posé → erreur au démarrage `GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET vont ensemble`.
- Produces : `creerAuth(config, sql, envoyer, essais?: { google?: FauxGoogle })`, où
  `FauxGoogle` remplace l'échange du code et la lecture du profil dans les tests
  (`{ email: string; emailVerifie: boolean; id: string }`). Le constructeur choisit le point
  d'accroche dans les options du fournisseur `google` de Better Auth 1.7.30 (`getUserInfo`,
  `verifyIdToken`, `validateAuthorizationCode` : lire `node_modules/better-auth` et
  `@better-auth/core`) ; jamais actif hors tests.
- Produces : `configDeTest.google = { clientId: 'test', clientSecret: 'test' }` dans `aide.ts`.

- [ ] **Step 1 : tests de config** : deux variables → `google` présent ; aucune → absent ; une
  seule → erreur avec le message ci-dessus.
- [ ] **Step 2 : tests `auth.test.ts`** :
  - `sans Google : POST /serveur/auth/sign-in/social → 404` (auth créée avec `google` absent) ;
  - `avec Google : sign-in/social rend l’adresse de Google, et pose facturx.state en Lax` (corps :
    `url` commence par `https://accounts.google.com/` ; `redirect_uri` vaut
    `{ORIGINE}/serveur/auth/callback/google` ; `Set-Cookie` de `__Secure-facturx.state` contient
    `SameSite=Lax`) ;
  - `sign-in/social : un autre fournisseur que google → 400 ou 404`.
- [ ] **Step 3 : lancer** → échecs.
- [ ] **Step 4 : implémenter.** `socialProviders.google` seulement si `config.google` ; portée
  `['openid', 'email']` (`profile` inutile : ni nom ni photo gardés) ; `ROUTES_COUPEES` sans
  `/sign-in/social` quand Google est configuré ; `advanced.cookies.state.attributes.sameSite = 'lax'`.
  Mettre à jour le commentaire de `ROUTES_COUPEES`.
- [ ] **Step 5 : lancer** `pnpm serveur:test` et `pnpm serveur:typecheck` → passent.
- [ ] **Step 6 : commit** `Google : configuration du fournisseur`.

### Task 3 : création, connexion et rattachement par Google (serveur)

**Files :**
- Modify : `serveur/src/auth/index.ts`
- Test : `serveur/test/auth.test.ts` (bloc `describe('google')`)

**Interfaces :**
- Consumes : `FauxGoogle` et `config.google` (tâche 2).
- Produces : corps de `sign-in/social` attendu du Studio :
  `{ provider: 'google', callbackURL, errorCallbackURL, requestSignUp?: true,
  additionalData: { cgu_version: string, langue?: 'fr' | 'en' } }`.
- Produces : codes de refus (repris par la tâche 4) : `CGU_ABSENTES`, `LANGUE`,
  `INSCRIPTIONS_FERMEES`, `AUCUN_COMPTE`, `ADRESSE_NON_VERIFIEE`.

Chaque test simule le parcours entier : `sign-in/social` (récupère `state` et le cookie
`facturx.state`), puis `GET /serveur/auth/callback/google?code=x&state=…` avec ce cookie, `FauxGoogle`
donnant le profil.

- [ ] **Step 1 : tests** :
  - `google : création depuis Créer un compte` — `requestSignUp: true`, CGU `2026-12`, langue `en` :
    redirection 302 vers `callbackURL` ; `utilisateurs` a `email_verifie = true`,
    `cgu_version = '2026-12'`, `langue = 'en'`, `nom` et `image` nuls ; `comptes_auth` a une ligne
    `fournisseur = 'google'` avec `jeton_acces`, `jeton_rafraichissement`, `jeton_id`, `portee`
    nuls ; cookie de session et témoin posés ; aucun courriel.
  - `google : sans requestSignUp, adresse inconnue → AUCUN_COMPTE, aucun compte créé`.
  - `google : un compte confirmé existant se rattache depuis Se connecter` — même adresse, mot de
    passe : session ouverte, deux lignes `comptes_auth`, le mot de passe marche encore.
  - `google : un compte jamais confirmé perd son mot de passe au rattachement` — après le parcours,
    plus de ligne `credential`, `email_verifie = true`, `sign-in/email` avec l'ancien mot de passe
    → refus.
  - `google : CGU absentes ou mal formées → CGU_ABSENTES au départ` (400 sur `sign-in/social`).
  - `google : langue autre que fr ou en → LANGUE au départ`.
  - `google : inscriptions fermées → INSCRIPTIONS_FERMEES pour une création, connexion d’un compte
    existant acceptée`.
  - `google : adresse non vérifiée par Google → ADRESSE_NON_VERIFIEE, rien de créé`.
  - `google : la réponse de retour ne porte pas le jeton de session dans son corps`.
- [ ] **Step 2 : lancer** → échecs.
- [ ] **Step 3 : implémenter**, dans `index.ts` :
  - crochet `before` sur `/sign-in/social` : valider `additionalData.cgu_version`
    (`VERSION_CGU`) quand `requestSignUp`, `additionalData.langue` si présente ;
    `INSCRIPTIONS_FERMEES` n'est levé qu'à la création (ci-dessous), pas ici ;
  - `disableImplicitSignUp: true` sur le fournisseur ; le refus de Better Auth
    (`signup_disabled`) est rendu sous le code `AUCUN_COMPTE` par la relais (tâche 4) ;
  - `databaseHooks.user.create.before` : si l'état OAuth existe (`getOAuthState()`), recopier
    `cgu_version` et `langue`, mettre `nom`/`image` à `null`, refuser si
    `!config.facturxInscriptions` ; l'adresse non vérifiée est refusée (`mapProfileToUser` ou
    contrôle du profil, au choix du constructeur) ;
  - `databaseHooks.account.create.before` pour `google` : vider les quatre colonnes de jetons ;
  - `account.accountLinking : { enabled: true, trustedProviders: ['google'],
    requireLocalEmailVerified: false }`, et, avant le rattachement d'un compte dont
    `email_verifie` est faux, supprimer sa ligne `credential` (crochet sur la création du compte
    `google` : si l'utilisateur existant n'est pas confirmé, `delete from comptes_auth where
    utilisateur_id = … and fournisseur = 'credential'` et révoquer ses sessions).
  Commentaire en tête de fichier mis à jour (parcours Google).
- [ ] **Step 4 : lancer** `pnpm serveur:test` → passent.
- [ ] **Step 5 : commit** `Google : création, connexion et rattachement`.

### Task 4 : route relais des erreurs, fournisseurs disponibles, compte sans mot de passe (serveur)

**Files :**
- Modify : `serveur/src/app.ts`, `serveur/src/auth/index.ts`, `serveur/src/api/compte.ts`
- Test : `serveur/test/auth.test.ts`, test existant de `/serveur/compte`

**Interfaces :**
- Produces : `GET /serveur/connexion/retour?error=…` → 302 vers
  `{ORIGINE}/studio/#action=google-erreur&code={CODE}` (`/en/studio/` si `langue=en` dans la
  requête). `CODE` ∈ `ANNULE` (`access_denied`), `AUCUN_COMPTE` (`signup_disabled`),
  `INSCRIPTIONS_FERMEES`, `ADRESSE_NON_VERIFIEE`, `ETAT` (état absent, périmé ou non conforme),
  sinon `AUTRE`. La description de Google n'est jamais recopiée.
- Produces : `GET /serveur/connexion/fournisseurs` → `{ google: boolean }`, public, sans session.
- Produces : `GET /serveur/compte` gagne `motDePasse: boolean` (une ligne `credential` existe).
- Consumes : les codes de la tâche 3.

- [ ] **Step 1 : tests** : `relais : access_denied devient google-erreur` (`Location` exact, code
  `ANNULE`) ; `relais : code inconnu → AUTRE, description absente de Location` ;
  `relais : langue=en mène à /en/studio/` ;
  `relais : sans cookie d’état, le retour finit sur le Studio` (`GET /serveur/auth/callback/google`
  sans cookie : la chaîne de redirections finit sur `#action=google-erreur&code=ETAT`, jamais sur
  `/serveur/auth/error`) ; `fournisseurs : google vrai avec config, faux sans` ;
  `compte : motDePasse faux pour un compte créé par Google, vrai sinon`.
- [ ] **Step 2 : lancer** → échecs.
- [ ] **Step 3 : implémenter.** `onAPIError.errorURL` pointe sur la relais ; le Studio enverra
  `errorCallbackURL` sur la relais (tâche 5). Traduction des codes dans une table de `app.ts`.
- [ ] **Step 4 : lancer** `pnpm serveur:test` → passent.
- [ ] **Step 5 : commit** `Google : retour d’erreur et disponibilité`.

### Task 5 : client du Studio (`compte/index.ts`, `serveur.ts`, `session.ts`)

**Files :**
- Modify : `site-src/studio/compte/index.ts`, `site-src/studio/compte/serveur.ts`,
  `site-src/studio/compte/session.ts`, `site-src/studio/store.ts` (si `ui` doit porter un avis)
- Test : `site-src/studio/compte/serveur.test.ts`, `session.test.ts`, `index.test.ts`

**Interfaces :**
- Consumes : routes des tâches 3 et 4.
- Produces (`index.ts`) :
  - `MOT_DE_PASSE_MIN = 10` ;
  - `googleDisponible(): Promise<boolean>` (faux si le serveur ne répond pas) ;
  - `continuerAvecGoogle(mode: 'connexion' | 'inscription'): Promise<void>` — poste
    `sign-in/social` (`callbackURL` = l'adresse du Studio dans la langue courante,
    `errorCallbackURL` = `/serveur/connexion/retour?langue=…`, `requestSignUp` et
    `additionalData.cgu_version = CGU_VERSION` en inscription, `additionalData.langue`), puis
    `location.assign(url)` ; lève avec une phrase de l'interface en cas d'erreur ;
  - `inscrire(email, motDePasse, cguVersion, siteWeb: string)` — `siteWeb` part tel quel ;
  - `CompteUi.motDePasse: boolean`.
- Produces (`session.ts`) : `RetourDeLien` admet `{ action: 'google-erreur'; code: CodeGoogle;
  langue }` sans jeton ; `CodeGoogle` = les six codes de la tâche 4.
- Produces (`store.ts`) : `ui.avisConnexion` admet `{ google: CodeGoogle }` ; au démarrage, un
  retour `google-erreur` ouvre `ui.connexion` (`'inscription'` pour `AUCUN_COMPTE`,
  `'connexion'` sinon) avec cet avis, puis efface le fragment.

- [ ] **Step 1 : tests** : `serveur.test.ts` — `continuerAvecGoogle en inscription envoie
  requestSignUp et les CGU, jamais en connexion` ; `inscription envoie site_web`.
  `session.test.ts` — `google-erreur sans jeton est un retour valide ; un code inconnu devient
  AUTRE`. `index.test.ts` — `AUCUN_COMPTE ouvre le volet inscription avec l’avis` ;
  `ANNULE ouvre le volet connexion` ; `9 caractères refusés avant envoi`.
- [ ] **Step 2 : lancer** `pnpm site:check` → échecs.
- [ ] **Step 3 : implémenter.**
- [ ] **Step 4 : lancer** `pnpm site:check` → passe.
- [ ] **Step 5 : commit** `Studio : client de la connexion Google`.

### Task 6 : le dialogue (`connexion.tsx`, `ui.tsx`, jauge, textes, styles)

**Files :**
- Create : `site-src/studio/compte/solidite.ts`, `site-src/studio/compte/solidite.test.ts`,
  le logo `site-src/studio/compte/google.svg` (ou SVG en ligne dans le composant)
- Modify : `site-src/studio/compte/connexion.tsx`, `site-src/studio/ui.tsx`,
  `site-src/studio/i18n.ts`, la feuille de style du Studio (classe `compte-form`)
- Test : `site-src/studio/compte/connexion.test.ts`

**Interfaces :**
- Consumes : `googleDisponible`, `continuerAvecGoogle`, `inscrire(…, siteWeb)`,
  `MOT_DE_PASSE_MIN`, `ui.avisConnexion.google` (tâche 5).
- Produces : `solidite(motDePasse: string): 0 | 1 | 2 | 3 | 4` — 0 si vide ; au plus 1 sous
  `MOT_DE_PASSE_MIN` ; ensuite selon la longueur (≥ 12, ≥ 16) et le nombre de familles
  (minuscules, majuscules, chiffres, autres) ; un caractère répété sur plus de la moitié de la
  saisie plafonne à 1.
- Produces (`ui.tsx`) : `ChampMotDePasse(props: InputProps)` — l'`Input` plus un bouton
  `type="button"` qui bascule `password`/`text`, `aria-pressed`, `aria-label`
  `t.compte.motDePasse.afficher` / `.masquer`.

- [ ] **Step 1 : tests `solidite.test.ts`** : `'' → 0` ; `'abcdefghi' → ≤ 1` ;
  `'aaaaaaaaaaaa' → 1` ; `'correct-horse-battery' → 4` ; monotonie sur un exemple qui s'allonge.
- [ ] **Step 2 : tests `connexion.test.ts`** :
  - `inscription : champ de confirmation présent, différent → erreur sous ce champ`
    (`aria-describedby` du champ pointe sur l'erreur) ;
  - `chaque champ mot de passe a un bouton œil nommé` ;
  - `inscription et nouveau : jauge présente ; connexion : absente` ;
  - `Google disponible : bouton « Continuer avec Google » et séparateur « ou » sur connexion et
    inscription ; absent sur oubli et nouveau` ;
  - `Google indisponible : ni bouton ni séparateur` ;
  - `inscription : clic Google sans la case CGU → t.compte.acceptRequired, aucun appel` ;
  - `piège : un champ site_web hors écran, tabindex -1, aria-hidden` ;
  - `avis AUCUN_COMPTE : volet inscription, message t.compte.google.aucunCompte`.
- [ ] **Step 3 : lancer** `pnpm site:check` → échecs.
- [ ] **Step 4 : implémenter.** Ordre des éléments et textes selon le croquis de la spec.
  Textes nouveaux (fr / en) dans `t.compte` :
  `google.bouton` « Continuer avec Google » / « Continue with Google » ; `google.ou` « ou » / « or » ;
  `google.aucunCompte` « Aucun compte avec cette adresse : créez-en un. » / « No account with
  this address: create one. » ; `google.annule` « Connexion avec Google annulée. » / « Google
  sign-in cancelled. » ; `google.etat` « La connexion avec Google a expiré : recommencez. » /
  « Google sign-in expired: please try again. » ; `google.nonVerifiee` « Google n’a pas vérifié
  cette adresse. » / « Google has not verified this address. » ; `google.fermees` = phrase déjà
  utilisée pour les inscriptions fermées ; `google.autre` = `t.compte.errors.other` ;
  `motDePasse.afficher` « Afficher le mot de passe » / « Show password » ; `motDePasse.masquer`
  « Masquer le mot de passe » / « Hide password » ; `motDePasse.regle` « 10 caractères au moins »
  / « At least 10 characters » ; `motDePasse.niveaux` [« Trop court », « Faible », « Moyen »,
  « Correct », « Solide »] / [« Too short », « Weak », « Fair », « Good », « Strong »] ;
  `errors.fuite` = message de la tâche 1 (et son anglais « This password appears in a known data
  breach: choose another one. »). Le bouton Google suit la charte de Google (logo « G » officiel,
  fond blanc, bordure grise, hauteur des autres boutons). Les phrases qui citent 8 caractères
  passent à 10.
- [ ] **Step 5 : lancer** `pnpm site:check` → passe ; ouvrir le Studio (`pnpm serveur:dev` et le
  site) et regarder le dialogue en clair et en sombre, en français et en anglais.
- [ ] **Step 6 : commit** `Studio : dialogue d’inscription complété et bouton Google`.

### Task 7 : fiche du compte — créer un mot de passe pour un compte Google

**Files :**
- Modify : `site-src/studio/compte/motdepasse.tsx`, `site-src/studio/compte/fiche.tsx` (si le
  bouton y vit), `site-src/studio/i18n.ts`
- Test : le test existant de la fiche ou `connexion.test.ts`

**Interfaces :**
- Consumes : `CompteUi.motDePasse` (tâche 5), `reinitialiser(email)` (existant).

- [ ] **Step 1 : test** `compte sans mot de passe : « Créer un mot de passe » envoie le lien de
  réinitialisation à l’adresse du compte, aucun champ « mot de passe actuel »`.
- [ ] **Step 2 : lancer** → échec.
- [ ] **Step 3 : implémenter.** Textes : `motDePasse.creer` « Créer un mot de passe » / « Create a
  password » ; `motDePasse.creerEnvoye(adresse)` « Un lien pour choisir votre mot de passe est
  parti à {adresse}. » / « A link to choose your password was sent to {adresse}. ».
- [ ] **Step 4 : lancer** `pnpm site:check` → passe.
- [ ] **Step 5 : commit** `Compte : créer un mot de passe pour un compte Google`.

### Task 8 : documentation, confidentialité, décision

**Files :**
- Modify : `docs/compte.md`, `docs/decisions.md` (D86), `site/confidentialite/index.html`,
  `site/en/confidentialite/index.html`, `CHANGELOG.md` si le projet y
  note les changements du Studio

- [ ] **Step 1 :** `docs/compte.md` — section Google : création de l'identifiant OAuth (étapes de
  la spec, « Ce que l'utilisateur fait lui-même »), variables `GOOGLE_CLIENT_ID` /
  `GOOGLE_CLIENT_SECRET` dans Coolify, adresse de retour, comportement sans elles.
- [ ] **Step 2 :** `docs/decisions.md` — D86 : Google par redirection, pas de création depuis Se
  connecter, rien gardé de Google sauf l'adresse et l'identifiant, HIBP tolérant, pas de captcha
  tiers, 10 caractères.
- [ ] **Step 3 :** pages de confidentialité fr et en : Google comme moyen de connexion (données
  reçues : adresse et identifiant) ; vérification des mots de passe par préfixe d'empreinte auprès
  de Have I Been Pwned (aucune donnée personnelle transmise).
- [ ] **Step 4 :** `pnpm lint && pnpm serveur:typecheck && pnpm serveur:test && pnpm site:check`
  → tout passe.
- [ ] **Step 5 : commit** `Inscription et Google : documentation et confidentialité`.
