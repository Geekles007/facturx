# Le compte en production

Le guide d'exploitation du compte du Studio : installer, vérifier, déployer, sauvegarder et restaurer le serveur `serveur/` et sa base sur Coolify, et la bascule qui y a amené les comptes (12).

Depuis la bascule du 16 décembre 2026 (D79, spec `docs/superpowers/specs/2026-12-14-sortie-de-supabase-design.md`), le compte tourne sur :

- **Coolify**, chez Hetzner, en Allemagne, dans l'UE : une base **Postgres 17** (3), jamais exposée sur Internet, et l'application **`serveur`** (Node 22, Hono, Better Auth ; 5), que le proxy de Coolify (Traefik) sert sous `https://facturxsdk.com/serveur/`, sur l'origine du site. Le site lui-même est une autre application du même Coolify (`site/README.md`) ;
- **Cloudflare R2**, en juridiction UE (D80) : les buckets privés `facturx-factures` et `facturx-fichiers` (4), et celui des sauvegardes (9) ;
- **Brevo** : les e-mails du compte et les relances (2).

*Historique.* Du 8 novembre 2026 à la bascule, le compte tournait sur un projet Supabase (D75). Ce guide le décrivait alors : sa version d'avant la bascule se lit dans l'historique du dépôt (commit `f1725be`). La section 12 et l'annexe sont datées : elles disent ce qui a été fait, et comment.

Conventions : le site est `https://facturxsdk.com` ; le domaine d'envoi des e-mails est `ibird.dev` (2) ; `<hote-db>` est l'adresse interne de la base (3). Les commandes se lancent depuis la racine du dépôt, sauf celles qui disent se lancer dans un terminal de Coolify.

**Le dépôt est public, et les journaux de ses Actions aussi.** Aucun secret ne s'écrit dans un fichier du dépôt, une issue, une commande partagée ou un journal. Les mots de passe des rôles, le secret des sessions et les clés vont du gestionnaire de mots de passe aux variables de Coolify (cases *Is Secret* / cadenas), ou à une commande par `read -rs` : jamais en argument visible, jamais dans un `echo`. Le workflow `serveur.yml` n'en emploie aucun : il ne connaît que les mots de passe de la pile locale.

## Les secrets et réglages, en un coup d'œil

