# Inscription renforcée et connexion avec Google — conception

Date : 2026-12-19. Branche de départ : `main` (le dialogue est `site-src/studio/compte/connexion.tsx`,
le serveur `serveur/src/auth/index.ts`).

## Intention

Le dialogue de connexion du Studio paraît peu professionnel parce qu'il lui manque des éléments que
les gens voient partout ailleurs : pas de confirmation du mot de passe à l'inscription, pas de moyen
de voir ce qu'on tape, aucune indication sur la solidité du mot de passe. On garde sa forme (onglets
Se connecter / Créer un compte, même dialogue) et on y ajoute ces éléments, plus une connexion avec
Google. Le but : qu'un micro-entrepreneur qui découvre l'outil fasse assez confiance au formulaire
pour y confier ses factures, et qu'il puisse éviter un mot de passe de plus.

## Objectifs

1. **Inscription** : champ « Confirmer le mot de passe » ; bouton œil sur chaque champ mot de passe ;
   jauge de solidité et règle affichée (10 caractères au moins) ; refus d'un mot de passe connu des
   fuites ; erreurs sous le champ concerné.
2. **Google** : un bouton « Continuer avec Google » en tête des volets Se connecter et Créer un
   compte, par redirection OAuth (approche A), qui crée le compte ou ouvre la session.
3. **Robots** : un piège invisible (champ leurre) à l'inscription, en plus des limites de débit qui
   existent déjà.

## Non-objectifs

- Refaire l'apparence du dialogue (l'utilisateur a dit que le manque était fonctionnel, pas visuel).
- Google One Tap, Apple, GitHub ou tout autre fournisseur.
- Authentification à deux facteurs, clés d'accès (passkeys).
- Retirer un rattachement Google depuis la fiche du compte (`unlink-account` reste coupée).

## Anti-objectifs

- Charger un script tiers dans le Studio. La CSP (`docker/csp.conf`) est `script-src 'self'` et le
  Studio promet que les données restent chez soi : ni script Google, ni Turnstile, ni reCAPTCHA.
- Affaiblir les cookies de session : ils restent `SameSite=Strict`, `HttpOnly`, `Secure`.
- Ouvrir une porte aux inscriptions quand `FACTURX_INSCRIPTIONS` ne vaut pas `1`.
- Créer un compte sans version des CGU acceptée.
- Remettre le jeton de session dans un corps de réponse lisible par la page.

## Contraintes

- Better Auth 1.7.30, déjà en place ; ses greffons `haveibeenpwned` et `socialProviders.google`
  suffisent.
- Les tables existent (`comptes_auth` a déjà `jeton_acces`, `jeton_rafraichissement`, `jeton_id`,
  `portee`) : pas de migration attendue, sauf si le constructeur en trouve une nécessaire.
- Tout texte en français et en anglais (`site-src/studio/i18n.ts`), apostrophe typographique.
- Les comptes repris de Supabase (empreinte bcrypt, mots de passe de 6 caractères) se connectent
  toujours : la longueur minimale ne vaut qu'à l'inscription, à la réinitialisation et au changement.
- L'identifiant OAuth Google est créé par l'utilisateur dans Google Cloud ; le code lit
  `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET`. Sans eux, le bouton Google n'apparaît pas et les
  routes sociales restent coupées.

## Approches considérées

- **A. Redirection OAuth classique (choisie).** Le navigateur va chez Google puis revient sur
  `/serveur/auth/callback/google`. Marche avec tous les navigateurs, aucun script tiers. Coût : le
  cookie d'état d'OAuth doit être `SameSite=Lax`, et les CGU doivent être enregistrées avant le
  départ.
- **B. Google One Tap.** Fenêtre Google dans la page, sans redirection. Écartée : script de Google à
  charger (contraire à la CSP et à la promesse du Studio), bloqué souvent par Safari et Brave.
- **C. Les deux.** Écartée : le plus long à faire et à tester pour un gain faible.

L'utilisateur a choisi A.

## Conception

### Le dialogue (volets `connexion` et `inscription`)

```
┌ Créer un compte gratuit ───────────────────┐
│ [ Se connecter | Créer un compte ]          │
│ Avec un compte, vos factures…               │
│ ┌─────────────────────────────────────────┐ │
│ │ G  Continuer avec Google                │ │
│ └─────────────────────────────────────────┘ │
│ ─────────────── ou ───────────────          │
│ Adresse électronique                        │
│ [                                     ]     │
│ Mot de passe                                │
│ [                                  ] 👁     │
│ ▰▰▰▱  Correct — 10 caractères au moins      │
│ Confirmer le mot de passe                   │
│ [                                  ] 👁     │
│ ☐ J’accepte les CGU                         │
│                       [ Créer mon compte ]  │
└─────────────────────────────────────────────┘
```

