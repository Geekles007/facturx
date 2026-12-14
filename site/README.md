# Site

Six pages : la présentation (`index.html`), le **validateur en ligne** (`validateur/`), qui exécute les schematrons officiels dans le navigateur de l'utilisateur — aucun fichier n'est transmis —, le **Studio** (`studio/`), où l'on compose une facture conforme à son image — dans le navigateur sans compte, avec un compte sur un serveur (voir « Le Studio ») —, et trois textes juridiques : les CGU (`cgu/`), la politique de confidentialité (`confidentialite/`) et l'accord de sous-traitance (`sous-traitance/`). Chacune a sa version anglaise sous `en/`. Les CGU et l'accord de sous-traitance ne sont publiés que sur un site construit avec un compte (voir « Pages avec ou sans compte »).

## Déployer avec Coolify

Le dépôt contient un [`Dockerfile`](../Dockerfile) prêt à l'emploi : il installe les dépendances,
construit le SDK, récupère le runtime Saxon-JS et les schematrons, bundle le validateur, puis sert
le tout avec nginx ([`docker/nginx.conf`](../docker/nginx.conf)).

Dans Coolify : **+ New → Resource → Public Repository**, dépôt `https://github.com/Geekles007/facturx`,
branche `main`, **Build Pack : Dockerfile**, **Port Exposes : 80**, puis le domaine
`https://facturx.ibird.dev` et *Deploy*. Rien d'autre à régler pour un site sans compte : ni commande
de build, ni dossier de publication, ni variable d'environnement. Le compte du Studio demande deux
variables de construction, `FACTURX_COMPTE=1` et `FACTURX_S3_PUBLIC` : voir
[`docs/compte.md`](../docs/compte.md), § 7. Sans `FACTURX_COMPTE`, les pages publiées ne parlent pas
du compte : voir « Pages avec ou sans compte ».

Trois points à connaître.

La construction a besoin du **réseau** : elle télécharge le runtime Saxon-JS depuis `saxonica.com`
et les schematrons officiels depuis `raw.githubusercontent.com`. L'empreinte du runtime est épinglée,
donc un fichier modifié en amont fait échouer la construction au lieu de passer inaperçu.

Elle consomme de la **mémoire** au moment de générer les types du SDK. Sur un très petit serveur
chargé, prévoir du swap ou un serveur de build dédié dans Coolify.

Le conteneur ne sert que des fichiers statiques : aucune donnée du visiteur n'y transite. Le
validateur et le Studio sans compte s'exécutent chez lui ; avec un compte, le Studio parle
au serveur du compte, sous `/serveur/`, que le proxy de Coolify envoie à un autre conteneur sans
passer par celui-ci (`docs/compte.md`, § 5), et lit les PDF émis chez Cloudflare R2.

Vérifier localement avant de pousser :

```bash
docker build -t facturx-site . && docker run --rm -p 8080:80 facturx-site
```

## Mesurer la fréquentation (GoAccess)

L'image embarque [GoAccess](https://goaccess.io) : il lit le journal d'accès de nginx et en tire un
rapport HTML — pages vues, référents, pays, navigateurs, codes de retour. **Aucun script de mesure
n'est ajouté aux pages** : pas de traceur, pas de cookie, pas de tiers, donc pas de bandeau de
consentement à afficher. Les seules requêtes que les pages émettent d'elles-mêmes vers ce site sont
les décomptes décrits plus bas — un contrôle du validateur, un PDF du Studio —, sans contenu,
journalisées comme une page vue ; le fichier déposé dans le validateur, lui, ne quitte jamais la
machine du visiteur. Un visiteur qui s'est connecté au Studio émet en plus les requêtes de son
compte, vers le serveur du compte (`/serveur/`, un autre conteneur, dont nginx ne journalise rien)
et vers le bucket des PDF chez Cloudflare R2 (voir « Le Studio »).

Le rapport est servi sur `/stats/`, protégé par mot de passe, et régénéré toutes les cinq minutes.
À côté, `/stats/compteurs.html` détaille ces décomptes jour par jour.