| Où | Quoi | Section |
|---|---|---|
| Base Postgres (terminal de Coolify) | les rôles `facturx_proprietaire` et `facturx_serveur`, leurs mots de passe posés par `\password` | 3 |
| Application `serveur`, service `migrer` | `DATABASE_URL_PROPRIETAIRE` | 5 |
| Application `serveur`, service `serveur` | `DATABASE_URL`, `FACTURX_ORIGINE`, `FACTURX_SECRET_AUTH`, `S3_*`, `BREVO_API_KEY`, `COMPTE_EXPEDITEUR`, `RELANCES_EXPEDITEUR` ; `FACTURX_INSCRIPTIONS` (`0` jusqu'à la réouverture, 12.4, 7) ; `FACTURX_OPERATEURS` (facultatif, le back-office) ; `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` (facultatives, ensemble : la connexion avec Google, 8sexies) ; jamais `FACTURX_TESTS` | 5, 8quinquies, 8sexies |
| Application `serveur`, tâche planifiée | `purge`, `node dist/purger-cli.js`, `17 3 * * *` | 5 |
| Application de sauvegarde | `SAUVEGARDE_DB_URL`, `S3_*`, `SAUVEGARDE_S3_*`, `AGE_RECIPIENT` ; tâche `sauvegarde`, non planifiée tant que D77 tient | 9 |
| Application du site (variables de construction) | `FACTURX_COMPTE=1`, `FACTURX_S3_PUBLIC` | 7 |
| Cloudflare R2 | le jeton `facturx-serveur` (deux buckets) et celui des sauvegardes ; le CORS de `facturx-factures` | 4, 9 |
| Brevo | la clé d'API ; le suivi des clics désactivé | 2 |
| Hors de tout serveur | la clé privée age, dans le gestionnaire de mots de passe et en copie hors ligne | 9 |

Aucun secret GitHub n'est nécessaire au compte : Coolify construit les images depuis le dépôt public.

## 1. Les outils de la machine

- **Docker**, pour la pile locale (`docker compose up -d --wait` : Postgres 17 et pgTAP, MinIO, Mailpit) et les essais de sauvegarde (`pnpm sauvegarde:test`).
- **age** (`brew install age`), pour la paire de clés des sauvegardes (9) ; **rclone** ou l'**AWS CLI** pour lire un bucket R2 depuis la machine ; **psql** et **jq**.
- **gh**, connecté au dépôt (`gh auth status`).

Le reste se fait dans les terminaux de Coolify (la base, le conteneur `serveur`, l'application de sauvegarde), où les outils sont dans les images.

## 2. Brevo et le domaine d'envoi

Brevo envoie les e-mails du compte (confirmation, mot de passe oublié, changement d'adresse) et les relances, les uns et les autres par son API, depuis le serveur (`serveur/src/auth/courriels.ts`, `serveur/src/routes/brevo.ts`). Les deux partent de `ibird.dev`, le domaine de l'éditeur, authentifié par DKIM et DMARC **avant le premier envoi** (spec § 15) : `compte@ibird.dev` pour les e-mails de compte, `relances@ibird.dev` pour les relances.

Ce domaine est aussi celui du courrier de l'éditeur (`hello@ibird.dev`, reçu par le serveur de messagerie de Hetzner) : la réputation des relances et celle de ce courrier n'en font qu'une. Les plafonds des relances (une relance par facture tous les 3 jours, 20 par jour) la protègent. Un sous-domaine réservé aux envois les séparerait, au prix d'adresses d'expédition qui ne reçoivent rien.

1. Créer le compte sur brevo.com (palier gratuit : 300 e-mails par jour à l'inscription, à vérifier sur la grille du moment ; le plafond est commun aux e-mails de compte et aux relances).
2. *Senders, Domains & Dedicated IPs → Domains → Add a domain* : `ibird.dev`. Brevo affiche les enregistrements à poser (2.1) ; les copier **exactement**.
3. Une fois les enregistrements posés et propagés, *Authenticate this domain* : toutes les lignes doivent passer au vert.
4. Chez Hetzner, créer `compte@ibird.dev` et `relances@ibird.dev` comme redirections vers une boîte lue (`hello@ibird.dev`) : elles reçoivent le code si Brevo veut valider une adresse, et la réponse d'un destinataire dont le logiciel ignorerait le `Reply-To`.
5. *Senders → Add a sender* : `relances@ibird.dev` (nom : `facturx` ; chaque relance le remplace par « *Nom de l'entreprise* via facturx ») et `compte@ibird.dev` (nom : `facturx`).
6. *SMTP & API → API Keys → Generate a new API key*, nommée `facturx-relances` : c'est `BREVO_API_KEY` (5). Une clé d'API commence par `xkeysib-` ; une clé SMTP (`xsmtpsib-…`) ne vaut pas pour l'API, qui la refuse (401). Le serveur n'emploie pas le SMTP de Brevo.
7. Vérifier, dans les réglages des e-mails transactionnels de Brevo, que **le suivi des clics et des ouvertures est désactivé**. Avec lui, Brevo réécrit chaque lien d'un e-mail pour le compter : le lien de confirmation passerait par un serveur de Brevo, et le service de suivi qui l'ouvre (une messagerie, un antivirus) peut consommer ce lien à usage unique avant vous, si bien que la confirmation échoue. Il ajouterait aussi un pixel d'ouverture à des e-mails qui n'en portent aucun (D76). Les vérifications (6) le contrôlent : le lien du bouton doit commencer par `https://facturxsdk.com/studio/#`.
8. *Security → Authorised IPs* : le blocage des adresses IP inconnues est **désactivé** depuis le 9 novembre 2026 (l'ancienne installation n'avait pas d'adresse de sortie fixe). Le serveur de Coolify en a une : le blocage peut être réactivé, avec cette seule adresse autorisée, mais un changement de serveur ou d'adresse coupera alors tous les e-mails jusqu'à ce qu'on la mette à jour. Avec le blocage et une adresse absente de la liste, Brevo refuse chaque envoi (401), quelle que soit la clé : le Studio dit « Le service d'envoi a refusé l'e-mail », et le journal du conteneur `serveur` porte le statut 401 de Brevo.

   Pour savoir, devant un 401, si c'est la clé ou l'adresse : tester la clé depuis sa machine. La commande la lit sans l'afficher et ne montre que le motif de Brevo (« unrecognised IP address » : le blocage est encore actif ; « Key not found » : la clé n'est pas la bonne) :

   ```sh
   read -rs K && curl -s -H "api-key: $K" https://api.brevo.com/v3/account | jq -r '.message // "clé valide"'; unset K
   ```

   La clé se colle à l'invite, **jamais dans la ligne de commande** : elle resterait dans l'historique du shell (`~/.zsh_history`). Si c'est arrivé, la tenir pour exposée : en générer une nouvelle, supprimer l'ancienne chez Brevo, reposer `BREVO_API_KEY` (5), puis effacer la ligne de l'historique, le terminal fautif fermé : `LC_ALL=C sed -i '' '/xkeysib-/d' ~/.zsh_history`.

### 2.1 Les enregistrements DNS

Dans la zone `ibird.dev`, chez Hetzner. Les noms s'y écrivent sans le domaine (`@` pour `ibird.dev` lui-même, `brevo1._domainkey`, `_dmarc`), et une cible CNAME complète finit par un point, sans quoi la zone y ajoute `.ibird.dev`. Les valeurs exactes sont celles que Brevo affiche ; le tableau en donne la forme.

| Type | Nom | Valeur | Rôle |
|---|---|---|---|
| TXT | `@` | `brevo-code:<code donné par Brevo>` | prouve à Brevo que le domaine est à vous |
| TXT | `@` | le SPF existant, `v=spf1 +a +mx ?all`, auquel ajouter `include:spf.brevo.com` **si Brevo le demande** : `v=spf1 +a +mx include:spf.brevo.com ?all` | **SPF** : les serveurs autorisés à envoyer pour ce domaine. Un seul enregistrement SPF par nom : on complète celui qui existe, on n'en crée pas un second |
| CNAME | `brevo1._domainkey`, `brevo2._domainkey` | ceux de Brevo | **DKIM** : la signature des e-mails |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:<adresse des rapports>` (Brevo propose la sienne) | **DMARC** : la politique, et les rapports d'envoi |

DMARC vaut pour tout le courrier de `ibird.dev`, celui de `hello@` compris. Commencer à `p=none`, qui ne bloque rien. Ne passer à `p=quarantine` qu'après deux à quatre semaines de rapports propres **pour les deux expéditeurs** : Brevo, qui passe par sa signature DKIM, et le serveur de messagerie de Hetzner, qui ne passe que si le SPF couvre son serveur d'envoi. Sinon, le courrier de `hello@` finirait en spam.

Ce qu'on doit voir, une fois propagé :

```sh
dig +short TXT ibird.dev                      # brevo-code:…  et  "v=spf1 …"
dig +short CNAME brevo1._domainkey.ibird.dev  # la cible donnée par Brevo
dig +short TXT _dmarc.ibird.dev               # "v=DMARC1; p=none; …"
```

## 3. La base Postgres

1. Coolify, dans le projet et l'environnement du site : *+ New → Databases → PostgreSQL*, version **17**, base initiale `facturx`. **Ne pas cocher *Make it publicly available*** : la base n'a aucun port publié, seul le réseau privé de Coolify la joint. Son adresse interne (*Internal URL*, un hôte comme `<uuid>:5432`) sert ci-dessous ; c'est `<hote-db>`.
2. Vérifier que Postgres ne journalise pas les commandes de définition, qui contiendraient les mots de passe des rôles : dans le terminal de la base (*Terminal*), `psql -U postgres -d facturx -Atc 'show log_statement'` doit répondre `none` (ni `ddl`, ni `all`).
3. **Les rôles, une fois, à la main, par le superutilisateur** (`serveur/sql/roles.sql` : `facturx_proprietaire`, `facturx_utilisateur`, `facturx_systeme`, `facturx_serveur`). Tirer deux mots de passe (`openssl rand -hex 24`, sur le poste) et les ranger dans le gestionnaire de mots de passe. Dans le terminal de la base, copier le fichier (il ne contient aucun secret), le jouer **sans** mot de passe, puis poser chacun par `\password`, qui le demande sans l'afficher et n'envoie au serveur que son empreinte SCRAM (rien dans la ligne de commande, les journaux de Postgres ni `pg_stat_activity`) :

   ```sh
   cat >/tmp/roles.sql            # coller serveur/sql/roles.sql, puis Ctrl-D
   psql -X -U postgres -d facturx -v ON_ERROR_STOP=1 -f /tmp/roles.sql && rm /tmp/roles.sql
   psql -X -U postgres -d facturx
   ```

   puis, dans `psql`, en collant chaque mot de passe à sa demande (deux fois) :

   ```
   \password facturx_proprietaire
   \password facturx_serveur
   \q
   ```

   Ce qu'on doit voir : aucune erreur (deux `NOTICE` au plus, quand le fichier est rejoué). Le fichier se rejoue sans dommage et laisse les mots de passe tels qu'ils sont.

## 4. Les buckets Cloudflare R2

*Depuis le 14 décembre 2026 (D80), les fichiers sont chez Cloudflare R2, en juridiction UE, et non plus chez Scaleway (D79). Les étapes ci-dessous ont été faites et vérifiées ce jour-là ; elles restent ici pour les refaire.*

1. *R2 Object Storage → Create bucket* : `facturx-factures`, puis `facturx-fichiers`. Pour chacun, *Location* → **Specify jurisdiction → European Union** (le choix ne se modifie plus ensuite : un bucket hors juridiction se recrée), classe de stockage **Standard**. Dans *Settings* : accès public désactivé, **pas d'URL `r2.dev`**, **aucun domaine**. Les buckets en juridiction UE ne répondent **que** sur l'adresse `https://<id-compte>.eu.r2.cloudflarestorage.com` (avec `.eu.`), où `<id-compte>` est l'ID du compte Cloudflare (*R2 → Overview*, ou la page du bucket) ; l'adresse sans `.eu.` ne les connaît pas. Le bucket des sauvegardes est à part, avec son propre jeton (9).
2. **Le jeton** : *R2 → Manage R2 API Tokens → Create Account API token*, nom `facturx-serveur`, permission **Object Read & Write**, portée *Apply to specific buckets only* : `facturx-factures` et `facturx-fichiers` (la portée d'un jeton n'a pas de réglage de juridiction : on coche les deux buckets marqués EU). Cloudflare n'affiche qu'une fois l'**Access Key ID** (32 caractères) et le **Secret Access Key** (64) : ce sont `S3_CLE` et `S3_SECRET` (5), à mettre aussitôt dans le gestionnaire de mots de passe. Ce n'est pas le jeton des sauvegardes. Ce jeton ne règle ni le CORS ni rien d'autre du bucket : il ne lit et n'écrit que des objets.
3. **Le CORS de `facturx-factures`.** Le Studio lit les PDF émis par des URL que le serveur signe pour 60 s, depuis le navigateur : `https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/<entreprise>/<facture>.pdf?X-Amz-…` (adressage par chemin, `forcePathStyle` de `serveur/src/stockage.ts`, que R2 accepte). Sans CORS, le navigateur refuse la réponse. Le jeton de 2 ne peut pas le poser (il faudrait un jeton *Admin Read & Write*) : il se pose dans le tableau de bord, *facturx-factures → Settings → CORS Policy → Add CORS policy*, en JSON :

   ```json
   [
     {
       "AllowedOrigins": ["https://facturxsdk.com"],
       "AllowedMethods": ["GET"],
       "ExposeHeaders": ["Content-Length", "Content-Type", "ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   Lecture seule, pour l'origine du site seule. `facturx-fichiers` n'a pas de CORS : le Studio n'y accède que par le serveur. En local, MinIO n'applique pas de règle par bucket (`PutBucketCors` n'existe pas dans sa version libre) : il répond à toute origine (`MINIO_API_CORS_ALLOW_ORIGIN`, `*` par défaut) ; les tests de Node n'ont de toute façon ni CORS ni CSP.
4. **Les comportements dont le serveur dépend, vérifiés chez R2 le 14 décembre 2026** avec le module `serveur/src/stockage.ts` lui-même, sur les deux buckets : dépôt, doublon refusé, remplacement, relecture, liste, `DeleteObjects`, URL signée (200, puis 403 au-delà de 60 s) et CORS. À refaire si le jeton, les buckets ou le SDK changent, avec la clé du jeton de 2 :

   ```sh
   read -r AWS_ACCESS_KEY_ID && read -rs AWS_SECRET_ACCESS_KEY && export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
   export AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
   r2() { aws --endpoint-url https://<id-compte>.eu.r2.cloudflarestorage.com --region auto "$@"; }
   ```

   - **L'écriture conditionnelle.** Le serveur dépose un PDF avec `If-None-Match: *` et attend **412** quand le chemin existe déjà (`StockageExiste`, `EXISTE`). `printf x >x.txt`, puis deux fois `r2 s3api put-object --bucket facturx-factures --key essai/x.txt --body x.txt --if-none-match '*'` : la seconde doit échouer en `PreconditionFailed` (412). Un **409** (`ConditionalRequestConflict`) ou une seconde écriture acceptée veulent dire que `serveur/src/stockage.ts` ne reconnaît pas le doublon : à corriger avant d'y mettre des données.
   - **L'URL signée et le CORS.** `url=$(r2 s3 presign s3://facturx-factures/essai/x.txt --expires-in 60)`, puis `curl -s -o /dev/null -w '%{http_code}\n' -D - -H 'Origin: https://facturxsdk.com' "$url"` : `200` et un en-tête `Access-Control-Allow-Origin: https://facturxsdk.com` ; la même requête avec `-H 'Origin: https://exemple.org'` : pas d'en-tête `Access-Control-Allow-Origin`. Plus d'une minute après : `403`.
   - **Les sommes de contrôle.** Le SDK n'envoie que celles que l'opération exige (`requestChecksumCalculation: 'WHEN_REQUIRED'`) ; `DeleteObjects` en exige une. `r2 s3api delete-objects --bucket facturx-factures --delete '{"Objects":[{"Key":"essai/x.txt"}]}'` doit réussir, et `r2 s3 ls s3://facturx-factures --recursive` ne plus rien lister.

## 5. L'application `serveur` sur Coolify

Une ressource **Docker Compose**, décrite par [`serveur/coolify.compose.yml`](../serveur/coolify.compose.yml) : deux services de la même image (`serveur/Dockerfile`).

- **`migrer`** lance `node dist/migrer-cli.js` (les migrations de `serveur/migrations/`, en `facturx_proprietaire`), puis s'arrête (`restart: "no"`). **C'est le seul service qui reçoit `DATABASE_URL_PROPRIETAIRE`** : le processus exposé à Internet ne détient jamais l'URL qui change le schéma.
- **`serveur`** (`node dist/index.js`) ne démarre que si `migrer` a réussi (`depends_on`, `service_completed_successfully`) : une migration en échec arrête le déploiement, et l'ancien conteneur reste en service.

**Jusqu'à la bascule du 16 décembre 2026 (12), l'application `serveur` se déploie depuis la branche `sortie-de-supabase`** : `main` n'a pas `serveur/` avant la fusion du jour J (12.4, 6). Fusionner plus tôt ne se fait pas : Coolify redéploierait aussitôt le site depuis `main`, avec le Studio sans Supabase (le compte ne marcherait plus) et les pages légales encore porteuses de marqueurs `[[…]]`. Après la fusion, changer la branche de l'application `serveur` pour `main` (*Configuration → Source*) et redéployer : le même code.

Pas de *Pre-deployment command* : Coolify la lance par `docker exec` dans le conteneur **déjà en service**, c'est-à-dire avec l'ancienne image (les migrations d'une version n'arriveraient qu'au déploiement suivant), et ne lance rien au premier déploiement, faute de conteneur.

1. *+ New → Docker Compose* (source : le dépôt `facturx`, branche `main` ; **avant la bascule, la branche `sortie-de-supabase`**, voir ci-dessous), *Base Directory* `/serveur`, *Docker Compose Location* `/coolify.compose.yml`. Coolify lance Docker Compose depuis le *Base Directory*, et les chemins du fichier sont relatifs à son dossier (`context: ..`, la racine du dépôt) : avec *Base Directory* `/`, le déploiement échoue (« The build context ".." of service "migrer" is outside the repository »). Même projet et même environnement que la base ; cocher *Connect to Predefined Network*, pour que les services joignent la base et que Traefik joigne `serveur`.
2. **Aucun port publié** : le fichier n'a que `expose: 3000`. Dans Coolify, ne rien ajouter en *Ports Mappings*. Le conteneur n'est joint que par le proxy de Coolify (Traefik).
3. **Le routage : Traefik envoie `/serveur/*` directement au conteneur `serveur`**, sans passer par le nginx du site. C'est le plus simple : un seul saut, Traefik pose lui-même l'adresse du client (`X-Real-Ip`, ci-dessous), et l'image du site n'a pas à connaître le nom interne du serveur. Le nginx du site répond 404 sur `/serveur/`, sans journal (`docker/nginx.conf`) : une requête qui y arriverait signale un routage cassé. Les étiquettes Traefik sont dans le fichier Compose (routeur `facturx-serveur`, règle ``Host(`facturxsdk.com`) && PathPrefix(`/serveur/`)``, point d'entrée `https`, `certresolver=letsencrypt`, priorité 100, port 3000) : ne pas poser de domaine sur le service dans Coolify, qui ajouterait les siennes. **Aucun middleware `stripprefix`** : le serveur attend le chemin entier, `/serveur/…`. Vérifier, au premier déploiement, que le point d'entrée et le résolveur de certificats portent ces noms dans la configuration du proxy (*Servers → Proxy*) ; le routeur `http` du site redirige déjà vers `https`.
4. **L'adresse du client.** Les limites de débit de Better Auth (connexion, inscription, mots de passe) ont pour clé l'adresse lue dans `X-Real-Ip`, et dans rien d'autre (`serveur/src/auth/index.ts`). Traefik écrase cet en-tête avec l'adresse de la connexion **tant que le client n'est pas dans ses `forwardedHeaders.trustedIPs`** : dans la configuration du proxy (*Servers → Proxy*), aucune option `--entrypoints.<nom>.forwardedHeaders.insecure=true`, ni `forwardedHeaders.trustedIPs` sur les points d'entrée `http` et `https`. Sans cela, un client choisirait sa clé (une adresse par essai) et contournerait les limites. Le serveur, lui, prend l'en-tête qu'il reçoit : ce que `serveur/test/auth.test.ts` éprouve (« les limites de débit sont tenues en base » : un `X-Forwarded-For` ajouté ne change pas la clé). **Si un CDN est un jour placé devant le site** (Cloudflare…), Traefik verrait l'adresse du CDN : tous les clients d'un même nœud partageraient un compteur. Il faudra alors revoir l'en-tête (l'adresse du client que pose le CDN) et les `trustedIPs` de Traefik.
5. *Health check* : l'image porte un `HEALTHCHECK` sur `/serveur/sante` (port 3000). Le service `migrer` s'arrête après son travail : si Coolify le compte comme en panne, ajouter `exclude_from_hc: true` à ce service, dans l'éditeur de Compose de Coolify (une clé propre à Coolify, que `docker compose` refuserait dans le fichier du dépôt).
6. **Les variables d'environnement.** Le fichier Compose n'a que des références `${…}` : Coolify les liste dans *Environment Variables*, où l'on pose les valeurs (marquées secrètes ; jamais *Build Variable*). Chaque variable ne va qu'au service qui la cite ; une variable vide arrête le déploiement (`:?`).

   | Nom | Service | Valeur |
   |---|---|---|
   | `DATABASE_URL_PROPRIETAIRE` | `migrer` seul | `postgres://facturx_proprietaire:<mot de passe>@<hote-db>/facturx` |
   | `DATABASE_URL` | `serveur` | `postgres://facturx_serveur:<mot de passe>@<hote-db>/facturx` |
   | `FACTURX_ORIGINE` | `serveur` | `https://facturxsdk.com` |
   | `FACTURX_SECRET_AUTH` | `serveur` | `openssl rand -hex 32` (64 caractères) ; le changer ferme toutes les sessions |
   | `S3_ENDPOINT` | `serveur` | `https://<id-compte>.eu.r2.cloudflarestorage.com`, l'adresse de la juridiction UE (4, 1) ; les URL signées sont `<S3_ENDPOINT>/<bucket>/…` (`FACTURX_S3_PUBLIC` du site, 7) |
   | `S3_REGION` | `serveur` | `auto` |
   | `S3_CLE`, `S3_SECRET` | `serveur` | la clé du jeton R2 (4) : Access Key ID et Secret Access Key |
   | `S3_BUCKET_FACTURES`, `S3_BUCKET_FICHIERS` | `serveur` | `facturx-factures`, `facturx-fichiers` |
   | `BREVO_API_KEY` | `serveur` | la clé de l'API Brevo (2, 6) ; **jamais `simule`** |
   | `COMPTE_EXPEDITEUR` | `serveur` | `compte@ibird.dev` |
   | `RELANCES_EXPEDITEUR` | `serveur` | `relances@ibird.dev` |
   | `FACTURX_INSCRIPTIONS` | `serveur` | `0` (ou absente : le fichier la met à `0`) jusqu'à la réouverture (12.4, 7), puis `1`. Ouverte un moment pour les vérifications de 6 et le compte de test du jour J (12.4, 4 et 5) |
   | `FACTURX_OPERATEURS` | `serveur` | facultatif : les identifiants de compte (`utilisateurs.id`) des opérateurs du back-office, séparés par des virgules ; absente ou vide, la page n’existe pour personne (8quinquies) |

   `FACTURX_TESTS` n'existe pas dans le fichier : rien ne peut l'activer en production. **Les inscriptions sont fermées par défaut** : le serveur est joignable publiquement dès son premier déploiement, des semaines avant la bascule, et un compte créé alors serait dans la cible du transfert (qui la refuserait) ou perdu au vidage du jour J. Tant que `FACTURX_INSCRIPTIONS` ne vaut pas `1`, `POST /serveur/auth/sign-up/email` répond `403` `{"code":"INSCRIPTIONS_FERMEES",…}` et le Studio dit « Les inscriptions sont fermées pour le moment. » ; la connexion des comptes existants n'en dépend pas. Changer la valeur demande de redéployer l'application `serveur` (*Redeploy*).
7. Ce qu'on doit voir à chaque déploiement : dans les journaux de `migrer`, `migration appliquée : 0001_socle.sql`, `… 0002_…` (au premier ; ensuite `aucune migration à appliquer`, ou les seules nouvelles), puis, dans ceux de `serveur`, `{"serveur":"demarre","port":3000}`. Une migration déjà appliquée et modifiée depuis arrête le déploiement (`MIGRATION_MODIFIEE`) : une migration publiée ne se corrige que par une nouvelle. `.github/workflows/serveur.yml` vérifie le fichier Compose à chaque push : l'URL du propriétaire dans `migrer` seul, aucun port publié, l'ordre `migrer` puis `serveur`.
8. **La purge de nuit** : *Scheduled Tasks → + Add*, nom `purge`, commande `node dist/purger-cli.js`, fréquence `17 3 * * *`, conteneur **`serveur`** (elle prend ses variables, et ne touche pas au schéma). **À la création, la laisser désactivée** (*Enabled* décoché) : elle ne s'active qu'à la réouverture (12.4, 7). Avant, la base est vide ou en cours de transfert, et une passe compterait un échec (disjoncteur) ou balaierait des PDF que le transfert vient de déposer. Pour un essai, la lancer à la main dans le terminal du conteneur `serveur` (`node dist/purger-cli.js`). Les tâches suivent le fuseau du serveur Coolify (*Servers → General → Timezone*), qui reste en **UTC** : ce réglage vaut pour toutes les applications du serveur, et le changer décalerait leurs tâches et leurs sauvegardes. La purge part donc à 3 h 17 UTC (4 h 17 à Paris en hiver, 5 h 17 en été) ; l'heure exacte importe peu, seul compte l'ordre avec la sauvegarde (9). Créée par l'API le 14 décembre 2026, désactivée. Elle efface aussi les limites de débit de plus d'un jour (`limites_debit`, dont la clé porte l'adresse IP). Elle efface enfin les sessions et vérifications de Better Auth expirées (`expire_le < now()` ; une session dure au plus 60 jours sans visite). Elle écrit une ligne de bilan (`{"comptes":…,"orphelins":…,"suspects":…,"echecs":…}`) et sort en 1 si une étape a échoué, ou si la base n'a aucune entreprise (disjoncteur : aucun fichier n'est alors balayé) ; Coolify marque l'exécution en échec et le notifie.

   **Après toute restauration de la base, suspendre la tâche `purge` jusqu'à ce que la restauration soit vérifiée.** La purge efface les PDF du bucket qu'aucune facture ne cite, entre 1 et 7 jours d'âge : une base restaurée d'une sauvegarde de la veille ne cite pas les factures émises depuis, et la nuit suivante effacerait leurs PDF.

## 6. Vérifications du serveur

- `curl -s https://facturxsdk.com/serveur/sante` → `{"base":"ok"}` (200).
- `curl -s https://facturxsdk.com/serveur/nimporte` → `{"code":"INTROUVABLE",…}` en JSON : c'est le serveur qui répond, pas le nginx du site.
- `curl -s -o /dev/null -w '%{http_code}\n' 'https://facturxsdk.com/serveur/auth/verify-email?token=x'` → `404` : aucune route ne prend de jeton dans l'adresse (les liens des courriels le portent dans le fragment, que le Studio poste à `/serveur/auth/verifier`).
- **Traefik écrase `X-Real-Ip`** : quatre connexions refusées avec un en-tête forgé, `for i in 1 2 3 4; do curl -s -o /dev/null -w '%{http_code} ' -H 'Origin: https://facturxsdk.com' -H 'Content-Type: application/json' -H 'X-Real-Ip: 203.0.113.77' -d '{"email":"personne@exemple.fr","password":"mauvais-mdp"}' https://facturxsdk.com/serveur/auth/sign-in/email; done` (la quatrième répond 429), puis, dans le terminal de la base, `psql -U postgres -d facturx -Atc "select count(*) from limites_debit where cle like '203.0.113.77|%'"` → `0`. Un `1` veut dire que Traefik laisse passer l'en-tête du client (5, 4) : à corriger avant d'ouvrir.
- **Les inscriptions fermées** : `curl -s -w ' %{http_code}\n' -H 'Origin: https://facturxsdk.com' -H 'Content-Type: application/json' -d '{"email":"personne@exemple.invalid","password":"essai-ferme-1","name":"","cgu_version":"2026-11"}' https://facturxsdk.com/serveur/auth/sign-up/email` → `{"code":"INSCRIPTIONS_FERMEES",…} 403`. Pour les vérifications qui suivent, qui créent un compte d'essai, ouvrir les inscriptions le temps de l'essai (`FACTURX_INSCRIPTIONS=1`, *Redeploy*), puis les refermer (`0`, *Redeploy*) et relancer ce `curl` : `403`.
- Le lendemain : l'exécution de `purge` dans *Scheduled Tasks*, au statut réussi.
- **Les e-mails du compte (D76)**, avec un **compte d'essai** (une adresse que vous lisez, par exemple un alias `+essai`), à supprimer ensuite (ci-dessous) :
  - *Créer un compte gratuit*, CGU acceptées : l'e-mail de confirmation arrive de `compte@ibird.dev`, ses en-têtes disent `spf=pass`, `dkim=pass` et `dmarc=pass` (Gmail : *Afficher l'original*) ; son objet est « Confirmez votre adresse e-mail » et son bouton « Confirmer mon adresse ». L'ouvrir dans Gmail sur le web et sur mobile, en mode clair puis sombre : le texte reste lisible, rien n'est à charger ;
  - le lien du bouton, copié sans être suivi, **commence par `https://facturxsdk.com/studio/#`** : le jeton est dans le fragment, et Brevo n'a pas réécrit le lien (2, 7). Le suivre : le Studio confirme l'adresse et ouvre la session ;
  - une seconde inscription depuis `/en/studio/` (un autre alias) reçoit l'e-mail en anglais (« Confirm your email address »). Le mot de passe oublié part dans la langue enregistrée du compte, pas dans celle de la page qui le demande (D79).
- **Émission et relance**, avec le même compte : renseigner l'entreprise (avec un SIREN : la relance l'exige), puis une facture dont l'acheteur a pour adresse de contact la vôtre, **datée d'il y a quelques jours (de cette année) et échue d'hier**. *Émettre* : la facture prend son numéro, son PDF s'ouvre (URL signée chez R2, sans violation de CSP ni erreur CORS dans la console). *Relancer*, destinataire votre adresse : l'e-mail arrive de « *Nom de l'entreprise* via facturx » `<relances@ibird.dev>`, avec le PDF joint ; y répondre écrit à l'adresse du compte (`Reply-To`). Dans l'e-mail, dans l'ordre : le nom de l'entreprise en tête, l'encadré (numéro, reste dû, échéance), le texte relu, « *numéro*.pdf est joint à cet e-mail. », puis, hors de la carte, « Envoyé par *Entreprise* avec facturx. Pour lui écrire, répondez à cet e-mail. »
- **Supprimer le compte d'essai** : dans le Studio, *Entreprise → Supprimer le compte*. Pour ne pas attendre 30 jours, comme pour les comptes d'essai du 9 novembre 2026 : dans le terminal de la base, avancer la demande de 31 jours, puis lancer la purge (*Scheduled Tasks → purge → Execute Now*, ou, tant que la tâche est désactivée, `node dist/purger-cli.js` dans le terminal du conteneur `serveur`) :

  ```sh
  psql -X -U postgres -d facturx -v ON_ERROR_STOP=1 -v adresse='<adresse du compte d essai>' <<'SQL'
  update public.entreprises set suppression_demandee_le = now() - interval '31 days'
   where suppression_demandee_le is not null
     and id in (select m.entreprise_id from public.membres m
                  join public.utilisateurs u on u.id = m.user_id where u.email = lower(:'adresse'));
  SQL
  ```

  Ce qu'on doit voir : `UPDATE 1`, puis le bilan de la purge, `"comptes":1`. Ne jamais lancer cette requête sans la condition sur l'adresse.

## 7. Le site

L'application du site a deux **variables de construction** (*Build Variable*) pour le compte. À la bascule, elles remplacent celles de l'ancienne installation (12.4) :

- `FACTURX_COMPTE` = `1` : le Studio offre le compte et parle au serveur sous `/serveur/` ; les pages du compte (CGU, sous-traitance) sont publiées.
- `FACTURX_S3_PUBLIC` = `https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/` : le bucket des URL signées des PDF, seule adresse extérieure de `connect-src` (`docker/ecrire-csp.sh` ; la barre finale en fait un préfixe, ajoutée si elle manque). Ni l'autre bucket ni un autre service S3 ne sont joignables depuis le Studio ; une origine seule, sans chemin, ouvrirait tous les buckets du compte R2. Une image avec `FACTURX_COMPTE=1` et sans elle ne se construit pas.

Le serveur se déploie avant le site. Ce qu'on doit voir : sur le Studio, la connexion, puis un PDF émis qui s'ouvre, sans violation de CSP ni erreur CORS dans la console du navigateur.

Ces variables font aussi publier les pages du compte (`site/README.md`, « Pages avec ou sans compte ») : l'accueil dit « avec ou sans compte », `/cgu/` et `/sous-traitance/` répondent 200. Les pages légales doivent donc être à jour **avant** de construire le site avec `FACTURX_COMPTE=1` : `site/cgu/`, `site/confidentialite/`, `site/sous-traitance/`, leurs versions `site/en/…`, le pied du Studio (`site-src/studio/i18n.ts`, `footPrivacyCompte`) et le registre (`docs/registre.md`). Ils nomment l'éditeur (Ibird, particulier, sans SIREN), l'hébergeur du site (Hetzner), l'hébergeur du serveur (Hetzner aussi, en Allemagne), Cloudflare (R2, juridiction UE ; société américaine, D80), Brevo, l'absence de sauvegarde (D77) et les durées de conservation. À reprendre si l'un de ces points change ; un nouveau sous-traitant ultérieur s'annonce par e-mail à chaque compte au moins 30 jours avant de prendre effet (accord de sous-traitance, article 7 ; D78), sous un nouveau numéro de version (le même dans les pages et dans `CGU_VERSION`, `site-src/studio/compte/index.ts`, au format `AAAA-MM` que la base exige). **Une relecture de ces textes par un juriste** reste à faire (D78).

## 8. Déployer une nouvelle version, et la CI

Coolify construit et déploie l'application `serveur` et le site à chaque push sur `main`. Le service `migrer` applique d'abord les nouvelles migrations (5, 7) ; une migration en échec arrête le déploiement et laisse l'ancien conteneur en service. Une version qui change le Studio et le serveur à la fois : le serveur d'abord, puis le site. Une migration publiée ne se modifie plus (`MIGRATION_MODIFIEE`) : elle se corrige par une nouvelle.

`.github/workflows/serveur.yml`, à chaque push : la pile `docker-compose.yml` (Postgres 17 et pgTAP, MinIO, Mailpit), `pnpm compte:test` (pgTAP du serveur, Vitest du serveur, tests du Studio contre le serveur avec `FACTURX_SERVEUR_TESTS=1`, PDF émis passés à veraPDF), puis le fichier Compose de Coolify vérifié (valeurs factices), la sauvegarde et la restauration (`pnpm sauvegarde:test`, 9), et l'image du serveur construite, migrant une base neuve et répondant sur `/serveur/sante`. En local, la même chose : `docker compose up -d --wait`, `pnpm build`, `pnpm compte:test`.

## 8bis. L'API publique

`https://api.facturxsdk.com/v1` est servie par le même conteneur `serveur`, derrière un second routeur Traefik (`facturx-api`, règle ``(Host(`api.facturxsdk.com`) || Host(`api.facturx.ibird.dev`)) && PathPrefix(`/v1/`)``, l'ancien nom gardé (8ter), même point d'entrée, même résolveur, même port 3000), déclaré dans le fichier Compose : rien à ajouter dans Coolify, et toujours pas de domaine posé sur le service. Le routeur `facturx-serveur` ne change pas. L'API est hors du préfixe `/serveur` et de son contrôle d'`Origin` : elle s'authentifie par clé.

**Les règles de validation.** `POST /v1/validations` s'appuie sur les schematrons officiels. En production, **le serveur refuse de démarrer si les règles manquent** (`FACTURX_REGLES`, qui vaut `/app/regles` dans l'image) : il écrit `{"regles":"indisponibles",…}` et sort en 1. Le build Docker les **télécharge** (`pnpm validator:fetch`) : il lui faut donc le **réseau au moment de la construction**. Un build sans réseau échoue, il ne produit pas une image sans règles.

**L'analyse des fichiers** tourne dans un travailleur (`dist/validateur-travailleur.js`, à côté de `dist/index.js`), qui charge les règles au démarrage : le serveur n'écoute qu'une fois qu'il a répondu. Une analyse à la fois, trois au plus en attente (au-delà, 429 `LIMITE` avec `Retry-After: 15`) ; 20 s au plus chacune (au-delà, le travailleur est arrêté puis relancé, et la réponse est 422 `DELAI`). Le XML jugé fait 2 Mio au plus, le PDF 10 Mio. Ni `LIMITE`, ni `DELAI`, ni une erreur du serveur ne consomment de validation. Le contrôle de santé et le Studio ne l'attendent jamais.

**Mise en service**, dans l'ordre :

1. **DNS** : chez GoDaddy, dans la zone `facturxsdk.com`, l'enregistrement `api` en `A` vers `<ip-du-serveur>` (8ter).
2. **Redéployer** l'application `serveur` (*Redeploy*) : la migration `0004_api.sql` passe dans `migrer`, puis le conteneur reprend les étiquettes du routeur `facturx-api`. Traefik demande son certificat à Let's Encrypt au premier appel, une fois le DNS propagé. **L'API n'ouvre en production qu'une fois la bascule faite** (12).
3. **Vérifications** :
   - sans clé : `curl -i https://api.facturxsdk.com/v1/compte` → `401` `{"code":"CLE",…}` ;
   - avec une clé de test créée dans le Studio (rubrique API) : `curl -s -H "Authorization: Bearer <clé fx_test_…>" https://api.facturxsdk.com/v1/compte` → `200` ;
   - une émission test : `POST /v1/factures` avec cette clé (sans `Idempotency-Key`) → `201`, un numéro `TEST-AAAAMMJJ-XXXXXX` et un PDF « SPÉCIMEN — sans valeur » ; rien n'est écrit en base ;
   - une validation : `POST /v1/validations` d'un PDF Factur-X (`curl -H "Authorization: Bearer <clé>" -H 'Content-Type: application/pdf' --data-binary @facture.pdf …`) → `200` et un verdict ;
   - dans les journaux de `serveur` : jamais la clé entière (seulement son préfixe), jamais un corps ni un fichier.
4. **Les chiffres du mois**, dans le terminal de la base : `psql -U postgres -d facturx -c "select * from indicateurs_api(date_trunc('month', now())::date)"` (factures émises par l'API, validations, clés actives).

## 8ter. Le domaine `facturxsdk.com`

**Depuis le 17 décembre 2026 (D83)**, le site, le Studio et le serveur du compte sont à `https://facturxsdk.com`, l'API à `https://api.facturxsdk.com/v1`. Le domaine est enregistré chez GoDaddy, qui en tient la zone DNS. L'ancienne adresse, `facturx.ibird.dev`, renvoie chaque page vers la même sur le nouveau domaine (301, chemin et paramètres compris) ; `www.facturxsdk.com` aussi. L'API garde son ancien nom, `api.facturx.ibird.dev`, servi tel quel et non redirigé : un client HTTP suit mal un `POST` redirigé. Les e-mails partent toujours de `ibird.dev` (2) : les passer sur `facturxsdk.com` est un chantier à part (authentifier le domaine chez Brevo, créer les adresses).

**Qui fait quoi.** Traefik envoie au conteneur `serveur` `/serveur/*` de `facturxsdk.com` et `/v1/*` des deux noms de l'API (étiquettes du fichier Compose, 5). Tout le reste, ancien nom compris, va au site, dont le nginx fait les redirections (`docker/nginx.conf`, `$adresse_canonique`). Une adresse `/serveur/…` de l'ancien nom est redirigée sans être journalisée, comme les autres requêtes sous `/serveur/` : elle peut porter un jeton.

**La bascule**, dans l'ordre :

1. **DNS, chez GoDaddy** (*Mes produits → facturxsdk.com → DNS*). Retirer le parking et toute redirection de domaine (*Transfert*), puis poser :

   | Type | Nom | Valeur |
   |---|---|---|
   | A | `@` | `<ip-du-serveur>`, la même que `facturx.ibird.dev` |
   | A | `api` | `<ip-du-serveur>` |
   | CNAME | `www` | `facturxsdk.com` |

   Garder `facturx.ibird.dev` et `api.facturx.ibird.dev` dans la zone `ibird.dev`, chez Hetzner : ce sont eux qui redirigent et servent l'ancienne API. Attendre que `dig +short facturxsdk.com`, `dig +short api.facturxsdk.com` et `dig +short www.facturxsdk.com` répondent l'adresse du serveur (le parking de GoDaddy en répond une autre).
2. **Coolify, avant de fusionner** (les valeurs ne prennent effet qu'au déploiement suivant) :
   - application `serveur` : `FACTURX_ORIGINE` = `https://facturxsdk.com` ;
   - application du site : *Domains* = `https://facturxsdk.com,https://www.facturxsdk.com,https://facturx.ibird.dev`. Les trois noms doivent y rester : sans l'ancien, Traefik ne le route plus, et la redirection n'a plus lieu.
3. **Fusionner la PR du domaine** dans `main`, **seulement une fois 1 et 2 faits** : Coolify déploie le serveur puis le site (8). Le routeur `facturx-serveur` ne sert plus que le nouveau nom : déployé avant le DNS ou sans `FACTURX_ORIGINE`, le Studio ne pourrait plus se connecter. Si Coolify ne déploie pas de lui-même, *Redeploy* sur `serveur`, puis sur le site, à la suite.
4. **Vérifications** :
   - `curl -sI https://facturx.ibird.dev/studio/?x=1 | sed -n '1p;/[Ll]ocation/p'` → `301` et `location: https://facturxsdk.com/studio/?x=1` ; de même pour `https://www.facturxsdk.com/` ;
   - `curl -sI https://facturxsdk.com/studio/` → `200`, avec la CSP (7) ;
   - `curl -i https://api.facturxsdk.com/v1/compte` et `curl -i https://api.facturx.ibird.dev/v1/compte` → `401` `{"code":"CLE",…}` tous deux ;
   - dans le Studio, sur `https://facturxsdk.com/studio/` : se connecter (les sessions de l'ancien nom sont perdues, une fois), émettre, ouvrir le PDF ; un e-mail « mot de passe oublié » mène à `https://facturxsdk.com/studio/…` ;
   - le rapport `/stats/` répond sous le nouveau nom.
5. **Ensuite** : la prochaine version du SDK publie sur npm son README et sa page d'accueil (`homepage`) au nouveau nom. Les liens déjà publiés (LinkedIn, Facebook, npm) restent bons grâce à la redirection. Retirer `api.facturx.ibird.dev` du routeur `facturx-api` quand plus aucun appel n'y arrive (journal du proxy).

**Retour arrière** : `FACTURX_ORIGINE` = `https://facturx.ibird.dev` et l'ancienne règle du routeur `facturx-serveur` (commit précédent sur `main`), puis redéployer le serveur et le site ; les redirections du nginx se défont avec la version précédente du site.

## 8quinquies. Le back-office

Une page en lecture seule, faite pour un téléphone, montre à l’éditeur seul l’activité de facturx : `https://facturxsdk.com/serveur/operateur`. Décision : D85 ; design : `docs/superpowers/specs/2026-12-18-back-office-design.md`.

### La mise en service

1. **Trouver son identifiant de compte** (`utilisateurs.id`), dans le terminal de la base sur Coolify : `psql -U postgres -d facturx -Atc "select id from utilisateurs where email = '<adresse>'"`.
2. **Le poser dans `FACTURX_OPERATEURS`**, variable du service `serveur` de Coolify : un identifiant (`<identifiant>`), ou plusieurs séparés par des virgules (les espaces sont retirés, les entrées vides ignorées). Puis **redéployer**. Absente ou vide, la variable fait que la page n’existe pour personne.
3. **Se connecter d’abord au Studio** sur le téléphone, sur `facturxsdk.com`, avec le compte dont l’identifiant est listé : la page lit la session du Studio, dans le même navigateur. Sans session, elle ne s’ouvre pas. Le cookie de session est `SameSite=Strict` : **ouvrir la page depuis un favori, ou en tapant l’adresse**, dans le navigateur où le Studio est connecté. Un lien suivi depuis un autre site (GitHub, un webmail) ou une application (le navigateur intégré de Telegram, de LinkedIn ou de Mail, qui n’a pas de session du Studio) ne porte pas la session : la page répond alors `404`, comme une mauvaise configuration.

### Ce que montre la page

- Les chiffres d’aujourd’hui, des 7 derniers jours et du mois, à l’heure de Paris : comptes créés, factures émises, dont par l’API, validations (**au mois seulement**, « — » ailleurs), clés d’API.
- Les alertes : suppression de compte demandée.
- Les 50 dernières activités des 30 derniers jours, plus récente d’abord. Une entreprise se nomme par le nom du vendeur de son profil (« Entreprise sans nom » à défaut).
- En bas, les liens vers `/stats/`, `/stats/compteurs.html` et la page npm du paquet.

**Ce qu’elle ne montre jamais** : ni adresse électronique, ni contenu de facture (client, montants, lignes), ni clé. Elle ne modifie rien, ne porte aucun script, et répond avec `Cache-Control: no-store`, `X-Robots-Tag: noindex` et une politique de contenu stricte.

### Vérifier

- Avec la session d’un compte de la liste : la page s’affiche, ouverte par un favori ou en tapant l’adresse ; un lien suivi depuis un autre site ou une application répond `404`.
- **Sans session** : `404` `INTROUVABLE`, le même corps qu’une adresse inconnue (`curl -i https://facturxsdk.com/serveur/operateur`). Pour un **autre** compte : le connecter dans une fenêtre privée, sur un ordinateur, et ouvrir l’adresse.
- Variable absente ou vide : `404` pour tout le monde, y compris l’éditeur.

Les abonnements (offres payantes, impayés) s’ajouteront à la page avec l’encaissement, qui n’est pas encore en service.

**Retour arrière** : vider `FACTURX_OPERATEURS` et redéployer ferme la page ; rien d’autre n’est touché (aucune migration).

## 8sexies. La connexion avec Google

Le dialogue du Studio offre « Continuer avec Google », par redirection OAuth (D86 ; design : `docs/superpowers/specs/2026-12-19-inscription-et-google-design.md`). Le serveur ne reçoit de Google que l'adresse et l'identifiant du compte Google ; le Studio n'ajoute ni script ni cadre tiers (la CSP ne change pas).

### La mise en service

1. **Dans Google Cloud** (console.cloud.google.com, un projet à soi), créer :
   - un **écran de consentement OAuth** : application *externe*, nom `facturx`, domaine `facturxsdk.com`, liens vers les conditions générales (`https://facturxsdk.com/cgu/`) et la politique de confidentialité (`https://facturxsdk.com/confidentialite/`). Les portées demandées sont `openid` et `email`, qui ne demandent aucune validation de Google ;
   - un **identifiant OAuth « Application Web »**, avec l'origine JavaScript autorisée `https://facturxsdk.com` et l'**URI de redirection autorisée** `https://facturxsdk.com/serveur/auth/callback/google` (exactement : sans barre finale, en `https`).
2. **Dans Coolify**, application `serveur`, service `serveur` : poser `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` (le second avec la case *Is Secret*). Le secret n'est affiché qu'à la création chez Google : le ranger aussitôt dans le gestionnaire de mots de passe. Puis **redéployer**.
3. **Publier l'écran de consentement** (*Publier l'application*) quand tout marche : en mode « test », seuls les comptes Google listés comme testeurs peuvent se connecter.

### Ce qui se passe sans ces variables

Les deux vont ensemble : l'une sans l'autre, le serveur refuse de démarrer (`GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET vont ensemble`). Absentes, ou vides (le fichier Compose les passe vides par défaut, et une valeur vide vaut absente), rien de Google n'est actif : `POST /serveur/auth/sign-in/social` répond 404, `GET /serveur/connexion/fournisseurs` répond `{ "google": false }`, et le Studio n'affiche pas le bouton. Les comptes à mot de passe ne sont pas touchés.

### Comment ça marche

- Le Studio appelle `POST /serveur/auth/sign-in/social` (fournisseur `google`, portées `openid email`), puis suit la redirection vers Google. Google ramène le navigateur sur `GET /serveur/auth/callback/google`, qui ouvre la session. Les paramètres `idToken`, `scopes` et `additionalParams` sont refusés au départ.
- **Une erreur** (l'utilisateur annule chez Google, le témoin d'état est périmé, Google est en panne) passe par `GET /serveur/connexion/retour`, qui ramène au Studio sur `/studio/#action=google-erreur&code=…` : le dialogue se rouvre avec un message, jamais une page 404.
- Le témoin d'état `facturx.state` est en `SameSite=Lax`, parce que le retour de Google est une navigation venue d'un autre site ; les cookies de session restent en `Strict`.
- **Ce qui est gardé** : l'adresse et l'identifiant Google (`compte_id`). Ni nom, ni photo, ni jetons.
- **Qui peut entrer.** Google ne crée jamais un compte depuis « Se connecter » : l'utilisateur est renvoyé à « Créer un compte » (`AUCUN_COMPTE`). Il en crée un depuis « Créer un compte », où le clic sur le bouton vaut acceptation des conditions (« En continuant avec Google, vous acceptez les CGU », sous le bouton ; la case ne vaut que pour l'inscription par mot de passe, D87), et seulement si `FACTURX_INSCRIPTIONS=1` : la fermeture des inscriptions ferme aussi la création par Google, et la reprise d'un compte jamais confirmé (`INSCRIPTIONS_FERMEES`). Une adresse que Google n'a pas vérifiée est refusée (`ADRESSE_NON_VERIFIEE`) : rien n'est créé ni rattaché.
- **La même adresse qu'un compte à mot de passe.** Un compte *confirmé* est rattaché : la session s'ouvre, le mot de passe reste valable. Un compte *jamais confirmé* est repris seulement depuis « Créer un compte » : son mot de passe et ses sessions sont supprimés, les conditions et la langue remplacées par celles de la demande. Cela ferme la prise de compte anticipée (quelqu'un qui aurait inscrit l'adresse d'un autre sans la confirmer).

### Vérifier

- `curl -s https://facturxsdk.com/serveur/connexion/fournisseurs` → `{"google":true}` (`false` sans les variables).
- Dans le Studio, « Créer un compte » → « Continuer avec Google » avec un compte Google de test : retour sur le Studio, connecté. Annuler chez Google : retour sur le dialogue, avec un message.
- Le même compte Google depuis « Se connecter » : ouvre la session, sans en créer un autre.

**Retour arrière** : vider `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` et redéployer retire le bouton et coupe les routes ; les comptes déjà créés par Google restent, sans mot de passe (la fiche du compte envoie le lien qui en crée un).

## 9. La sauvegarde de nuit

**Prête, non planifiée (D77, D79).** Les textes en vigueur disent que le Service ne fait pas de copie de sauvegarde. Tant que c'est le cas, l'application de sauvegarde peut être installée et essayée sur des données d'essai, mais la tâche planifiée `sauvegarde` **n'est pas posée** sur la production. La reprendre, c'est d'abord reprendre les textes : Cloudflare reçoit alors un traitement de plus (les sauvegardes, dans un bucket R2 à part), à annoncer par e-mail à chaque compte au moins 30 jours avant le premier dépôt, sous un nouveau numéro de version ; la politique de confidentialité retrouve une ligne « Sauvegardes » avec sa durée (§ 5) et l'engagement de son § 7. Les textes d'avant D77, qui la décrivaient, sont ceux du commit `830dfef`.

`scripts/sauvegarde-coolify.sh` sauvegarde la base et les deux buckets en une archive chiffrée par `age`, chaque nuit à **2 h 23 UTC**, **avant** la purge de 3 h 17 UTC. Ce qu'elle fait :

1. `pg_dump --format=custom --no-owner` de la base entière (schéma, données, droits). Elle se connecte en **`facturx_proprietaire`** : il possède toutes les tables et aucune n'est en `force row level security`, donc il lit toutes les lignes sans être superutilisateur. Aucun autre rôle ne convient (`facturx_systeme` n'a aucun droit sur le schéma ; `facturx_serveur` ne lit rien seul). Le conteneur de sauvegarde porte donc l'URL du propriétaire, comme `migrer` : il n'écoute sur aucun port.
2. La copie des buckets `facturx-factures` et `facturx-fichiers` ; tout objet compté avant la copie doit être arrivé.
3. Le **manifeste** (`manifeste.json`, dans l'archive) : date, version de `pg_dump`, migrations de `public.migrations`, nombre de lignes de **chaque** table (relu dans le dump), et objets et octets de chaque bucket. Ses chiffres ne sont jamais écrits dans le journal.
4. Une archive `tar` (`manifeste.json`, `base.dump`, `stockage/`), chiffrée pour `AGE_RECIPIENT`, déposée dans le bucket de sauvegarde sous **`coolify/facturx-coolify-<date UTC>.tar.age`**, puis vérifiée par sa taille (non nulle, égale à celle envoyée) et son en-tête `age`. Le script ne peut pas la relire : la clé privée n'est pas sur le serveur.
5. La **rétention** : les archives `coolify/` de plus de 12 semaines sont effacées, seulement après ce dépôt vérifié. Une nuit en échec (base injoignable, dépôt refusé) sort avant, et n'efface rien. Trois garde-fous contre une horloge détraquée du conteneur : les **14 archives les plus récentes** (par leur nom, qui porte la date) ne sont jamais effacées, quel que soit leur âge ; si le nom de ce soir précède celui d'une archive déjà présente, la rétention n'a pas lieu (avertissement dans le journal) ; `SAUVEGARDE_RETENTION_JOURS` ne descend pas sous 7. Un effacement qui échoue n'est qu'un **avertissement** (le dépôt du jour a réussi, la tâche reste verte) : c'est ce qui arrive avec une **règle de verrouillage** du bucket (*Bucket Lock Rules*, ci-dessous) si sa durée dépasse 84 jours. R2 n'a pas de versionnement : un effacement réussi efface vraiment.

**Client S3 : `rclone`.** Un binaire Go d'une quinzaine de Mio, contre une centaine pour l'AWS CLI (Python) ; il parle à R2 et à MinIO en adresses « chemin », se règle par variables d'environnement seules (aucun fichier de clés ne s'écrit), et donne le nombre d'objets et d'octets d'un bucket en une commande, ce que le manifeste consigne. L'image est `serveur/sauvegarde.Dockerfile` (Alpine, `postgresql17-client`, `age`, `rclone`, `jq`) ; elle reste en veille, la tâche planifiée y lance le script.

**Installation, une fois.**

1. **Le bucket des sauvegardes** chez R2 et **la paire de clés age**, ci-dessous (« Le bucket et la clé ») : la clé privée reste hors du serveur, dans le gestionnaire de mots de passe et en copie hors ligne. Pour lire les deux buckets du serveur, un jeton R2 distinct du sien, *Object Read only*, limité à `facturx-factures` et `facturx-fichiers` (même écran que 4, 2).
2. **L'application Coolify** : *+ New → Application → Dockerfile* (ou *Public/Private Repository* avec le mode de construction *Dockerfile*), même dépôt, **Dockerfile location** `/serveur/sauvegarde.Dockerfile`, **base directory** `/` (le contexte est la racine du dépôt), aucun port, aucun domaine, sur le même réseau que la base. Variables, les secrets en « secret » :

   | Variable | Valeur |
   | --- | --- |
   | `SAUVEGARDE_DB_URL` | `postgres://facturx_proprietaire:<mot de passe>@<hote-db>:5432/facturx` (la même que `DATABASE_URL_PROPRIETAIRE`) |
   | `S3_ENDPOINT`, `S3_REGION`, `S3_CLE`, `S3_SECRET`, `S3_BUCKET_FACTURES`, `S3_BUCKET_FICHIERS` | ceux du serveur (5), avec de préférence la clé du jeton en lecture seule (ci-dessus) |
   | `SAUVEGARDE_S3_ENDPOINT` | `https://<id-compte>.eu.r2.cloudflarestorage.com` ; **requise**, sans valeur par défaut (elle contient l'ID du compte) |
   | `SAUVEGARDE_S3_BUCKET`, `SAUVEGARDE_S3_CLE`, `SAUVEGARDE_S3_SECRET` | `facturx-sauvegardes` et la clé de son jeton |
   | `SAUVEGARDE_S3_REGION` | facultative : `auto` par défaut |
   | `AGE_RECIPIENT` | la clé **publique** (`age1…`) ; le script refuse une clé privée |

3. **La tâche planifiée**, seulement une fois la sauvegarde annoncée par les textes (ci-dessus) : dans cette application, *Scheduled Tasks → + Add*, nom `sauvegarde`, commande `sauvegarde-coolify.sh`, fréquence `23 2 * * *`, conteneur de l'application. Elle suit le fuseau du serveur Coolify, en UTC (5, 8) : elle passe donc à 2 h 23 UTC, 54 minutes avant la purge (`17 3 * * *`), jamais en même temps, quelle que soit la saison.
4. **Le premier passage, à la main** (sur la production, seulement alors aussi ; avant, contre une base et des buckets d'essai) : *Scheduled Tasks → sauvegarde → Execute Now*. On doit lire `sauvegarde : base (pg_dump (PostgreSQL) 17.…)`, `bucket factures`, `bucket fichiers`, `déposée et vérifiée`, `rétention de 84 jours, 0 archive(s)…`. Dans le bucket R2, l'objet est dans `coolify/`. Puis **la restauration d'essai** (10).

**Surveiller.** Coolify marque l'exécution en échec et notifie : un échec se traite le jour même. Une fois par mois, regarder la liste du bucket (une archive par nuit, sur 12 semaines).

**Essayer en local.** `pnpm sauvegarde:test` (la pile `docker compose up -d --wait` allumée) construit l'image, remplit une base et trois buckets jetables, sauvegarde avec une clé age jetable, vérifie la rétention (une nuit en échec n'efface rien), vide tout, restaure, puis compare l'empreinte de chaque table et le SHA-256 de chaque fichier ; il vérifie aussi les refus (bucket ou base non vide) et qu'un manifeste qui ment fait échouer la restauration. Il tourne dans `serveur.yml`, sans aucun secret.

### Le bucket et la clé

1. **Cloudflare R2** : *R2 Object Storage → Create bucket*, nom `facturx-sauvegardes`, *Location* → **Specify jurisdiction → European Union** (définitif, comme en 4, 1), classe **Standard**, accès public désactivé, pas d'URL `r2.dev`, aucun domaine. Puis *Manage R2 API Tokens → Create Account API token* : un jeton `facturx-sauvegarde`, **Object Read & Write**, limité à ce seul bucket ; il est distinct de celui du serveur, qui ne voit pas ce bucket. L'Access Key ID et le Secret Access Key vont dans les variables de l'application de sauvegarde (`SAUVEGARDE_S3_CLE`, `SAUVEGARDE_S3_SECRET`) et dans le gestionnaire de mots de passe : il faut aussi les avoir pour restaurer. Le point d'accès est celui des buckets du serveur, `https://<id-compte>.eu.r2.cloudflarestorage.com` (`SAUVEGARDE_S3_ENDPOINT`, requise).

   **Ce jeton peut effacer les sauvegardes** : la rétention les efface avec lui. R2 n'a ni versionnement ni l'*Object Lock* de S3 (`put-object-lock-configuration`, mode `COMPLIANCE`), que ce guide prévoyait chez Scaleway ; il a des **règles de verrouillage du bucket** (*Settings → Bucket Lock Rules*, ou `wrangler r2 bucket lock add`) : pour les objets d'un préfixe, ni effacement ni remplacement avant un âge donné (ou une date, ou jamais). Pour s'en garder sans rien changer au script : une règle sur le préfixe `coolify/`, de 84 jours au plus (au-delà, l'effacement de la rétention échouerait : ce n'est qu'un avertissement, ci-dessus). **Ce qui n'est pas acquis, à vérifier avant le premier dépôt** : qu'un jeton *Object Read & Write* ne peut pas retirer la règle (elle relève de la configuration du bucket, comme le CORS en 4, 3) ; que la règle se retire, en revanche, depuis le compte Cloudflare (rien d'équivalent au mode `COMPLIANCE`, qui ne se lève plus) : la protection vaut contre une fuite du jeton, non contre celle du compte ; et qu'un dépôt de `rclone` passe dans le bucket verrouillé. Sans versionnement, une archive vit 84 jours, plus le délai jusqu'à la nuit qui l'efface.
2. **La paire de clés age**, sur votre machine (déjà créée sur celle de l'éditeur) :

   ```sh
   mkdir -p ~/.config/facturx && age-keygen -o ~/.config/facturx/sauvegarde.key
   ```

   La commande affiche `Public key: age1…` : c'est `AGE_RECIPIENT`. **La clé privée** (le fichier `sauvegarde.key`, qui commence par `AGE-SECRET-KEY-`) ne va ni dans le dépôt, ni dans Coolify, ni chez Cloudflare : dans le gestionnaire de mots de passe, plus une copie hors ligne. Sans elle, aucune archive ne se relit. `AGE_RECIPIENT` admet plusieurs clés publiques, séparées par des espaces.

## 10. Restaurer une sauvegarde de Coolify

`scripts/restaurer-coolify.sh <archive.tar.age> --cle <clé privée>` restaure dans une base et des buckets **vides**. Il refuse toute cible qui ne l'est pas, sans rien y écrire, et il n'a volontairement **aucune option pour écraser** : on vide (ou on recrée) la cible soi-même, en le décidant.

1. **Récupérer l'archive** dans le bucket R2 des sauvegardes (`coolify/facturx-coolify-<date>.tar.age`, la dernière en général), avec la clé de son jeton, sur une machine de confiance : `rclone` ou l'AWS CLI (`--endpoint-url https://<id-compte>.eu.r2.cloudflarestorage.com --region auto`), ou le tableau de bord de Cloudflare.
2. **Préparer la cible.**
   - *Base perdue* : une base `facturx` neuve (3, étapes 1 à 3), les **rôles joués** (`serveur/sql/roles.sql`, mots de passe posés) et **aucune migration** : l'archive porte le schéma, `public.migrations` comprise. Le serveur et `migrer` restent arrêtés.
   - *Buckets perdus* : les deux buckets, vides, avec leur clé.
3. **Lancer la restauration** dans un conteneur de l'image de sauvegarde (le terminal de l'application de sauvegarde, dans Coolify), la clé privée posée un instant dans un fichier à lire seulement, supprimé ensuite (`shred -u`). Les secrets se saisissent sans écho, jamais en clair dans la commande :

   ```sh
   read -rs RESTAURATION_DB_URL        # postgres://facturx_proprietaire:…@<hote-db>:5432/facturx
   read -rs RESTAURATION_S3_SECRET
   export RESTAURATION_DB_URL RESTAURATION_S3_SECRET
   export RESTAURATION_S3_ENDPOINT=https://<id-compte>.eu.r2.cloudflarestorage.com RESTAURATION_S3_REGION=auto RESTAURATION_S3_CLE=…
   export RESTAURATION_BUCKET_FACTURES=facturx-factures RESTAURATION_BUCKET_FICHIERS=facturx-fichiers
   restaurer-coolify.sh /tmp/facturx-coolify-<date>.tar.age --cle /tmp/sauvegarde.key
   ```

   Le script **vérifie tout avant d'écrire** : le contenu de l'archive (un fichier vide, ou ni PDF, ni PNG, ni JPEG, ni TTF, est nommé et arrête tout, rien d'écrit), puis la cible. La connexion doit être celle de **`facturx_proprietaire`** : les objets lui appartiennent (`--no-owner`), avec les droits, la RLS et les déclencheurs de la sauvegarde. Il recompte les lignes de **chaque** table, les migrations, et les objets et octets de chaque bucket, et les compare au manifeste : un écart est dit table par table et le script sort en erreur (`N écart(s) avec le manifeste`) : ne pas démarrer le serveur dans ce cas.
   Après le chargement de la base (complet ou `--base-seule`), le script **vide `sessions` et `verifications`** (`truncate`) : une session ou un lien de la sauvegarde rouvrirait une session fermée depuis (déconnexion, mot de passe changé). Chaque compte se reconnecte ; le contrôle contre le manifeste attend `0` pour ces deux tables.
   - **`--base-seule`** : seulement la base, buckets laissés tels quels (jamais lus ni écrits). C'est la perte de la base seule, buckets intacts : ils sont pleins, donc refusés sans cette option. Les PDF des factures émises depuis la sauvegarde y restent, et leurs factures ne sont plus en base : la purge les effacerait au bout de 1 à 7 jours (voir ci-dessous).
   - **`--buckets-seuls`** : seulement les fichiers, la base ni lue ni écrite (`RESTAURATION_DB_URL` inutile) ; les buckets doivent être vides. **Reprise** si l'envoi des fichiers a échoué (réseau, clé) après que la base a été restaurée : le message le dit. Vider les deux buckets (de ce que l'envoi a pu y laisser), puis relancer la même commande avec `--buckets-seuls` ; la base, déjà restaurée, n'est plus à refaire. Le contraire (la base manquée, les fichiers là) : `--base-seule` après avoir recréé la base vide.
4. **Suspendre la purge, tout de suite** (le script le rappelle à la fin) : dans l'application `serveur`, *Scheduled Tasks → purge → suspendre*. La purge efface les PDF qu'aucune facture ne cite, entre 1 et 7 jours d'âge : une base restaurée d'une sauvegarde de la veille ne cite pas les factures émises depuis, et la nuit suivante effacerait leurs PDF. **Ne la réactiver qu'une fois la restauration vérifiée.**
5. **Vérifier** : démarrer `serveur`, `curl -s https://facturxsdk.com/serveur/sante` → `{"base":"ok"}` ; se connecter avec un compte connu, ouvrir une facture et son PDF. Les factures émises entre la sauvegarde et la perte sont perdues avec la base (au plus 24 heures) : leurs clients les ont reçues par courriel, et le Studio de l'émetteur garde ses données locales. Puis réactiver `purge`.
6. **Effacer l'archive et la clé privée** de la machine utilisée.

**Une restauration d'essai** (avant l'ouverture, puis une fois par trimestre) se fait ainsi dans une base et des buckets jetables, sans suspendre la purge de la production (elle ne les concerne pas) ; ce que `pnpm sauvegarde:test` éprouve chaque fois que le code change.

## 11. Sécurité et nuances

- **Les jetons des e-mails ne passent jamais par une adresse.** Les liens de confirmation, de réinitialisation et de changement d'adresse portent leur jeton dans le fragment (`/studio/#action=…&jeton=…`), que le navigateur n'envoie pas ; le Studio le poste au serveur (`/serveur/auth/verifier`, `reset-password`). Les routes de Better Auth qui prennent un jeton dans l'adresse (`GET /serveur/auth/verify-email`, `GET /serveur/auth/reset-password/…`) répondent **404** (`serveur/src/app.ts`, `ROUTES_A_JETON`) ; et le nginx du site, qui ne devrait jamais voir `/serveur/`, n'en journalise rien (`access_log off`, `docker/nginx.conf`) : une adresse égarée qui porterait un jeton ne laisse pas de trace. 6 le vérifie.
- **L'adresse du client vient de Traefik, et de lui seul** (`X-Real-Ip`, 5, 4) : tout réglage qui ferait confiance aux en-têtes du client (`forwardedHeaders.insecure`, `trustedIPs`) rouvrirait les limites de débit. Un CDN placé devant le site imposerait de revoir l'en-tête et les `trustedIPs`.
- **Les URL signées des PDF valent 60 secondes**, et seul le serveur en signe : le navigateur n'a aucune clé R2. La CSP du site n'ouvre que le bucket des factures (`FACTURX_S3_PUBLIC`, 7).
- **Une requête qui modifie quelque chose** sans en-tête `Origin` égal à `FACTURX_ORIGINE` reçoit 403 `ORIGINE`, en plus du cookie `SameSite=Strict`.
- **Les journaux du conteneur `serveur`** : une ligne JSON par erreur, jamais de corps de requête, de cookie, de mot de passe, de jeton ni d'en-tête `Authorization`. Ils tournent (`logging` de `serveur/coolify.compose.yml` : trois fichiers de 10 Mo au plus par conteneur) et vivent avec le conteneur : un déploiement les efface (politique de confidentialité, § 5). Vérifier que le proxy de Coolify ne tient pas de journal d'accès (*Servers → Proxy*) : s'il en tenait un, les adresses IP des requêtes `/serveur/` y seraient, et la politique ne le dit pas.
- **`FACTURX_SECRET_AUTH`** signe les sessions et les jetons des e-mails : le changer ferme toutes les sessions et rend morts les liens en cours.
- **Le plafond de Brevo est commun.** Les e-mails du compte et les relances partagent le plafond quotidien de Brevo ; les relances en permettent 20 par jour et par compte. Une poignée de comptes actifs suffit à l'atteindre : passer à un palier payant avant.
- **Un seul serveur, une seule base** (spec § 2) : pas de haute disponibilité. Une panne du serveur de Coolify arrête le compte ; le Studio sans compte et le validateur, servis par le site, aussi s'ils sont sur la même machine.

## 12. La bascule

*Le passage de Supabase au serveur de Coolify (D79), daté : le guide a été écrit le 14 décembre 2026, la bascule a eu lieu le 16 décembre 2026. Il suit le § 12 de la spec pas à pas, amendé par l'accord de sous-traitance (D78) : l'annonce part à J-30 au moins. Les commandes de l'outil de migration sont en 12.5.*

**Le 16 décembre 2026, une bascule rapide (D81).** La production ne comptait qu'un compte, celui de l'éditeur : ni annonce, ni répétitions, ni transfert. L'éditeur recrée son compte sur le nouveau serveur. De la liste ci-dessous, seuls comptent : les marqueurs remplacés et `CGU_VERSION` à `2026-12` (fait), puis 12.4, étapes 6 et 7, et 12.7. Le reste du guide sert à la prochaine migration de données réelles.

### 12.1 La liste, dans l'ordre

**D'abord, la contrainte des 30 jours.** L'hébergeur du serveur et Cloudflare (R2, D80) sont de nouveaux sous-traitants ultérieurs : l'accord de sous-traitance (article 7, D78) engage à les annoncer par e-mail à chaque compte **au moins 30 jours avant** qu'ils prennent effet. 16 décembre 2026, la date annoncée, est le premier jour où ils reçoivent des données de production.

**Ensuite, des textes en vigueur le jour où ils disent vrai.** Les pages légales de la version `2026-12` s'appliquent « depuis le 16 décembre 2026 » et disent les données chez l'hébergeur et chez Cloudflare : elles ne se publient ni avant (les données seraient encore chez Supabase), ni longtemps après (elles y seraient déjà). **Le jour J est donc 16 décembre 2026** : la répétition générale le matin (12.3, étape 2), la bascule à l'heure annoncée (12.4), et les pages publiées par la fusion du jour J (12.4, 6), avec le site qui pointe vers le serveur. Si la bascule doit glisser, un court e-mail aux comptes donne la nouvelle date, et les marqueurs 16 décembre 2026 la reprennent.

- [ ] **Avant l'annonce** : l'hébergeur du serveur nommé (Hetzner, Allemagne : fait) ; `2026-12` choisie, au format `AAAA-MM` (la base refuse un autre format) ; 16 décembre 2026 fixée, et `15 janvier 2027` (la suppression du projet Supabase, 12.7) ; les accords de traitement des données de l'hébergeur et de Cloudflare lus, et gardés en copie datée (`docs/registre.md`, section 4), dont, pour Cloudflare, les clauses contractuelles types de son DPA et son adhésion au Data Privacy Framework UE–États-Unis, vérifiée sur la liste du DPF (D80). `pnpm verifier:marqueurs` liste ce qui reste dans `site/` et `site-src/` ; `grep -rn '\[\[' docs/compte.md docs/registre.md docs/decisions.md README*.md` le reste.
- [ ] **J-30 au moins** : l'annonce envoyée (12.2).
- [ ] **Avant 16 décembre 2026, sans donnée de production** : l'installation faite et vérifiée, sections 2 à 7, l'application `serveur` déployée depuis la branche `sortie-de-supabase` (5) et la tâche `purge` créée **désactivée** (5, 8). Dont, chez R2, l'écriture conditionnelle qui répond **412** (`PreconditionFailed`, ni 409 ni une seconde écriture acceptée), `DeleteObjects`, l'URL signée et le CORS (4, 4 : fait le 14 décembre 2026), et la portée du jeton `facturx-serveur`, limitée aux deux buckets (4, 2) ; Traefik qui écrase `X-Real-Ip` de bout en bout (6) ; les routes à jeton en 404 (6) ; `pnpm sauvegarde:test` vert, et l'application de sauvegarde essayée sur des données d'essai (9, 10), sans tâche planifiée (D77) ; le parcours du compte de test (`node scripts/essai-bascule.mjs`, 12.4, 4) joué une fois contre le serveur vide, inscriptions ouvertes le temps de l'essai puis refermées (`FACTURX_INSCRIPTIONS`, 5, 6), et la base vidée ensuite (12.3, étape 2, 5).
- [ ] **Avant 16 décembre 2026, une migration qui échoue**, sur le serveur vide : une migration volontairement fausse (par exemple `serveur/migrations/9999_essai_echec.sql` contenant `select 1/0;`, sur une branche jetable que l'application `serveur` déploie le temps de l'essai). Ce qu'on doit voir : `migrer` en échec dans ses journaux, et **`serveur` ne démarre pas avec la nouvelle image** : soit Coolify garde l'ancien conteneur en service (`/serveur/sante` répond toujours `{"base":"ok"}`), soit l'application est arrêtée (`/serveur/sante` ne répond plus). Noter ici lequel des deux, avec la date : c'est ce que vaut la phrase de 5 (« l'ancien conteneur reste en service »), et, si l'application s'arrête, une migration ratée le jour J coupe le compte jusqu'au retour arrière. Puis redéployer la branche normale : la migration ratée n'a rien laissé (`migrer` applique chaque fichier dans une transaction, et ne le note dans `public.migrations` qu'en cas de succès).
- [ ] **Avant 16 décembre 2026** : la répétition locale, sur une copie des données de production chargée dans la pile locale de la machine de l'éditeur (12.3, étape 1).
- [ ] **Avant 16 décembre 2026, la répétition du gel**, sur un projet Supabase **jetable** (créé pour l'essai, avec le schéma de `supabase/migrations/`, les fonctions déployées et un compte d'essai), dans l'ordre de 12.4, 1 et 2 : le gel complet (clé, CORS, cron, base en lecture seule et connexions fermées) ; l'export `pg_dump` et sa liste de tables ; **une lecture S3 de Storage** (`aws s3 cp s3://factures/<objet> - --endpoint-url https://<ref>.supabase.co/storage/v1/s3`, ou `transferer --fichiers-seulement` vers une cible vide) ; la vérification de la fonction, qui doit montrer `25006` (12.4, 1) ; puis le retour arrière complet (12.6, 1 : `set … = off`, `reset`, connexions fermées, cron et clé rétablis). **Le résultat décide de l'ordre du jour J** : si Storage lit sous la base en lecture seule, l'ordre normal (12.4) ; sinon, l'ordre de repli (12.4, « Si Storage ne lit plus »). Le noter ici, avec la date de l'essai. **Si la vérification de la fonction ne peut pas montrer `25006`** pendant la répétition (un `401` à chaque jeton frais : Auth ne lit plus la session sous la base en lecture seule, ou les journaux des fonctions ne disent rien), le gel n'est prouvé que par l'éditeur SQL (`show` → `on`, `insert` → `25006`) : le noter ici, et le jour J suivre l'ordre de repli (12.4, « Si Storage ne lit plus »), dont la requête sur `storage.objects` vérifie après coup qu'aucun fichier n'a bougé, et compter sur les contrôles des étapes 3 et 5 pour toute écriture tardive dans la base.
- [ ] **Avant la fusion** : `CGU_VERSION` (`site-src/studio/compte/index.ts`) passé à `2026-12` sur la branche, les marqueurs remplacés, et **`pnpm verifier:marqueurs` vert** (aucun marqueur dans `site/` et `site-src/`, les six pages légales à la version de `CGU_VERSION`) ; `pnpm check` vert.
- [ ] **16 décembre 2026, le matin** : la répétition générale sur la base de Coolify (12.3, étape 2), puis base et buckets vidés.
- [ ] **16 décembre 2026, à l'heure annoncée** : 12.4. Au moindre écart avant la réouverture : 12.6.
- [ ] **Après la réouverture** : 12.7 ; le `15 janvier 2027`, la suppression du projet Supabase et la destruction de l'archive de l'export final.

### 12.2 L'annonce

À chaque compte, à son adresse, **au moins 30 jours avant 16 décembre 2026**, dans sa langue (l'anglais si `langue` vaut `en`, le français sinon). À l'échelle d'aujourd'hui, l'e-mail part à la main (D78), de `hello@ibird.dev`, chaque adresse en copie cachée. La liste se lit dans l'éditeur SQL de Supabase, en lecture seule ; elle ne s'enregistre ni dans le dépôt ni dans un fichier partagé :

```sql
select email, raw_user_meta_data ->> 'langue' as langue
  from auth.users where deleted_at is null and email is not null order by 2, 1;
```

Remplacer 16 décembre 2026, `15 janvier 2027` et `2026-12` avant l'envoi. Une réponse qui s'oppose au changement se traite dans le délai (accord de sous-traitance, article 7). **Ne rien envoyer** avant que l'éditeur l'ait décidé.

**En français**

> **Objet :** facturx : votre compte change d'hébergeur le 16 décembre 2026
>
> Bonjour,
>
> Vous avez un compte facturx. Le 16 décembre 2026, le compte quitte son hébergeur actuel, Supabase, pour notre propre serveur. Vos factures, clients, catalogue, paiements et relances sont repris tels quels.
>
> Ce qui change pour vous :
>
> - Le 16 décembre 2026, le compte sera indisponible pendant une heure au plus. Le Studio sans compte et le validateur restent accessibles.
> - Vous devrez vous reconnecter une fois. Votre mot de passe ne change pas.
> - Pour changer de mot de passe, le formulaire demandera votre mot de passe actuel.
> - Les liens des e-mails du compte (confirmation, mot de passe oublié, changement d'adresse) auront une autre forme. Un lien reçu avant le 16 décembre 2026 ne fonctionnera plus : demandez-en un nouveau.
> - Un changement d'adresse e-mail en cours ce jour-là sera abandonné : votre adresse actuelle reste. Refaites la demande ensuite.
>
> À partir du 16 décembre 2026, vos données seront hébergées chez Hetzner, en Allemagne (le serveur et la base de données) et chez Cloudflare, Inc., société américaine, dans l'Union européenne (juridiction UE de son stockage R2), pour les PDF, logos et polices. Supabase ne les hébergera plus : jusqu'au 15 janvier 2027, une copie figée reste chez Supabase, que nous ne lisons ni ne modifions, puis le projet est supprimé ; une archive chiffrée de cette copie, gardée hors ligne, est détruite le même jour. Brevo continue d'envoyer les e-mails. La politique de confidentialité, l'accord de sous-traitance et les CGU passent ce jour-là à la version 2026-12, publiée sur le site.
>
> Si vous vous opposez à ce changement de sous-traitants, répondez à cet e-mail avant le 16 décembre 2026. Vous pouvez aussi exporter vos données (« Exporter mes données ») et supprimer votre compte.
>
> Ibird, éditeur de facturx
> hello@ibird.dev

**In English**

> **Subject:** facturx: your account moves to a new host on 16 décembre 2026
>
> Hello,
>
> You have a facturx account. On 16 décembre 2026, the account leaves its current host, Supabase, for our own server. Your invoices, customers, catalogue, payments and reminders are carried over as they are.
>
> What changes for you:
>
> - On 16 décembre 2026, the account will be unavailable for one hour at most. The Studio without an account and the validator stay available.
> - You will need to sign in again once. Your password does not change.
> - To change your password, the form will ask for your current password.
> - Links in the account's e-mails (confirmation, forgotten password, change of address) will look different. A link received before 16 décembre 2026 will no longer work: ask for a new one.
> - A change of e-mail address still pending that day will be dropped: your current address stays. Ask again afterwards.
>
> From 16 décembre 2026, your data will be hosted by Hetzner, in Germany (the server and the database) and by Cloudflare, Inc., a US company, in the European Union (the EU jurisdiction of its R2 storage), for PDFs, logos and fonts. Supabase will no longer host it: until 15 janvier 2027, a frozen copy stays at Supabase, which we neither read nor modify; the project is then deleted, and an encrypted archive of that copy, kept offline, is destroyed the same day. Brevo keeps sending the e-mails. The privacy policy, the data processing agreement and the terms of use move to version 2026-12 that day, published on the site.
>
> If you object to this change of sub-processors, reply to this e-mail before 16 décembre 2026. You can also export your data (“Export my data”) and delete your account.
>
> Ibird, publisher of facturx
> hello@ibird.dev

### 12.3 Les répétitions

**Étape 1 : la répétition locale** (spec § 12, 1), avant 16 décembre 2026, sur la machine de l'éditeur. La source est la production Supabase, **lue seulement** ; la cible, la pile locale. Elle éprouve l'outil sur les vraies données sans les confier à un nouveau sous-traitant.

```sh
docker compose down -v && docker compose up -d --wait   # une pile locale vide
docker compose exec -T postgres psql -U postgres -d facturx -v ON_ERROR_STOP=1 \
  -v mot_de_passe_proprietaire=facturx -v mot_de_passe_serveur=facturx -f - <serveur/sql/roles.sql
pnpm build && pnpm serveur:build
cd serveur
node --env-file=.env.example dist/migrer-cli.js   # les migrations
read -rs MIGRATION_SOURCE_URL      # la connexion directe de Supabase (12.5)
read -r SOURCE_S3_CLE && read -rs SOURCE_S3_SECRET
export MIGRATION_SOURCE_URL SOURCE_S3_CLE SOURCE_S3_SECRET
export MIGRATION_CIBLE_URL=postgres://facturx_proprietaire:facturx@localhost:54329/facturx
export SOURCE_S3_ENDPOINT=https://<ref>.supabase.co/storage/v1/s3 SOURCE_S3_REGION=<région>
node --env-file=.env.example dist/migration-cli.js transferer
node --env-file=.env.example dist/migration-cli.js controler; echo "code $?"
```

`--env-file` ne donne que les variables absentes de l'environnement : ici, les `S3_*` de MinIO. Ce qu'on doit voir : comme en 12.5. **Le contrôle passe juste après le transfert, avant toute connexion** : une session ouverte est un écart. Puis, avec le serveur local (`node --env-file=.env.example dist/index.js`, dans un autre terminal ouvert dans `serveur/`), votre propre compte se connecte avec son mot de passe de production :

```sh
read -r EMAIL && read -rs MDP
jq -n --arg e "$EMAIL" --arg p "$MDP" '{email: $e, password: $p}' | curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Origin: http://localhost:3000' -H 'Content-Type: application/json' -d @- \
  http://localhost:3000/serveur/auth/sign-in/email   # 200
unset MDP
```

Enfin, **effacer ces données de production de la machine** : `docker compose down -v` (la base et les buckets de MinIO), `unset MIGRATION_SOURCE_URL SOURCE_S3_SECRET`.

**Étape 2 : la répétition générale** (spec § 12, 2), le 16 décembre 2026 au matin, quelques heures avant la bascule (12.1), sur la base de Coolify. Supabase reste ouvert : une écriture pendant le transfert donnerait un écart au contrôle, ce que la répétition doit savoir.

1. Le serveur déployé, sa base migrée et vide, les deux buckets vides (sections 3 à 5).
2. `transferer`, puis `controler` aussitôt, sans écart (12.5). Avant toute connexion.
3. Votre propre compte se connecte, par `curl` comme à l'étape 1 (`https://facturxsdk.com/serveur/auth/sign-in/email`, avec `Origin: https://facturxsdk.com`). Les vérifications complètes de 6 (e-mails, émission, PDF, relance) attendent le jour J : le site en service parle encore à Supabase. Un contrôle relancé après cette connexion compterait la session comme un écart : c'est attendu.
4. Relever la durée du transfert : la coupure annoncée (une heure au plus) doit tenir le transfert, les deux contrôles et le compte de test (12.4, 3 à 5). Sinon, reporter la bascule (12.6, 4).
5. **Vider la base et les buckets.** Dans le terminal de la base :

   ```sh
   psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'drop database facturx with (force)' -c 'create database facturx'
   ```

   puis rejouer `serveur/sql/roles.sql` dans la nouvelle base (3, étape 3, sans `\password` : les mots de passe des rôles restent) et redéployer l'application `serveur` (`migrer` rejoue les migrations). Les deux buckets se vident par `r2 s3 rm s3://facturx-factures --recursive` et de même pour `facturx-fichiers` (`r2` de 4, 4, avec la clé du jeton `facturx-serveur`), ou dans le tableau de bord de Cloudflare. Ce qu'on doit voir ensuite : `{"base":"ok"}` sur `/serveur/sante`, et `r2 s3 ls s3://facturx-factures --recursive` vide.

La spec demande aussi une restauration complète de la sauvegarde avant la bascule (§ 9). Tant que D77 tient, la sauvegarde ne s'essaie que sur des données d'essai (avant 16 décembre 2026, 9 et 10) : une archive de la répétition générale déposerait des données de production dans le bucket des sauvegardes, un traitement que les textes n'annoncent pas.

### 12.4 Le jour J

Dans l'ordre, à l'heure annoncée, en notant l'heure de chaque étape. Jusqu'à l'étape 6, le site ne parle pas au nouveau serveur : seul un client qui en connaît l'adresse l'atteint, sans compte ouvert (la cible est vide jusqu'à l'étape 3) et, hors des étapes 4 et 5, sans pouvoir en créer (`FACTURX_INSCRIPTIONS=0`, 5, 6). Les contrôles des étapes 3 et 5 verraient un compte de trop.

1. **Le compte en maintenance, Supabase fermé aux écritures.** Gestes éprouvés avant sur un projet d'essai (12.1), réouverture comprise (12.6, 1) :
   - **le site** : dans Coolify, l'application du site, retirer les variables de construction `FACTURX_SUPABASE_URL` et `FACTURX_SUPABASE_KEY`, puis redéployer `main` (encore l'ancien code) : le Studio n'offre plus le compte ; le Studio sans compte et le validateur restent ;
   - **la clé publique du projet**, celle que le site utilisait (`FACTURX_SUPABASE_KEY`), mise hors service : une clé `anon` (ancienne clé, un JWT) par *Project Settings → API Keys → Legacy API keys → Disable legacy API keys* ; une clé `sb_publishable_…` en la supprimant (*API Keys*, menu de la clé, *Delete*). Sans elle, PostgREST, Auth et Storage refusent les requêtes du Studio. **Si la clé ne peut pas être mise hors service** (option absente, refus du tableau de bord), s'arrêter là et passer à 12.6 : sans elle, PostgREST écrit malgré la base en lecture seule (ci-dessous). Elle ne suffit pas pour les fonctions : elles tournent avec `verify_jwt = false`, vérifient la session avec la clé de service (`supabase/functions/_shared/contexte.ts`) et écrivent en SQL direct (`SUPABASE_DB_URL`, rôle `postgres`) ; c'est la base en lecture seule, ci-dessous, qui les arrête. **Noter laquelle** : le retour arrière la rétablit (12.6) ;
   - **les fonctions**, en plus : `FACTURX_ORIGINES=https://maintenance.invalid` (`supabase secrets set --env-file <fichier hors du dépôt>`, comme tous les secrets des fonctions) ; un navigateur ne peut plus les appeler (CORS), un client hors navigateur, si : la CORS n'est qu'une protection de plus ;
   - **la purge de nuit de Supabase**, suspendue pour la fenêtre, dans l'éditeur SQL du projet : `select cron.unschedule('purger-chaque-nuit');` (réponse `true`). Elle effacerait des comptes échus entre l'export et le transfert ;
   - **la base en lecture seule**, en dernier, dans l'éditeur SQL du projet. Toute nouvelle connexion (PostgREST, Auth, Storage, les fonctions, l'éditeur lui-même) ouvre alors ses transactions en lecture seule ; les connexions déjà ouvertes sont fermées, et se rouvrent en lecture seule :

     ```sql
     alter database postgres set default_transaction_read_only = on;
     select usename, pg_terminate_backend(pid)
       from pg_stat_activity
      where datname = 'postgres' and backend_type = 'client backend'
        and pid <> pg_backend_pid()
        and usename not in ('supabase_admin', 'supabase_replication_admin');
     ```

     On épargne `supabase_admin` et `supabase_replication_admin`, les rôles internes de la plateforme (supervision, réplication, tableau de bord) : `postgres` ne peut pas les fermer, et ils n'écrivent pas pour le Service. Tous les autres sont fermés : `authenticator` (PostgREST), `supabase_auth_admin` (Auth), `supabase_storage_admin` (Storage), `postgres` (les fonctions, l'ancien pool), `pgbouncer`. Ils se reconnectent d'eux-mêmes, en lecture seule. Le tableau de bord et `pg_dump` lisent toujours (essayé avec `pg_dump` 18 : l'export de l'étape 2 passe sur une base en lecture seule), de même que `transferer` et `controler`, qui ne font que lire la source (transactions `read only`). Une ligne `false` dans le résultat est une connexion qui n'a pas pu être fermée : la relancer, ou attendre qu'elle se ferme avant l'étape 2.

   Ce qu'on doit voir. **D'abord, la preuve du gel** (la base refuse d'écrire) :
   - dans l'éditeur SQL, une nouvelle session : `show default_transaction_read_only` → `on` ; `insert into public.clients default values` → *cannot execute INSERT in a read-only transaction* (`25006`) ;
   - **une fonction, avec une vraie session** : avant l'étape 1, se connecter au Studio avec un compte **sans demande de suppression en cours** (le vôtre, ou un compte d'essai : vérifier qu'il n'a pas d'écran d'annulation) et copier le jeton (`access_token` de la clé `sb-<ref>-auth-token` du `localStorage`) ; après le gel, `curl -s -w ' %{http_code}\n' -X POST -H "Authorization: Bearer <access_token>" -H 'Content-Type: application/json' -d '{"action":"annuler"}' https://<ref>.supabase.co/functions/v1/supprimer-compte`. `annuler` sur un compte sans demande ne change rien, même si le gel ne tenait pas ; sur un compte en délai de grâce, il retirerait la demande : d'où un compte sans demande. Attendu : `500` `{"code":"INTERNE",…,"details":{"requete":"<id>"}}` ; la fonction ne renvoie pas le détail, il est dans ses journaux (*Edge Functions → supprimer-compte → Logs*), à la ligne qui porte ce `requete` : une erreur de code `25006` (*cannot execute UPDATE in a read-only transaction*). **Un `401` ne prouve pas le gel** (le jeton refusé, la session expirée) : reprendre un jeton frais. Un `200` : le gel ne tient pas, s'arrêter (12.6).

   **Ensuite, la preuve que la clé est hors service** : elle seule arrête PostgREST, qui ouvre ses transactions d'écriture en `READ WRITE` explicitement et passe outre `default_transaction_read_only` (essayé sur la pile Supabase locale : une insertion par l'API REST, avec une clé valide, va jusqu'aux contraintes de la table) :
   - **PostgREST** : `curl -s -w ' %{http_code}\n' -X POST -H "apikey: <la clé>" -H "Authorization: Bearer <la clé>" -H 'Content-Type: application/json' -d '{}' https://<ref>.supabase.co/rest/v1/clients` → `401` (la clé hors service) ; jamais un `2xx` ;
   - **une fonction** : `curl -s -w ' %{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{}' https://<ref>.supabase.co/functions/v1/emettre` → `401` (sans session) ; avec le jeton d'une session ouverte avant l'étape 1 (`Authorization: Bearer <access_token>`, copié du `localStorage` du Studio, `sb-<ref>-auth-token`), un `401` ou une erreur qui cite la lecture seule (`25006`, *read-only transaction*), jamais un `2xx` ;
   - **Auth** : `curl -s -w ' %{http_code}\n' -X POST -H "apikey: <la clé>" -H 'Content-Type: application/json' -d '{"email":"gel@exemple.invalid","password":"gel-essai-1"}' https://<ref>.supabase.co/auth/v1/signup` → `401` ou une erreur, jamais un `200`.

   Le Studio de `https://facturxsdk.com` n'a plus de bouton de compte. Si une écriture passait malgré tout, le contrôle (étapes 3 et 5) la verrait comme un écart.
2. **L'export final de Supabase** (spec § 12, 4) : les données de `public` et `auth.users`, au format de `pg_dump` (`--format=custom`), archivées chiffrées, hors du dépôt, gardées jusqu'à la suppression du projet, le `15 janvier 2027`, puis détruites (12.7). `--schema` et `--table` ne se combinent pas (`--table` l'emporte) : les deux `--table` disent tout. La liste des tables de l'archive est écrite au passage, sans rien déchiffrer :

   ```sh
   read -rs MIGRATION_SOURCE_URL && export MIGRATION_SOURCE_URL
   pg_dump --format=custom --data-only --table='public.*' --table=auth.users "$MIGRATION_SOURCE_URL" \
     | tee >(pg_restore -l | grep 'TABLE DATA' > ~/facturx-supabase-<date>.tables.txt) \
     | age -r <age1… : la clé publique de 9> > ~/facturx-supabase-<date>.dump.age
   psql "$MIGRATION_SOURCE_URL" -Atc "select count(*) + 1 from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE'"
   wc -l < ~/facturx-supabase-<date>.tables.txt
   ```

   Ce qu'on doit voir : les deux nombres égaux (les tables de `public`, plus `auth users`), et `grep -c 'TABLE DATA auth users' ~/facturx-supabase-<date>.tables.txt` → `1`. Sinon, l'export est à refaire avant d'aller plus loin. `pg_dump` doit être de la version 17 au moins (`postgresql@18` sur la machine de l'éditeur convient).
3. **Le transfert puis le contrôle**, dans le terminal du conteneur `serveur` (12.5). **À savoir : `transferer` lit les fichiers par l'API S3 de Supabase Storage pendant que la base est en lecture seule.** Sur la pile Supabase locale, Storage liste et lit sous une base en lecture seule (et refuse d'écrire : `503 DatabaseReadOnly`) ; chez Supabase, c'est la répétition du gel qui le dit (12.1). Si elle a montré le contraire, suivre l'ordre de repli ci-dessous. D'abord, **la cible est vide** : dans le terminal de la base, `psql -X -U postgres -d facturx -Atc 'select count(*) from public.utilisateurs'` → `0` (sinon, un compte a été créé depuis le vidage du matin : s'arrêter, comprendre, vider, 12.3, étape 2, 5). Relever aussi, dans la source, le nombre de comptes, pour l'étape 5 : `psql "$MIGRATION_SOURCE_URL" -Atc 'select count(*) from auth.users'`. Puis `transferer`, puis **aussitôt** `controler`, **avant toute connexion au nouveau serveur** (une session dans la cible est un écart). `code 0` et `"nombreEcarts":0`, sinon 12.6. Garder ce terminal et ses variables ouverts : l'étape 5 relance le contrôle.
   **Si Storage ne lit plus sous la base en lecture seule** (décidé à la répétition du gel, 12.1), l'ordre de repli des étapes 1 à 3. Il repose sur un fait : chez Supabase, un fichier ne s'écrit qu'avec sa ligne dans `storage.objects` ; une base en lecture seule fige donc aussi les buckets.
   1. Le gel **sans** la base en lecture seule : le site sans compte, la clé hors service, la CORS des fonctions fermée, la purge de Supabase suspendue (12.4, 1). Le Studio ne peut plus rien écrire ; seul un client hors navigateur muni d'une session le pourrait encore, ce que l'étape suivante vérifie.
   2. **Les fichiers, copiés puis contrôlés**, base encore ouverte. Relever `H` dans l'éditeur SQL de Supabase, et non à l'horloge de la machine : `select now() - interval '5 minutes';` (la valeur rendue, en UTC). La requête de 3 compare `H` aux dates que la base de Supabase écrit dans `storage.objects` : une horloge locale en avance de quelques minutes laisserait passer un fichier écrit juste avant la copie ; les cinq minutes de marge couvrent aussi le temps entre la requête et la commande. Puis :

      ```sh
      node dist/migration-cli.js transferer --fichiers-seulement   # {"transfert":"fichiers seulement","fichiers":{…}}
      node dist/migration-cli.js controler --fichiers-seulement    # {"controle":"aucun écart","partie":"fichiers",…}
      ```

      Le premier vérifie que la cible est vide et que la source est celle qu'il connaît, copie les deux buckets et n'écrit rien dans la base cible ; le second compare les deux buckets objet par objet (présence, SHA-256, type).
   3. **La base en lecture seule** (12.4, 1, dernier point, avec ses vérifications). Puis, dans l'éditeur SQL de Supabase (une lecture, permise), aucun fichier écrit ou modifié depuis `H`, et le même nombre d'objets que le contrôle :

      ```sql
      select count(*) filter (where coalesce(updated_at, created_at) >= '<H>') as depuis_h,
             count(*) filter (where bucket_id = 'factures') as factures,
             count(*) filter (where bucket_id = 'fichiers') as fichiers
        from storage.objects where bucket_id in ('factures', 'fichiers');
      ```

      Attendu : `depuis_h` = `0`, `factures` et `fichiers` égaux au bilan `"fichiers"` du contrôle. Sinon, un fichier a bougé entre-temps : rendre la base aux écritures (12.6, 1, premier point seulement), vider les deux buckets de la cible (12.3, étape 2, 5) et reprendre en 2.
   4. L'export (étape 2), puis **la base seule** : `node dist/migration-cli.js transferer --base-seulement` (`"fichiers":null` : aucune lecture de Storage), et aussitôt `node dist/migration-cli.js controler --base-seulement` → `"aucun écart"`, `"partie":"base"`. Les deux moitiés valent le contrôle complet ; à l'étape 5, relancer `controler --base-seulement`, pas le contrôle complet, qui lirait Storage.

   Les deux options sont éprouvées par `serveur/test/migration.test.ts` (« ordre de repli ») : les fichiers seuls laissent la base cible vide, chaque moitié se contrôle sans écart, et un fichier déposé dans la source entre les deux passes échappe aux deux moitiés mais pas au contrôle complet. C'est ce trou que ferme la requête de 3.
4. **Le compte de test** (spec § 12, 5 et § 13), par le script `scripts/essai-bascule.mjs`, depuis la machine de l'éditeur (le dépôt à jour de la branche, `CGU_VERSION` comprise), contre le serveur, avec l'en-tête `Origin: https://facturxsdk.com` : le site ne pointe pas encore vers lui. **Le compte de test exige une inscription : ouvrir les inscriptions pour les étapes 4 et 5, et pour elles seules** : dans l'application `serveur`, `FACTURX_INSCRIPTIONS=1`, puis *Redeploy* (`migrer` n'a rien à appliquer ; `{"base":"ok"}` sur `/serveur/sante`). Le site ne pointant pas vers le serveur, seul un client qui en connaît l'adresse pourrait s'inscrire pendant ce temps : le compte de l'étape 5 le verrait. Une adresse neuve, que vous lisez (un alias `+essai`) :

   ```sh
   pnpm build                                  # le SDK : la facture d'essai passe par computeTotals
   export ESSAI_ORIGINE=https://facturxsdk.com
   read -r ESSAI_EMAIL && read -rs ESSAI_MDP && export ESSAI_EMAIL ESSAI_MDP
   node scripts/essai-bascule.mjs inscrire     # {"etape":"inscrire",…,"inscription":200}
   # l'e-mail de confirmation arrive : vérifier l'expéditeur (compte@ibird.dev) et SPF/DKIM/DMARC (6),
   # puis copier le lien du bouton, sans le suivre
   read -rs ESSAI_LIEN && export ESSAI_LIEN
   node scripts/essai-bascule.mjs parcourir
   unset ESSAI_MDP ESSAI_LIEN
   ```

   `parcourir` confirme l'adresse, se connecte, émet deux factures (le second numéro suit le premier), relit la liste et chaque facture, ouvre le PDF de la dernière par son URL signée chez R2 (un vrai PDF, avec l'en-tête CORS du site), demande la suppression du compte et se déconnecte. Ce qu'on doit voir : une ligne `{"etape":"parcourir",…,"confirmation":200,"connexion":200,"numeros":["F-…-0001","F-…-0002"],"factures":2,"pdf":{"hote":"<id-compte>.eu.r2.cloudflarestorage.com",…},"suppressionDemandee":true,"deconnexion":200}` et `code 0`. **Tout écart (une ligne `{"ecart":…}`, code 1) arrête la bascule** : 12.6.

   Puis le compte d'essai est purgé tout de suite, **par une passe ciblée** : la passe complète purgerait aussi les comptes de la copie dont le délai de 30 jours est échu, et le contrôle de l'étape 5 les compterait comme des écarts. Le bilan de `parcourir` donne `entrepriseId` :

   ```sh
   # dans le terminal de la base (psql n'interpole pas :'id' dans -c : l'entrée standard)
   psql -X -U postgres -d facturx -v ON_ERROR_STOP=1 -v id='<entrepriseId>' <<'SQL'
   update public.entreprises set suppression_demandee_le = now() - interval '31 days'
    where id = :'id' and suppression_demandee_le is not null;
   SQL
   # → UPDATE 1
   # dans le terminal du conteneur serveur
   node dist/purger-cli.js --entreprise <entrepriseId>                    # {"comptes":1,…,"echecs":0}
   ```

   La passe ciblée ne fait que cette entreprise : ni balayage des fichiers, ni limites de débit, ni sessions expirées. Les comptes échus de la copie partent à la première passe de nuit après la réouverture ; leur nombre se lit dans la source, en lecture seule : `select count(*) from public.entreprises where suppression_demandee_le < now() - interval '30 days'` (le `"comptes"` attendu cette nuit-là).
5. **Le contrôle, une dernière fois**, dans le terminal de l'étape 3 : `node dist/migration-cli.js controler` (dans l'ordre de repli, `controler --base-seulement`) → `code 0`, `"nombreEcarts":0`. Le compte d'essai purgé, sa session fermée, la cible est de nouveau celle du transfert : aucune session (`select count(*) from public.sessions` → `0`), aucune facture de plus, et **autant de comptes que la source** : `select count(*) from public.utilisateurs` égal au nombre relevé à l'étape 3 dans `auth.users` (le compte d'essai, créé puis purgé, n'y est plus ; un compte de plus est une inscription venue d'ailleurs). Un écart : 12.6. Puis **refermer les inscriptions** : `FACTURX_INSCRIPTIONS=0`, *Redeploy*, et le `curl` de 6 → `403` `INSCRIPTIONS_FERMEES`. C'est la dernière étape avant que le site pointe vers le serveur.
6. **Le site pointé vers le serveur** : `pnpm verifier:marqueurs` vert sur la branche (12.1). **Avant la fusion**, dans Coolify, l'application du site reçoit (ou garde) `FACTURX_COMPTE=1` et `FACTURX_S3_PUBLIC` (7) : changer une variable ne redéploie rien, et le déploiement que la fusion déclenche se construit alors avec le compte, donc avec le filet ci-dessous (sans `FACTURX_COMPTE`, le filet ne joue pas et les marqueurs 16 décembre 2026 et `2026-12` de la politique de confidentialité, hors des blocs du compte, seraient publiés). Puis fusionner la branche dans `main`. Filet : construit avec `FACTURX_COMPTE=1`, le site refuse de se publier tant qu'un marqueur `[[…]]` reste dans `site/` (`scripts/publier-site.mjs`, « publication refusée : des marqueurs [[…]] restent dans … », qui renvoie à `pnpm verifier:marqueurs`) : le déploiement échoue et l'ancien site reste en ligne. Après la fusion : les pages légales de la version `2026-12` sont publiées avec elle, le jour où elles prennent effet. Dans Coolify, l'application `serveur` passe sur la branche `main` (5). Redéployer le serveur ; le site, s'il ne s'est pas déjà redéployé avec la fusion, ensuite. Ce qu'on doit voir : `https://facturxsdk.com/cgu/` à la version `2026-12`, et sur le Studio, la connexion avec votre propre compte repris : ses factures et leurs PDF sont là (sa première connexion convertit son empreinte, ce que le contrôle admet). Dès ce moment, d'autres comptes peuvent se connecter : un retour arrière se décide en comptant d'abord leurs sessions (`select count(*) from public.sessions`) ; leurs écritures seraient perdues.
7. **La réouverture** : les inscriptions ouvertes (`FACTURX_INSCRIPTIONS=1` dans l'application `serveur`, *Redeploy* ; le `curl` de 6 **sans** `"cgu_version"` dans le corps répond alors `400` `CGU_ABSENTES`, et non plus `403` : la fermeture se vérifie avant les CGU, et rien n'est créé) ; la tâche `purge` de l'application `serveur` activée (5, 8) ; rien n'est plus écrit dans Supabase. Le retour arrière n'est plus possible : un problème se corrige sur le nouveau serveur.

### 12.5 Migration depuis Supabase

L'outil de la bascule, `node dist/migration-cli.js` (`serveur/src/migration/`), dans l'image du serveur. La bascule (12.3 et 12.4) dit **quand** le lancer (Supabase fermé aux écritures, le site encore sur Supabase) ; ici, **comment**.

- **`transferer`** copie, dans cet ordre : les fichiers des buckets `factures` et `fichiers` de Supabase vers `facturx-factures` et `facturx-fichiers` (avec leur type ; un objet déjà là et identique, par SHA-256, est compté `deja`, un objet différent arrête tout), puis la base **en une seule transaction** : `auth.users` vers `utilisateurs` et `comptes_auth` (empreintes bcrypt reprises telles quelles, converties en scrypt à la première connexion), puis les tables métier avec leurs identifiants. Un échec ne laisse **rien** dans la base cible ; on corrige et on relance la même commande (les fichiers déjà copiés sont reconnus). Il refuse, sans rien écrire, une cible qui a déjà des comptes ou des entreprises, une source dont les tables ne sont pas celles qu'il connaît, et des comptes intransférables : deux adresses identiques à la casse près, un compte sans adresse, supprimé, anonyme ou sans version de CGU. Il les cite par identifiant ; on règle le cas dans Supabase, puis on relance.
- **`controler`** compare la source et la cible (spec § 13) : lignes de chaque table et chaque ligne champ par champ, une clé en double, chaque utilisateur avec son empreinte et sa confirmation, `sessions`, `verifications` et `entreprises_purgees` vides, par entreprise le nombre de factures, la somme des TTC et le dernier numéro, la numérotation, et chaque objet des deux buckets par SHA-256 et type. **Code 1 au premier écart : la bascule s'arrête.** Un écart cite la table, la clé, le champ et les deux valeurs ; les adresses, noms, empreintes et contenus sont masqués. À lancer juste après `transferer`, **avant toute connexion** au nouveau serveur : une session ouverte ou une facture émise sont des écarts. Seule une empreinte bcrypt devenue une empreinte scrypt de Better Auth, au format exact, est admise (comptée dans `empreintesConverties`).
- **`--fichiers-seulement` et `--base-seulement`**, pour `transferer` comme pour `controler` : l'ordre de repli de 12.4, si Supabase Storage ne lit plus sous une base en lecture seule. Les fichiers d'abord (copiés, puis contrôlés), la base ensuite, sans lire Storage ; les deux moitiés valent le transfert et le contrôle complets.

Les deux écrivent **une ligne JSON** : le rapport (`utilisateurs`, `nonConfirmes`, `sansMotDePasse` — identifiants des comptes sans mot de passe, qui passeront par « mot de passe oublié » —, `sansEntreprise`, `lignes`, `fichiers`, `declencheursSuspendus`, `sansCible` — ce que Supabase tenait sans place dans la cible : sessions, jetons, identités, journal d'audit, liens en cours, objets du bucket `polices` sous `bucket_polices`), ou le bilan du contrôle (`nombreEcarts`, les 200 premiers `ecarts`). Ni URL, ni clé, ni adresse ; une erreur de la base ou du stockage ne donne que son nom et son code.

Ce qu'il faut :

- **La source** : la connexion **directe** de Supabase (*Project Settings → Database → Connection string → Direct connection*, port 5432, rôle `postgres`), pas le pooler ;
- **la cible** : `postgres://facturx_proprietaire:<mot de passe>@<hote-db>:5432/facturx`, migrations appliquées (5, `migrer`) ;
- **les clés S3 de Supabase Storage** : *Project Settings → Storage → S3 Connection* : l'adresse (`https://<ref>.supabase.co/storage/v1/s3`), la région du projet, et une clé d'accès créée pour l'occasion (à révoquer ensuite) ;
- les buckets R2 : les variables `S3_*` du serveur (5), déjà posées dans son conteneur.

Dans le terminal du conteneur `serveur` (Coolify, *Terminal*), les secrets saisis sans écho :

```sh
read -rs MIGRATION_SOURCE_URL      # postgresql://postgres:…@db.<ref>.supabase.co:5432/postgres
read -rs MIGRATION_CIBLE_URL       # postgres://facturx_proprietaire:…@<hote-db>:5432/facturx
read -r SOURCE_S3_CLE
read -rs SOURCE_S3_SECRET
export MIGRATION_SOURCE_URL MIGRATION_CIBLE_URL SOURCE_S3_CLE SOURCE_S3_SECRET
export SOURCE_S3_ENDPOINT=https://<ref>.supabase.co/storage/v1/s3 SOURCE_S3_REGION=<région>
node dist/migration-cli.js transferer
node dist/migration-cli.js controler; echo "code $?"
```

`--source <url>` et `--cible <url>` existent aussi, mais une option se lit dans la liste des processus : préférer les variables. Une commande, un drapeau ou une option inconnus (`--base-seul` pour `--base-seulement`), ou une option sans sa valeur, sont refusés avec la ligne d'usage et le code `2`, sans rien lire ni écrire ; de même pour `purger-cli.js`, qui n'accepte que `--entreprise <id>`. `SOURCE_S3_BUCKET_FACTURES` et `SOURCE_S3_BUCKET_FICHIERS` changent les noms des buckets de Supabase (`factures` et `fichiers` par défaut). Le bucket `polices` de Supabase n'est pas repris : les polices du Studio sont servies avec le site.

Ce qu'on doit voir : `{"transfert":"fait",…}` avec `lignes` et `fichiers` aux chiffres attendus, puis `{"controle":"aucun écart","nombreEcarts":0,…}` et `code 0`. Tout autre résultat arrête la bascule.

**Essayer en local** : `FACTURX_MIGRATION_TESTS=1 pnpm --filter facturx-serveur exec vitest run test/migration.test.ts`, la pile Supabase (`pnpm compte:start`) et la pile Compose allumées. La source y est une base jetable au schéma exact de Supabase, sur son Postgres, et les fichiers passent par son point S3.

### 12.6 Le retour arrière

Possible jusqu'à la réouverture (12.4, 7), et seulement jusque-là : Supabase n'a pas été touché, sinon fermé.

1. Rouvrir Supabase, dans l'ordre inverse de 12.4, 1 :
   - la base rendue aux écritures, d'abord, dans l'éditeur SQL du projet. La session de l'éditeur est elle-même en lecture seule : la première instruction la libère, sans quoi `alter database` est refusé (essayé sur Postgres 17) :

     ```sql
     set default_transaction_read_only = off;
     alter database postgres reset default_transaction_read_only;
     ```

     puis fermer les connexions ouvertes pendant le gel, pour qu'elles se rouvrent en écriture (la requête `pg_terminate_backend` de 12.4, 1) ; `show default_transaction_read_only` → `off` dans une nouvelle session ;
   - la purge de nuit replanifiée : rejouer, dans l'éditeur SQL du projet, l'instruction `select cron.schedule('purger-chaque-nuit', …)` de `supabase/migrations/20261104000600_purge.sql` (la rejouer ne la double pas) ; `select jobname, schedule from cron.job` la montre ;
   - la clé publique rétablie : les anciennes clés réactivées (*Legacy API keys → Re-enable*), ou, si une clé `sb_publishable_…` a été supprimée, une nouvelle créée (*API Keys → Create new publishable key*) : sa valeur change, et c'est elle que reçoit `FACTURX_SUPABASE_KEY` ci-dessous ;
   - `FACTURX_ORIGINES=https://facturxsdk.com` pour les fonctions (par `--env-file`).
2. Redéployer l'ancien site : `main` d'avant la fusion (annuler la fusion, ou déployer son commit dans Coolify), avec `FACTURX_SUPABASE_URL` et `FACTURX_SUPABASE_KEY`, sans `FACTURX_COMPTE` ni `FACTURX_S3_PUBLIC`.
3. Vider la base et les buckets de Coolify (12.3, étape 2, 5) avant de réessayer, et refermer les inscriptions si elles sont ouvertes (`FACTURX_INSCRIPTIONS=0`, *Redeploy*, 5, 6).
4. La date annoncée est passée : un court e-mail aux comptes dit que la bascule est reportée, et la nouvelle date, au moins 30 jours plus tard si les textes de la version `2026-12` n'ont pas été publiés (D78 ; ils ne l'ont pas été tant que la branche n'est pas fusionnée).

### 12.7 Après la réouverture

- **Le jour même** : révoquer la clé S3 de Supabase Storage créée pour le transfert ; copier l'archive de l'export final (`~/facturx-supabase-<date>.dump.age`, et sa liste de tables) sur un support hors ligne, puis l'effacer de la machine. Elle ne sert qu'à vérifier le changement ou à un retour en arrière forcé, et sa date de destruction est fixée : le `15 janvier 2027`, avec le projet (ci-dessous ; les textes et le registre le disent). Ce n'est pas une sauvegarde (D77). Vérifier le lendemain l'exécution de `purge` (réussie). La tâche `sauvegarde` reste non planifiée tant que D77 tient (9).
- **Le dépôt** (tâche 18 du plan) : retirer `supabase/`, `.github/workflows/compte-deploy.yml`, `sauvegarde.yml`, `scripts/sauvegarde.sh`, `scripts/restaurer.sh`, `compte-polices.mjs`, `compte-preparer.mjs` et leurs tests, les scripts `compte:*` de Supabase, le job `compte` de `ci.yml` (`pnpm compte:test:supabase`, gardé jusque-là), et l'outil de migration (`serveur/src/migration/`), qui dépend de la pile Supabase ; le `LICENSE` racine dit alors que `serveur/` est sous AGPL. Puis, dans GitHub, les secrets `SUPABASE_*`, `SAUVEGARDE_S3_*` (et les anciens `SCALEWAY_*`, s'ils ont été posés), `SAUVEGARDE_DB_URL` et `AGE_RECIPIENT`, et la variable `SAUVEGARDE_ACTIVE`.
- **Le `15 janvier 2027`** (30 jours après la bascule) : la suppression du projet Supabase par l'éditeur (*Project Settings → General → Delete project*), la révocation du jeton `SUPABASE_ACCESS_TOKEN` (*Account → Access Tokens*), et **la destruction de l'archive de l'export final** sur son support hors ligne. Aucun nouvel export : la copie figée chez Supabase et son archive disparaissent le même jour, comme l'annoncent les textes. Le registre (`docs/registre.md`, section 4) ne garde alors Supabase que comme historique.

## Annexe : la mesure locale de D74 (tâche 2, 6 novembre 2026)

Les chiffres sont dans D74. Voici les sorties brutes auxquelles elle renvoie. La fonction de mesure de la tâche 2 chronométrait le même rendu que `supabase/mesure-rendu/fonction/index.ts`, qui la reprend (avec, en plus, le logo, `modules_ms` et les modules de `emettre`) ; elle était servie par `supabase functions serve` (CLI 3.0.0, edge runtime 1.77.9, Docker sur un Mac), avec les polices Geist en base64 dans le corps.

Les deux essais préliminaires, avant la forme finale de la fonction (seuls `premier` et les statistiques existaient). Le tout premier appel après la création du conteneur, un rendu de 50 lignes :

```
{"requete":1,"decodage_polices_ms":56.4,"total_ms":708.6,"memoire":{"rss":0,"heapTotal":32313344,"heapUsed":28125504,"external":5780313},"lignes_50":{"n":1,"min":613.8,"mediane":613.8,"p95":613.8,"max":613.8,"brut":[613.8],"premier":613.8,"pdf_octets":149255,"pages":3}}
{"client_time_total_s":1.604861,"http_code":200}
```

La requête suivante (20 rendus de chaque taille) a été coupée par le runtime : `{"code":"WORKER_LIMIT",…}`, HTTP 546, après 3,07 s ; limite douce de CPU franchie à +1,02 s, limite dure à +3,04 s. Le worker neuf qui l'a suivie, trois rendus de 50 lignes :

```
{"requete":1,"decodage_polices_ms":28.4,"total_ms":957.9,"memoire":{"rss":0,"heapTotal":36507648,"heapUsed":33304520,"external":6666088},"lignes_50":{"n":3,"min":184.2,"mediane":234.3,"p95":500.7,"max":500.7,"brut":[500.7,234.3,184.2],"premier":500.7,"pdf_octets":149255,"pages":3}}
{"client_time_total_s":1.245040,"http_code":200}
```

Les séries. Froid, un rendu sur un worker neuf, trois fois par taille (ms ; durée vue du client) : 50 lignes 396,0 (0,72 s), 400,2 (0,70 s), 395,0 (0,69 s) ; 2 lignes 314,5 (0,63 s), 353,3 (0,65 s), 287,2 (0,56 s). À chaud, dix requêtes de trois rendus par taille ; `rang` est le rang du premier rendu du lot dans la vie de son worker :

```
50 lignes                                          2 lignes
requete=2 rang=1 brut=[280.7,184.6,274.6]          requete=1 rang=0 brut=[303.3,133.8,127.7]
requete=1 rang=0 brut=[398.4,280.3,190.6]          requete=2 rang=3 brut=[136.2,122.7,113.4]
requete=1 rang=0 brut=[408.7,244.9,207.7]          requete=1 rang=0 brut=[267.9,142.1,138.4]
requete=2 rang=3 brut=[255.4,182.7,241.6]          requete=2 rang=3 brut=[212,133.8,112.4]
requete=1 rang=0 brut=[352.7,197.1,177.6]          requete=1 rang=0 brut=[400.6,138.1,131.6]
requete=2 rang=3 brut=[211.6,175.7,164.4]          requete=2 rang=3 brut=[146.5,139.4,116.5]
requete=1 rang=0 brut=[371,210.9,182.6]            requete=1 rang=0 brut=[320.8,134.3,137.2]
requete=2 rang=3 brut=[217.2,230.8,180.1]          requete=2 rang=3 brut=[170.2,162.5,143]
requete=1 rang=0 brut=[366,198.2,180.6]            requete=1 rang=0 brut=[303.1,138.4,128.9]
requete=2 rang=3 brut=[230.2,181.5,185.8]          requete=2 rang=3 brut=[141.5,127.9,112.2]
```

Agrégés (rendus de rang 1 ou plus, les 20 premiers) : 50 lignes, médiane 209,3 ms, p95 280,3 ms, max 280,7 ms ; 2 lignes, médiane 136,7 ms, p95 170,2 ms, max 212,0 ms. Les 30 rendus de la série de 50 lignes, froids compris : p95 398,4 ms. Décodage des polices, hors chronomètre : de 16,5 à 45,0 ms sur les 26 requêtes des séries ; `heapUsed` de 22,8 à 34,5 Mo (`rss` vaut 0 dans ce runtime).