- **Bouton Google** : selon la charte de marque de Google (logo « G » multicolore, fond blanc,
  libellé « Continuer avec Google » / « Continue with Google »), logo servi depuis le site lui-même
  (SVG local, aucune requête vers Google avant le clic). Absent si le serveur n'a pas d'identifiant
  Google (le Studio l'apprend du serveur, voir plus bas).
- **CGU et Google** : la case des CGU reste. À l'inscription, cliquer sur Google sans avoir coché la
  case affiche la même erreur que pour le formulaire. Sur le volet Se connecter, Google ne crée
  jamais de compte (choix de l'utilisateur, 2026-12-19) : une adresse Google sans compte revient au
  Studio avec « Aucun compte avec cette adresse : créez-en un », sur le volet Créer un compte, où la
  personne coche les CGU puis repasse par Google.
- **Bouton œil** : un bouton à droite de chaque champ mot de passe, qui bascule `type=password` /
  `type=text`, avec un libellé accessible (« Afficher le mot de passe » / « Masquer… ») et
  `aria-pressed`. Il ne soumet pas le formulaire.
- **Confirmation** : à l'inscription, comme au volet `nouveau` ; les deux champs doivent être égaux.
- **Jauge** : sous le premier champ, à l'inscription et au volet `nouveau`. Quatre niveaux calculés
  localement (longueur, variété des caractères, répétitions évidentes), sans bibliothèque lourde ;
  la règle bloquante est seulement la longueur (10). La jauge informe, elle ne bloque pas.
- **Erreurs sous le champ** : l'erreur d'un champ (`aria-describedby`, `aria-invalid`) s'affiche
  sous lui ; les erreurs générales (serveur, réseau) restent en bas du formulaire.
- **Piège à robots** : un champ texte hors écran (pas `display:none`, que certains robots
  repèrent), `tabindex=-1`, `autocomplete=off`, `aria-hidden`. Rempli, le Studio envoie quand même
  la demande et le serveur la refuse sans le dire (voir plus bas).

### Le serveur (`serveur/src/auth/index.ts`)

- **Longueur minimale** : `minPasswordLength` passe de 8 à 10.
- **Mots de passe fuités** : greffon `haveIBeenPwned` de Better Auth sur l'inscription, la
  réinitialisation et le changement de mot de passe. Message : « Ce mot de passe figure dans une
  fuite de données connue : choisissez-en un autre. » Si le service ne répond pas, l'inscription
  n'est pas bloquée. Le greffon de Better Auth bloque quand le service ne répond pas (erreur 500) :
  on ne l'utilise donc pas tel quel, on appelle sa fonction exportée `isPasswordCompromised` depuis
  notre propre `hacher`, limitée aux trois routes (`ctx.path`), dans un `try/catch`. Seuls les 5
  premiers caractères de l'empreinte SHA-1 partent vers `api.pwnedpasswords.com` (anonymat par
  préfixe) : ce n'est pas une donnée personnelle ; la page de confidentialité le mentionne quand
  même.
- **Piège à robots** : le crochet `before` de `/sign-up/email` lit un champ leurre ; rempli, il
  répond comme une inscription réussie qui attend confirmation, sans créer de compte ni envoyer de
  courriel.
- **Google** : `socialProviders.google` avec `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, portée
  `openid email profile`, adresse de retour `{FACTURX_ORIGINE}/serveur/auth/callback/google`.
  - `/sign-in/social` sort de `ROUTES_COUPEES` quand l'identifiant est configuré ; seul `google` est
    accepté comme fournisseur.
  - La route de retour `/callback/google` n'est pas bloquée dans `app.ts` aujourd'hui (seules
    `verify-email` et `reset-password` le sont) : rien à y défaire ; les autres fournisseurs n'y
    répondent pas, faute d'être configurés.
  - **Cookies** : seul le cookie d'état OAuth de Better Auth (`facturx.state`, par
    `advanced.cookies.state.attributes.sameSite = 'lax'`) passe en `SameSite=Lax` (sinon le
    navigateur ne l'envoie pas au retour de Google) ; le cookie de session et le témoin restent
    `Strict`. Au retour, la session est posée sur une réponse de redirection vers le Studio : le
    constructeur vérifie que le Studio voit bien la session à l'arrivée (une navigation venue d'un
    autre site n'envoie pas les cookies `Strict` sur sa première requête ; la page doit donc relire
    la session par un appel `fetch` même origine, ce que `demarrer()` fait déjà).
  - **Création seulement depuis l'inscription** : le Studio envoie `requestSignUp: true` depuis le
    volet Créer un compte, rien depuis Se connecter ; Better Auth est réglé pour ne pas créer de
    compte implicitement (`disableImplicitSignUp`). Le refus revient par la route relais avec un
    code propre (`AUCUN_COMPTE`), que le Studio traduit en basculant sur l'inscription.
  - **Inscriptions fermées** : quand `FACTURX_INSCRIPTIONS` ne vaut pas `1`, un retour Google qui
    créerait un compte est refusé ; un compte existant se connecte.
  - **CGU et langue** : le Studio les envoie dans `additionalData` de `sign-in/social`. Better Auth
    ne les recopie pas sur le compte créé : il les garde seulement dans l'état OAuth. Notre code les
    valide au départ (crochet `before` de `/sign-in/social`, mêmes règles que `sign-up/email` :
    `AAAA-MM`, `fr` ou `en`, car elles viennent du client) et les recopie à la création
    (`databaseHooks.user.create.before`, qui lit `getOAuthState()`). Sans version valide, pas de
    création de compte (le déclencheur `CGU_ABSENTES` refuserait de toute façon).
  - **Adresse confirmée** : Google garantit l'adresse (`email_verified` de Google) ; le compte est
    créé confirmé. Si Google dit l'adresse non vérifiée, refus.
  - **Rattachement** : si l'adresse correspond déjà à un compte **confirmé** avec mot de passe,
    Google lui est rattaché (`accountLinking`, fournisseur de confiance `google`) ; ce compte entre
    ensuite des deux façons. Si le compte existant n'a **jamais été confirmé**, on ne le rattache pas
    tel quel : quelqu'un d'autre a pu le créer avec l'adresse de la victime et un mot de passe à lui
    (prise de compte anticipée). Son mot de passe est supprimé avant le rattachement, et le compte
    devient celui de la personne qui prouve l'adresse par Google. Un compte non confirmé ne peut pas
    se connecter, il ne porte donc aucune donnée.
  - **Données de Google** : on garde l'adresse et l'identifiant Google, rien d'autre. Ni nom, ni
    photo, ni jetons d'accès, de rafraîchissement ou d'identité (`jeton_acces`, etc. restent vides) :
    le Studio n'appelle aucune API Google.
  - **Retour d'erreur** : Better Auth renvoie les erreurs en `?error=…&error_description=…` sur
    `errorCallbackURL`, et celles d'avant la lecture de l'état (cookie d'état absent, expiré, non
    conforme) sur `{base}/error`, qui est en 404 (`ROUTES_COUPEES`). On règle `onAPIError.errorURL`
    et `errorCallbackURL` sur une petite route relais du serveur qui redirige vers
    `/studio/#action=google-erreur&code=…` (le code seul, jamais la description) ; le Studio le
    traduit dans le dialogue de connexion rouvert.
  - **Jeton de session** : le retour ne met pas le jeton dans une réponse lisible (redirection) ;
    `SANS_JETON` reste valable pour les autres routes.
- **Le Studio apprend si Google est disponible** par un champ booléen dans une réponse qu'il lit
  déjà au démarrage, ou par une petite route publique ; au choix du constructeur.

### Comptes créés par Google et mot de passe

Un compte créé par Google n'a pas de mot de passe. « Mot de passe oublié » lui en crée un (Better
Auth crée alors le compte à mot de passe). `change-password` échoue sans mot de passe existant : la
fiche du compte, pour ces comptes, propose « Créer un mot de passe », qui passe par le lien de
réinitialisation.