### Activer

Une variable d'environnement à définir dans Coolify :

| Variable | Effet |
|---|---|
| `STATS_PASSWORD` | active `/stats/` et fixe le mot de passe. **Non définie, la page renvoie 404** — un tableau de bord ouvert à tous serait pire que pas de tableau de bord. |
| `STATS_USER` | nom d'utilisateur, `stats` par défaut. |

Et un volume persistant sur **`/var/log/nginx`**, sans quoi l'historique repart de zéro à chaque
redéploiement : c'est le journal qui porte les données, le rapport n'en est qu'un rendu, refait
toutes les cinq minutes. Le journal garde 13 mois : chaque nuit, `elaguer-journal.sh` en efface
les lignes plus anciennes, la durée qu'annonce la politique de confidentialité (§ 5). crond tourne
pour cela même sans `STATS_PASSWORD`, puisque nginx écrit le journal dans tous les cas.

### Ce que le rapport compte, et ce qu'il ne compte pas

Les robots d'indexation sont exclus (`--ignore-crawlers`) : sans cela, le nombre de visites serait
flatteur et faux.

Les adresses IP sont **tronquées de leur dernier octet à l'écriture même du journal** : le fichier
analysé ne contient jamais d'adresse complète. Une adresse tronquée, avec le navigateur et l'heure,
reste une donnée personnelle : d'où la durée de 13 mois, plus haut. Contrepartie assumée : deux visiteurs partageant un même `/24` comptent
pour un seul, le nombre de visiteurs uniques est donc légèrement sous-estimé. Le journal
d'exploitation envoyé à Coolify, lui, garde les adresses complètes — il est éphémère et sert au
diagnostic, pas à la mesure. Il disparaît avec le conteneur, à chaque redéploiement (la politique
de confidentialité le dit) ; entre deux, Docker le borne à trois fichiers de 10 Mo si Coolify a
écrit sa configuration à l'installation (`/etc/docker/daemon.json`, `log-opts`).

Derrière le proxy de Coolify, toutes les requêtes arrivent avec l'adresse du proxy ; la
configuration nginx rétablit l'adresse réelle depuis `X-Forwarded-For`, sans quoi le rapport
n'afficherait qu'un seul visiteur pour la Terre entière.

Le journal entier est relu à chaque régénération. Aucun état n'est conservé entre deux passages,
donc aucune visite ne peut être comptée deux fois.

### Consulter

`https://facturx.ibird.dev/stats/`, utilisateur `stats` et le mot de passe choisi. Consulter la page
n'alimente pas les compteurs. Un lien, à côté du titre du rapport, mène aux compteurs jour par jour.

### Les compteurs, jour par jour

Pour une adresse donnée, GoAccess ne donne qu'un total sur tout le journal. La page
`/stats/compteurs.html` reprend les deux décomptes — les PDF produits par le Studio, les fichiers
soumis au validateur — jour par jour, sous un résumé : aujourd'hui, 7 et 30 derniers jours, depuis
le début. Elle est produite par [`docker/compteurs-report.sh`](../docker/compteurs-report.sh), que
`goaccess-report.sh` appelle : même mot de passe, même rythme de cinq minutes. Le lien du rapport
vient de [`docker/rapport.js`](../docker/rapport.js), que GoAccess charge par `--html-custom-js`.

**Ce n'est pas un second décompte.** Le script donne à GoAccess les seules lignes d'un compteur, et
le panneau des visiteurs par jour devient le décompte de ce compteur, jour par jour. Mêmes règles
que le rapport — robots écartés, lignes illisibles rejetées —, donc mêmes chiffres : additionnés,
les jours redonnent la ligne du compteur dans **Requested Files**. Une requête `HEAD`, qui y a sa
propre ligne, n'est pas comptée.

Chaque jour est listé, même sans rien : un jour vide est une information. La colonne *Visiteurs*
suit la définition de GoAccess — une adresse tronquée et un navigateur distincts, un jour donné — :
un visiteur qui revient compte une fois par jour, et les totaux additionnent ces visiteurs
quotidiens.

La page dit aussi depuis quand le journal est conservé : si cette date avance à chaque
redéploiement, c'est que le volume sur `/var/log/nginx` manque. Enfin, elle ne charge rien d'autre
qu'elle-même — ni police, ni icône, ni feuille de style — : la consulter ne laisse aucune ligne dans
le journal.

### Si quelque chose cloche

Les statistiques sont un agrément, le site est l'essentiel : toute la mise en place peut échouer
sans empêcher nginx de démarrer, et la configuration est vérifiée par `nginx -t` **pendant la
construction de l'image** — une erreur fait échouer la construction, jamais le site en production.
Le message affiché au démarrage du conteneur dit dans quel état se trouvent les statistiques.

## Compter les contrôles du validateur

Le validateur s'exécute entièrement chez le visiteur : le journal ne distinguait donc pas une page
ouverte d'un contrôle réellement lancé. La page demande maintenant, à chaque contrôle,
`GET /validateur/compteur/controle` ; nginx répond **204, sans corps**, et il en reste une ligne dans
chacun des deux journaux de nginx (voir « Ce que le rapport compte »). C'est tout le mécanisme.

**Ce qui part** : le chemin, et rien d'autre. Aucun octet du fichier, aucun nom de fichier, aucun
verdict, aucun cookie, aucun identifiant. Les deux lignes écrites ont exactement la forme de celles
d'une page vue : adresse, date, chemin demandé, code de retour, référent (la page du validateur) et
navigateur. Dans le journal des statistiques, l'adresse est tronquée de son dernier octet ; le
journal d'exploitation, éphémère, la garde entière, comme pour toute page. Autrement dit, le décompte
n'introduit **aucune donnée nouvelle** dans les journaux : ce qui change, c'est qu'une page émet une
requête qu'elle n'émettait pas.

Rien n'est écrit ni lu sur l'appareil du visiteur, donc rien qui appelle un bandeau de consentement.
Les deux pages du validateur le disent quand même en clair — la pastille en tête et la carte
« Ce qui est compté » : sur un outil qui vend la non-transmission, le dire vaut mieux que l'avoir
enfoui dans un dépôt.

Le comptage a lieu dans `handleFile` (`site-src/validateur/main.ts`), une fois par fichier soumis,
**quel qu'en soit le sort** : un fichier illisible a tout autant servi l'outil qu'une facture
conforme. L'appel est sans effet de bord visible — réseau coupé, requête bloquée par une extension,
bloc nginx absent d'un déploiement : le contrôle se déroule normalement et le chiffre est seul à
en pâtir. Sans le bloc nginx, d'ailleurs, la requête laisse tout de même sa ligne, en 404 : le
décompte survit, la réponse est juste moins propre.

### Lire le chiffre

Dans le rapport GoAccess, panneau **Requested Files** :

| Ligne | Ce qu'elle compte |
|---|---|
| `/validateur/compteur/controle` | les contrôles lancés |
| `/validateur/` (panneau des pages) | les pages ouvertes — le rapport des deux donne le taux de passage à l'acte |
| `/validateur/exemples/facture-*` | les démonstrations, comptées elles aussi comme des contrôles |

Le détail jour par jour de la première ligne est sur `/stats/compteurs.html`.

Les boutons d'exemple lancent de vrais contrôles et sont donc comptés comme tels. Pour approcher
les contrôles sur des fichiers personnels, soustraire les téléchargements d'exemples — l'ordre de
grandeur seulement : ces fichiers-là peuvent être servis depuis le cache du navigateur, un second
clic ne laisse alors aucune trace.

Enfin, `--ignore-crawlers` écarte les robots des visites, et ceux-ci n'exécutent de toute façon pas
le JavaScript : le décompte ne voit que des contrôles humains.

## Le Studio