## Ce que l'utilisateur fait lui-même

1. Créer dans Google Cloud un écran de consentement OAuth (application externe, nom facturx, domaine
   `facturxsdk.com`, liens vers les CGU et la confidentialité) et un identifiant « Application Web »
   avec l'origine `https://facturxsdk.com` et l'adresse de retour
   `https://facturxsdk.com/serveur/auth/callback/google`.
2. Poser `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` dans les réglages du serveur sur Coolify.

## Laissé au constructeur

- Le calcul exact de la jauge et ses libellés.
- Le moyen par lequel le Studio sait si Google est disponible.
- Le traitement du changement de mot de passe d'un compte sans mot de passe.
- Les tests : serveur (`serveur/test/auth.test.ts`, avec un faux fournisseur OAuth) et Studio
  (`connexion.test.ts`).
- La mise à jour de `docs/compte.md` et une décision dans `docs/decisions.md`.

## Mes choix (à vérifier)

- **Turnstile remplacé par un champ leurre.** Je l'avais proposé, mais il charge un script et un
  cadre de Cloudflare, ce que la CSP interdit et que l'on vient d'écarter pour Google. Les limites de
  débit et la confirmation obligatoire de l'adresse font déjà le gros du travail.
- **Case des CGU gardée** à l'inscription (ton souhait de garder la forme), plutôt que la phrase
  « En continuant, vous acceptez ».
- **Rattachement automatique** d'un compte à mot de passe quand la même adresse arrive par Google.
- **10 caractères** au lieu de 8.
- **Compte non confirmé à la même adresse** : son mot de passe est supprimé au rattachement Google
  (voir Rattachement), pour fermer la prise de compte anticipée.
- **Rien de Google n'est gardé** que l'adresse et l'identifiant.
- **Have I Been Pwned** ne bloque pas l'inscription s'il est en panne ; une ligne s'ajoute à la page
  de confidentialité, avec Google comme moyen de connexion.