`/studio/` (et `/en/studio/`) compose une facture Factur-X de bout en bout : saisie, apparence, contrôle, PDF. Les sources sont dans `site-src/studio/` (TypeScript et TSX, avec Preact) ; `pnpm site:build` les réunit dans `site/studio/app.js` et ses fragments, et copie les polices proposées dans `site/studio/polices/`. Le Studio n'emploie que l'API publique du SDK : ce qu'il sait faire, un développeur le fait avec les mêmes appels, et l'onglet « Code » les écrit.

**Deux modes** (D73, `docs/decisions.md`). C'est l'utilisateur qui choisit : créer un compte exige d'accepter les CGU, et sans compte le Studio reste local, comme le validateur.

**Sans compte, rien n'est transmis.** Le Studio n'envoie rien à un serveur, hors le décompte décrit plus bas : brouillon, entreprise, clients, catalogue, historique des factures émises (PDF compris) et numérotation vivent dans IndexedDB, dans le navigateur du visiteur, et nulle part ailleurs. L'onglet « Bibliothèque › Sauvegarde » télécharge l'ensemble dans un fichier que le visiteur garde où il veut, et le restaure. Si le stockage est indisponible (navigation privée stricte), le Studio travaille en mémoire et le dit dans un bandeau. Tant que le navigateur ne garde pas de session, et qu'on n'arrive pas par un lien reçu par e-mail, le Studio ne télécharge pas le code du compte (`site-src/studio/compte/`, chargé par `import()`, à la première connexion).

**Avec un compte, les données sont sur notre serveur.** Brouillons, entreprise, clients, catalogue, numérotation, factures émises, paiements et relances sont dans la base Postgres du serveur du compte (`serveur/`, sur Coolify, chez Hetzner, en Allemagne) ; les PDF, logos et polices chez Cloudflare R2, dans l'Union européenne (juridiction UE ; Cloudflare, Inc. est une société américaine, D80). Le service les lit : l'émission, la numérotation, le calcul du reste dû et les relances se font sur le serveur. Le navigateur garde la session (un cookie `HttpOnly`, plus le témoin `facturx_connecte`) et une copie du brouillon ouvert (IndexedDB), pour ne rien perdre de la saisie si le réseau ou la session lâche. Le pied de l'éditeur dit l'un ou l'autre mode (`app.footPrivacy`, `app.footPrivacyCompte`, `site-src/studio/i18n.ts`). Un site construit sans `FACTURX_COMPTE=1` n'a aucun bouton de compte : c'est le Studio sans compte seul, et ses pages ne parlent pas du compte (voir « Pages avec ou sans compte »). Le lien « Créer un compte gratuit » de l'accueil ouvre `studio/?compte=creer` : le Studio ouvre alors le dialogue de connexion sur la création d'un compte, et retire le paramètre de l'adresse. Mise en service : [`docs/compte.md`](../docs/compte.md).

**Ce qu'il emprunte.** Le runtime XSLT, les trois schematrons et le code du validateur servent aussi aux « Validateurs officiels » de l'onglet Contrôle : la page les désigne par `data-assets="../validateur/"`, sans copie. La page anglaise déclare en plus `data-studio="../../studio/"` pour les polices et le bundle.

**Les polices.** Sept familles libres (licence SIL OFL) : Geist et Geist Mono (paquet `geist`), Inter, IBM Plex Sans, DM Sans, Source Serif 4 et Libre Baskerville (paquets `@expo-google-fonts/*`, qui livrent des TTF statiques). Statiques, et en TTF plutôt qu'en WOFF : le SDK les embarque telles quelles dans chaque PDF/A produit. Leurs licences sont réunies dans `polices/LICENCES.txt`, lié depuis le pied de l'éditeur. Environ 3 Mo au total, chargés à la demande : la page ne télécharge que la police employée (Geist par défaut), et les autres quand on ouvre l'onglet Apparence, qui en montre un échantillon.

**Le décompte.** Comme le validateur (voir plus bas), le Studio demande `GET /studio/compteur/facture` à chaque PDF Factur-X produit — émission ou téléchargement —, et nginx répond **204, sans corps**. Ni contenu, ni montant, ni nom, ni cookie, ni identifiant : le chemin, et rien d'autre. Le pied de l'éditeur le dit en clair, dans les deux modes ; avec un compte, la requête part aussi quand le serveur a émis la facture. La page anglaise compte au même chemin. Dans GoAccess, panneau **Requested Files**, ligne `/studio/compteur/facture` ; `/studio/` compte les ouvertures. Le détail jour par jour est sur `/stats/compteurs.html`.

**Vérifier.** Après déploiement, `/studio` doit rediriger vers `/studio/`, `curl -sI https://facturx.ibird.dev/studio/polices/geist-regular.ttf` répondre 200, et `/studio/compteur/facture` 204. Puis, dans un navigateur : l'exemple de la première visite doit afficher « Conforme », et l'onglet Contrôle le verdict des trois schematrons.

## Pages avec ou sans compte

Les pages de `site/` sont écrites pour un site **avec** compte. Ce qui ne vaut que pour le compte y
est marqué (Ruling 66), et [`scripts/publier-site.mjs`](../scripts/publier-site.mjs) en tire les
pages publiées, dans un autre dossier ; `site/` n'est jamais modifié :

- `data-compte` sur un élément (un bloc, une phrase dans un `<span>`, une ligne de tableau, un lien
  vers les CGU) : sans compte, il disparaît avec son contenu ;
- `data-sans-compte` sur la variante d'un élément pour un site sans compte (un intitulé, une
  description, un titre renuméroté) : avec un compte, elle disparaît. `style.css` la cache dans les
  pages telles que le dépôt les sert : en développement, on voit le site avec compte.

Le compte est offert quand `FACTURX_COMPTE` vaut `1`, la règle du Studio (`compteActif`). Sans eux, les pages `cgu/` et `sous-traitance/` (et
leurs versions anglaises) ne sont pas publiées, et la publication échoue si une page publiée y mène
encore. La marque qui reste est retirée ; `README.md` n'est jamais publié. Le
[`Dockerfile`](../Dockerfile) publie dans `/app/publie`, que nginx sert. Une phrase qui ne vaut que
pour le compte, ajoutée sans marque, est ce que `scripts/publier-site.test.mjs` cherche (Supabase,
Cloudflare, Brevo, « Créer un compte », « avec ou sans compte »…) : le test échoue.

## Déployer sans Coolify (rsync)

### 1. Construire

```bash
pnpm install    # la première fois, ou après un `git pull`
pnpm site:dist
node scripts/publier-site.mjs dist/site    # les pages publiées (voir « Pages avec ou sans compte »)
```

`pnpm site:dist` enchaîne `pnpm build` (le SDK, dont dépend le bundle), `pnpm validator:fetch`
(runtime Saxon-JS et jeux de règles compressés, mis en cache après le premier appel),
`pnpm downloads:fetch` (le relevé des téléchargements npm, voir plus bas) et `pnpm site:build`
(bundle esbuild du validateur et exemples). Le contrôle `pnpm site:check`
(types, tests, bundle) fait partie de `pnpm check` et tourne en CI. La variable
`FACTURX_COMPTE` vaut pour les deux dernières commandes : le bundle du Studio et les pages publiées
doivent dire le même mode.

### 2. Envoyer

```bash
rsync -av --delete --exclude '.DS_Store' dist/site/ utilisateur@hote:/chemin/vers/www/
```

`--delete` retire du serveur les fichiers disparus localement, dont les anciens fragments de bundle,
qui portent une empreinte dans leur nom. Envoyer `dist/site/` et non `site/` : seules les pages
publiées disent le bon mode, et `README.md`, documentation de développement, n'y est pas.

### 3. Servir

Aucune configuration particulière n'est nécessaire : les jeux de règles sont servis pré-compressés
et le navigateur les décompresse lui-même, que le serveur ajoute ou non `Content-Encoding`. Reprendre
[`docker/nginx.conf`](../docker/nginx.conf), qui règle les deux points qui comptent : la redirection
de `/validateur` vers `/validateur/` (sans quoi les chemins relatifs de la page remontent d'un cran)
et la compression, qui fait passer le bundle d'environ 430 Ko à 195 Ko.

## La politique de sécurité du contenu (CSP)

Une session du Studio vit dans un cookie `HttpOnly`, qu'aucun script ne lit ; un script injecté dans une page pourrait pourtant appeler le serveur en son nom. Toutes les réponses de l'image portent donc un en-tête `Content-Security-Policy` : `default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, et `connect-src` limité au site et au bucket des PDF du compte (`FACTURX_S3_PUBLIC`), seule adresse extérieure. Les styles en ligne sont admis (`style-src 'unsafe-inline'`), les scripts jamais : ni en ligne, ni `eval` : Saxon-JS et le Studio tournent sans `unsafe-eval` ni `wasm-unsafe-eval`, ce qui s'est vérifié au navigateur (les trois schematrons rendent leur verdict). `blob:` et `data:` servent aux images, aux polices importées et à l'aperçu PDF du Studio, `frame-src` n'admet que `blob:`.

- **Le gabarit** est [`docker/csp.conf`](../docker/csp.conf), une ligne avec `${FACTURX_S3_PUBLIC}`. [`docker/ecrire-csp.sh`](../docker/ecrire-csp.sh) en tire `/etc/nginx/csp.conf` **à la construction de l'image**, ce qu'une variable lue au démarrage ne garantirait pas. Sans URL (image sans compte), `connect-src` se réduit à `'self'`. Une valeur qui n'est ni une origine ni une origine suivie du chemin d'un bucket (`https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/`) arrête la construction, comme une image avec `FACTURX_COMPTE=1` et sans elle.
- **nginx n'hérite pas des `add_header`** du niveau `server` dans une `location` qui en définit un. Chaque `location` de [`docker/nginx.conf`](../docker/nginx.conf) qui a un `Cache-Control` inclut donc `/etc/nginx/csp.conf` ; une nouvelle `location` à en-têtes propres doit faire de même. Le contrôle de CI (`.github/workflows/image.yml`) interroge un chemin par `location`.
- **`/stats/` n'a pas cette CSP** : le rapport de GoAccess repose sur des scripts en ligne. Il n'est pas une page du site, et son mot de passe le garde.
- **Aucun script en ligne dans les pages.** L'ancien `<script>` de l'en-tête, qui posait la classe `js` sur `<html>`, est dans `classe-js.js`, chargé sans `defer` à la même place pour que la classe soit posée avant le premier rendu. Un nouveau script va dans un fichier ; pas de `on…=` ni de `javascript:` non plus. La CI le vérifie dans le HTML servi.
- **Les pages sont revalidées à chaque visite** (`Cache-Control: no-cache` au niveau `server`, réponses 304 par `ETag`) : sans cela, un navigateur garderait des heures une page et sa CSP, et après un changement du bucket des PDF, un visiteur qui revient verrait son Studio refuser d'appeler le compte. Les `location` qui ont leur propre `Cache-Control` (polices, schémas, compteurs) gardent le leur. Hors de l'image (`rsync` vers un autre serveur), il faut le même en-tête sur les pages.

**Vérifier.** `curl -sI https://facturx.ibird.dev/studio/ | grep -i content-security-policy` doit montrer le bucket des PDF dans `connect-src` ; dans un navigateur, la console de l'accueil, du validateur et du Studio ne signale aucune violation. En dehors de l'image (rsync, voir plus haut), rien ne l'ajoute : reprendre la ligne de `docker/csp.conf` dans le serveur, l'URL substituée.

## Vérifier après déploiement

```bash
curl -sI https://facturx.ibird.dev/validateur | sed -n '1p;/[Ll]ocation/p'
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' https://facturx.ibird.dev/validateur/vendor/SaxonJS2.rt.js
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' https://facturx.ibird.dev/validateur/schemas/v1.4.0.04/EN16931-CII-validation.sef.json.gz
curl -s https://facturx.ibird.dev/npm-downloads.json
curl -s -o /dev/null -w '%{http_code}\n' https://facturx.ibird.dev/validateur/compteur/controle
```

La première commande doit renvoyer une redirection 301 vers `/validateur/`, la dernière un `204`
— et cet appel-là compte pour un contrôle dans le rapport, comme n'importe quel autre.

Puis, dans un navigateur : ouvrir `/validateur/`, cliquer « essayer une facture conforme » et
attendre le verdict « Conforme aux quatre jeux de règles du profil EN 16931 ». Cela exerce d'un
coup le bundle, le runtime XSLT, les trois jeux de règles du profil et la base de codes.

## Ce qui est versionné, ce qui ne l'est pas

Versionnés : les pages (`index.html`, `validateur/index.html`, `studio/index.html`, les trois textes juridiques `cgu/`, `confidentialite/` et `sous-traitance/`, et leurs versions `en/`), les styles, `app.js` de la page d'accueil, `classe-js.js` (la classe `js`, partagée par les pages d'accueil et de validateur), les polices Geist (licence SIL OFL) et le favicon. Les sources du validateur et du Studio sont dans `site-src/`, hors du dossier déployé.

Générés (ignorés par git, à reconstruire avant chaque déploiement) : `npm-downloads.json`, `studio/app.js`, ses fragments et `studio/polices/`, `validateur/app.js` et ses fragments, `validateur/vendor/` (runtime Saxon-JS et sa licence), `validateur/schemas/<version France_RFE>/` (schematrons compilés et bases de codes, dans un dossier qui change de nom à chaque version, puisque nginx les garde un an en cache) et `validateur/exemples/` — dont `facture-exemple.pdf` et `facture-exemple-non-conforme.pdf`, deux PDF/A-3 Factur-X produits par le SDK à chaque construction (`scripts/example-invoice.mjs`, testés dans `pnpm site:check`).

## Le nombre de téléchargements npm

La page d'accueil affiche les téléchargements du paquet sur 30 jours. Le chiffre est relevé
**pendant la construction** par `pnpm downloads:fetch`
([`scripts/fetch-npm-downloads.mjs`](../scripts/fetch-npm-downloads.mjs)), qui interroge l'API
publique de npm et écrit `site/npm-downloads.json` ; la page le lit ensuite depuis son propre
domaine.

C'est tout l'intérêt du détour : **le visiteur ne contacte pas npm**. Un appel depuis son
navigateur livrerait son adresse à un tiers sur toutes les visites, et la promesse « pas de tiers,
donc pas de bandeau de consentement » tomberait pour un chiffre d'agrément. Le site continue de ne
rien charger depuis ailleurs — les polices non plus ne viennent pas d'un CDN.

Contrepartie : le chiffre date du dernier déploiement. Il est donc affiché **avec la fin de la
période mesurée**, prise dans le relevé lui-même : figé, il reste daté plutôt que faux.

Rien ne dépend de lui : API injoignable, réponse inattendue, JavaScript coupé, fichier absent — le
cas normal en développement, puisqu'il n'est pas versionné. La case disparaît, et les quatre autres
chiffres reprennent toute la largeur sans laisser de trou. Une API indisponible n'arrête pas non
plus la construction, contrairement aux jeux de règles, qui eux sont indispensables. La lecture de la
réponse est testée par `pnpm site:check`
([`scripts/fetch-npm-downloads.test.mjs`](../scripts/fetch-npm-downloads.test.mjs)) : un relevé
douteux est refusé plutôt qu'affiché — mieux vaut pas de chiffre qu'un chiffre inventé.

## À tenir à jour

Les chiffres de la page d'accueil (tests, règles BR-FR, fichiers tiers, version npm) sont écrits en dur dans les deux pages, `index.html` et `en/index.html` ; les mettre à jour à chaque release. Seul celui des téléchargements se relève tout seul, à chaque construction.

Le JavaScript de la page d'accueil est optionnel : sans lui, tout le contenu reste lisible. Le validateur, lui, a besoin de JavaScript pour lire le fichier et faire tourner les schematrons ; la page le dit dans un `<noscript>`. `prefers-reduced-motion` désactive les animations partout.
