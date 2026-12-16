# Quitter Supabase : Postgres sur Coolify et un serveur Node — design

*14 décembre 2026. Validé par l'éditeur le 14 décembre 2026, les valeurs marquées **(à valider)** adoptées telles que proposées. Préalable de la spec `2026-12-14-api-et-abonnements-design.md` (§ 12), validée le même jour.*

## 1. Intention

Le compte du Studio tourne sur un projet Supabase au plan Free (D75). L'éditeur crée une base Postgres sur son Coolify et veut y déplacer la base, avant d'ouvrir l'API payante. Les raisons : ne pas payer le plan Pro (25 $ par mois) pour éviter la mise en pause d'un projet inactif, tout héberger au même endroit que le site, et servir l'API depuis un serveur sans le budget CPU des Edge Functions.

Supabase fournit bien plus que Postgres : connexion des comptes, accès direct du navigateur à la base (PostgREST), stockage des fichiers, fonctions serveur et tâche de nuit. Ce chantier remplace tout cela par **un serveur Node à nous**, sans rien changer à ce que voit l'utilisateur.

**Succès** : les comptes existants se reconnectent avec leur mot de passe et retrouvent tout ; chaque facture émise reste identique, octet pour octet (base et PDF) ; plus aucun appel à Supabase ; le projet Supabase supprimé à la fin.

## 2. Objectifs, non-objectifs, anti-objectifs

**Objectifs**

- Le même service qu'aujourd'hui : inscription, confirmation, connexion, réinitialisation, changement d'adresse et de mot de passe ; brouillons, clients, catalogue, profil, numérotation ; émission, import, relances, paiements, tableau de bord, export, suppression du compte et purge.
- Toutes les règles juridiques de la base inchangées : factures et relances figées, numérotation qui ne recule pas, paiements bornés, avoirs dans la devise de la facture.
- Le serveur prêt à recevoir l'API de la spec suivante (`/v1`).

**Non-objectifs**

- Changer l'interface du Studio, les gabarits de relance, les règles d'émission.
- La connexion par Google ou autre fournisseur, la double authentification.
- La haute disponibilité : un seul serveur, une seule base.

**Anti-objectifs**

- Une facture émise modifiée, perdue ou renumérotée par la migration.
- Un compte qui doit recréer son mot de passe (sauf s'il le veut).
- Une période où les données sont écrites dans les deux bases.
- Affaiblir l'isolation entre entreprises. Aujourd'hui, ce que le navigateur lit et écrit est filtré par la base (RLS), et les fonctions serveur, qui se connectent en superutilisateur, choisissent l'entreprise d'après la session. Demain, ce sera au moins aussi strict (§ 7).

## 3. Ce qui existe

D'après le relevé du dépôt (14 décembre 2026) :

- **Base** : 8 migrations, 9 tables sous RLS. Toutes les règles passent par `mes_entreprises()`, qui lit `auth.uid()`. Un déclencheur sur `auth.users` crée l'entreprise, le membre et la numérotation à l'inscription (CGU exigées). Les déclencheurs de protection comparent `current_user` aux rôles `anon` et `authenticated`. Les factures sont lisibles mais jamais écrites par le navigateur.
- **Stockage** : buckets `factures` (privé), `fichiers` (privé, 2 Mio, png, jpeg, ttf), `polices` (public), avec des règles sur `storage.objects`.
- **Tâche de nuit** : `pg_cron` et `pg_net` appellent `purger`, avec un secret lu dans `vault`.
- **Fonctions** : `emettre`, `importer`, `relancer`, `supprimer-compte`, `purger`, environ 3 000 lignes en Deno. Elles parlent à Postgres par la bibliothèque `postgres` (comme un serveur Node le ferait) et à Supabase par `supabase-js` pour vérifier la session et lire ou écrire les fichiers.
- **Studio** : environ 8 700 lignes dans `compte/`. La connexion passe par `supabase-js` (une dizaine d'appels), les données par une trentaine d'appels PostgREST concentrés dans `persistence.ts`, `suivi.ts`, `export.ts` et `index.ts`, les fichiers par le stockage, l'émission et les relances par `functions.invoke`.
- **Tests** : pgTAP (7 fichiers) qui simulent un utilisateur par `request.jwt.claims` et `set local role authenticated` ; tests Deno des fonctions ; tests Vitest du Studio contre les fonctions servies.
- **Exploitation** : déploiement par `compte-deploy.yml` ; sauvegarde de nuit par `sauvegarde.yml` (`pg_dump` des données et de `auth.users`, copie des buckets, chiffrement `age`, dépôt chez Scaleway, 12 semaines).
- **Courriels** : Brevo pour les relances ; les e-mails de connexion sont les modèles par défaut de Supabase.

## 4. Approches envisagées

| | Approche | Ce qu'elle apporte | Ce qu'elle coûte |
|---|---|---|---|
| — | Héberger Supabase sur Coolify | Presque aucun code à changer | Écartée par l'éditeur : il veut un Postgres seul |
| **A** | Postgres + un serveur Node (Hono) + une bibliothèque d'authentification éprouvée (**Better Auth**) | Inscription, confirmation, sessions, réinitialisation et limites de débit déjà faites et revues ; tables dans notre base | Une dépendance de plus ; ses tables à elle, à relier aux nôtres |
| B | Postgres + un serveur Node, authentification écrite à la main | Aucune dépendance, tout est lisible | Le code le plus sensible du service, écrit et maintenu par nous seuls |

**Proposé : A.** L'authentification est l'endroit où une erreur coûte le plus cher et où le code maison apporte le moins.

## 5. Le serveur

- **`serveur/`**, Node 22, TypeScript, Hono, sous AGPL-3.0-or-later comme `supabase/` aujourd'hui (D73). Une image Docker, déployée par Coolify à chaque push sur `main`, sur le même réseau privé que Postgres.
- **Une seule origine pour le Studio.** Le proxy de Coolify envoie `https://facturx.ibird.dev/serveur/*` au conteneur, et le reste au site comme aujourd'hui **(à valider)**. Sans requête d'une origine à l'autre, plus de CORS. Les cookies sont propres à l'hôte, `Secure`, `HttpOnly` et `SameSite=Strict`. L'API publique de la spec suivante est servie par le même conteneur sur `api.facturx.ibird.dev`.
- **Les fonctions deviennent des routes**, leur code repris presque tel quel : `Deno.serve` → routes Hono, `Deno.env` → `process.env`, `supabase-js` (fichiers) → client S3, vérification du jeton → session. Le SDK s'importe depuis le workspace pnpm : `compte:preparer` et `_vendor/` disparaissent.

| Aujourd'hui | Demain |
|---|---|
| `functions/v1/emettre` | `POST /serveur/emettre` |
| `functions/v1/importer` | `POST /serveur/importer` |
| `functions/v1/relancer` | `POST /serveur/relancer` |
| `functions/v1/supprimer-compte` | `POST /serveur/compte/suppression` |
| `functions/v1/purger` | commande `node dist/purger-cli.js`, lancée par une tâche planifiée de Coolify (§ 9) |

- **Les lectures et écritures libres du Studio** (PostgREST aujourd'hui) deviennent des routes REST sous `/serveur/donnees/…`, une par usage réel relevé au § 3 : profil, numérotation, brouillons (avec la `version` optimiste), clients, produits, factures, `suivi_factures`, paiements, relances, `tableau_de_bord`, export. Pas de couche générique qui rouvrirait l'accès à n'importe quelle table.
- **Protection des requêtes.** Toute requête qui modifie quelque chose vérifie l'en-tête `Origin`, en plus du `SameSite=Strict`. Corps limités comme aujourd'hui (10 Mio pour l'émission).

## 6. L'authentification

- **Better Auth** **(à valider)**, dans le serveur, sur notre Postgres : e-mail et mot de passe, confirmation obligatoire avant d'émettre (comme aujourd'hui), réinitialisation, changement d'adresse confirmé, sessions en base par cookie, limites de débit intégrées.
- **Les identifiants restent les mêmes.** La table des utilisateurs garde les UUID de `auth.users`. `membres.user_id`, `paiements.cree_par` et `factures.emise_par` ne changent pas.
- **Les mots de passe se reprennent.** Supabase stocke des empreintes bcrypt (`$2…`), Better Auth des empreintes scrypt. Ses fonctions de hachage sont remplacées : une empreinte `$2…` est vérifiée en bcrypt, puis remplacée par une empreinte scrypt à la première connexion réussie. Les tables de Better Auth (utilisateur, compte, session, vérification) reçoivent les UUID de `auth.users`. `auth.identities` n'est pas reprise : pour une connexion par e-mail, elle ne dit rien que `auth.users` ne dise déjà. Les sessions en cours, elles, ne se reprennent pas : chacun se reconnecte une fois.
- **L'inscription** exige l'acceptation des CGU comme aujourd'hui. Le déclencheur qui crée l'entreprise, le membre et la numérotation est conservé, posé sur la nouvelle table des utilisateurs, et lit la version des CGU dans une colonne au lieu de `raw_user_meta_data`.
- **Le changement d'adresse** se confirme comme aujourd'hui depuis l'ancienne et la nouvelle adresse. Un changement en cours à la bascule est abandonné : l'ancienne adresse reste, et l'annonce le dit.
- **Les e-mails de connexion** (confirmation, réinitialisation, changement d'adresse) partent par Brevo depuis `compte@ibird.dev`, en français et en anglais. Ce sont nos propres modèles : ceux de Supabase disparaissent.
- Mot de passe : 8 caractères au moins, au lieu de 6 **(à valider)** ; les comptes existants ne sont pas forcés à en changer.

## 7. La base

- **Postgres 17** sur Coolify (créé par l'éditeur), joignable seulement depuis le réseau privé de Coolify, jamais exposé sur Internet.
- **Un nouveau socle de migrations** dans `serveur/migrations/`. Les migrations Supabase ne s'appliquent pas telles quelles : elles créent `storage.*`, `pg_cron`, `pg_net` et `vault`. Le premier fichier, `0001_socle.sql`, reprend le schéma actuel moins ce qui appartient à Supabase. Les suivants s'ajoutent comme aujourd'hui. Ils sont appliqués par une commande `pnpm serveur:migrer`, lancée par Coolify avant chaque démarrage, et notés dans une table `migrations`.
- **La RLS reste, et les tests aussi.** Trois rôles, aucun superutilisateur au quotidien :

| Rôle | Connexion | Droits | Emploi |
|---|---|---|---|
| `facturx_proprietaire` | non (migrations seulement) | propriétaire des tables, des fonctions `security definer` et des tables de Better Auth | `pnpm serveur:migrer` |
| `facturx_utilisateur` | non | les droits par colonne d'`authenticated` aujourd'hui, sous RLS | les routes `/serveur/donnees/…` |
| `facturx_systeme` | oui (`facturx_serveur` en est membre) | `BYPASSRLS`, lecture et écriture des tables, sans droit de modifier le schéma | émission, import, relances, purge, lecture de la session et des membres, Better Auth |

  - Pour une route de données, chaque transaction commence par `set local role facturx_utilisateur` et `set_config('facturx.utilisateur', <uuid de la session>, true)`. `mes_entreprises()` lit ce réglage au lieu d'`auth.uid()`.
  - Les rôles `anon` et `authenticated` des déclencheurs deviennent `facturx_utilisateur` ; les réglages `facturx.emission` et `facturx.purge` restent réservés au rôle système, comme ils l'étaient aux rôles non-API.
  - Les tests pgTAP changent seulement leur `tests.agir_comme()`, et doivent tous passer.
- **Ce que protège la base, et ce qu'elle ne protège pas.** C'est le même niveau qu'aujourd'hui. Une route de données qui oublie un filtre est arrêtée par la RLS. Les chemins système choisissent l'entreprise d'après la session, comme les Edge Functions aujourd'hui avec le superutilisateur. Un serveur compromis lit tout, comme un serveur qui détient aujourd'hui la clé de service. Les chemins système sont peu nombreux, nommés ci-dessus, et chacun a un test d'isolation entre deux entreprises.

## 8. Les fichiers

- **Scaleway Object Storage**, `fr-par` : un bucket privé `facturx-factures`, un bucket privé `facturx-fichiers`, distincts de celui des sauvegardes. Clés d'accès limitées à ces deux buckets **(à valider)**.
- **Mêmes chemins** : `{entreprise_id}/{facture_id}.pdf` et `{entreprise_id}/…`.
- **Plus d'accès direct du navigateur.** Les règles de `storage.objects` deviennent des contrôles du serveur :
  - un PDF se lit par une URL présignée de 60 secondes, délivrée seulement à un membre de l'entreprise ;
  - un logo ou une police se dépose par le serveur, qui contrôle la taille (2 Mio), le type réel du fichier et l'entreprise en cours de suppression ;
  - les fichiers de l'entreprise se listent, se téléchargent et se suppriment par le serveur, comme le Studio le fait aujourd'hui pour l'export et sa copie locale (`persistence.ts`) ; une suppression est refusée pendant la suppression du compte, comme aujourd'hui.
- **Le bucket `polices` disparaît.** Le serveur lit les polices du Studio depuis son image, copiées des mêmes paquets npm que le site.

## 9. Tâches de nuit, sauvegardes, journaux

- **Purge** : tâche planifiée de Coolify, chaque nuit à 03:17 (Europe/Paris), `node dist/purger-cli.js` dans le conteneur du serveur (note du 14 décembre 2026 : le commentaire de `0001_socle.sql` dit encore `dist/purger.js`, le fichier réel est `dist/purger-cli.js` ; une migration publiée ne se modifie pas, son empreinte est vérifiée). Plus de `pg_cron`, `pg_net`, `vault` ni secret HTTP. Elle supprime les comptes dont le délai de 30 jours est passé (tables, fichiers, utilisateur, sessions) et les PDF orphelins de plus d'un jour.
- **Sauvegarde** : le script actuel adapté (`pg_dump` de la base entière, copie des deux buckets, chiffrement `age`, dépôt chez Scaleway, 12 semaines). Il tourne en tâche planifiée de Coolify, au plus près de la base, et non plus dans GitHub Actions, qui n'atteindrait pas une base privée. `restaurer.sh` est adapté, et **une restauration complète est essayée avant la bascule**.
  *Note du 14 décembre 2026 (revue finale de la branche) : écart à ce paragraphe, par D77 et D79. Le script de sauvegarde et la restauration sont faits et éprouvés (`pnpm sauvegarde:test`, en CI), mais la tâche `sauvegarde` n'est pas planifiée : les textes ne promettent aucune sauvegarde (D77), et D79 garde cette promesse pour la sortie de Supabase. La restauration complète avant la bascule ne s'essaie donc que sur des données d'essai, jamais sur les données de production ; la planifier demande d'abord de l'annoncer dans les textes. `docs/compte.md`, 9, 10 et 12.3.*
- **Journaux** : ceux du conteneur, sans corps de requête, sans cookie, sans mot de passe ni jeton.

## 10. Développement local et tests

- **`docker compose`** remplace `supabase start` : Postgres 17 avec pgTAP, MinIO pour le stockage S3, Mailpit pour les e-mails.
- **Tests repris** : pgTAP sur le nouveau socle ; tests des fonctions Deno passés en Vitest contre le serveur ; tests Vitest du Studio contre le serveur. `pnpm compte:test` lance les trois.
- **CI** : les mêmes trois suites sur chaque push.
- `compte-deploy.yml`, `supabase/config.toml`, `compte:polices` et `compte:preparer` sont supprimés après la bascule. Le dossier `supabase/` aussi : l'historique git le garde.

## 11. Le Studio

- `supabase-js` est retiré. `compte/client.ts` devient un petit client `fetch` vers `/serveur/…`, qui renvoie les mêmes erreurs typées qu'aujourd'hui.
- Les appels sont remplacés là où ils sont (`index.ts`, `persistence.ts`, `suivi.ts`, `export.ts`, `emission.ts`, `import.ts`, `relances.ts`, `suppression.ts`, `connexion.tsx`).
- `session.ts` ne cherche plus la clé `sb-…-auth-token` dans le stockage local. Une session se devine par un cookie non `HttpOnly` (`facturx_connecte=1`), posé avec celui de session, pour garder le chargement différé du code du compte.
- `build-site.mjs` n'injecte plus l'URL et la clé de Supabase. Le compte est offert quand `FACTURX_COMPTE=1`.

## 12. La bascule

1. **Construire et tester** le serveur contre une copie des données de production, chargée dans la base locale.
2. **Répétition générale** sur la base Coolify : import, contrôles du § 13, puis la base est vidée.
3. **Annonce** aux comptes ouverts, par e-mail, quelques jours avant : une coupure d'une heure au plus **(à valider)**, et une reconnexion à prévoir.
   *Note du 14 décembre 2026 : l'accord de sous-traitance (D78) impose d'annoncer un nouveau sous-traitant au moins 30 jours avant qu'il prenne effet. L'annonce part donc à J-30 au moins, avant la répétition générale qui charge les données de production chez lui ; `docs/compte.md`, « La bascule ».*
4. **Jour J** :
   - le site passe en mode « compte en maintenance » : connexion fermée, Studio local intact ;
   - export final de Supabase (`public`, et `auth.users` : id, e-mail, empreinte, confirmation, date) ;
   - import, copie des buckets vers Scaleway, contrôles du § 13 ;
   - déploiement du site pointé vers le serveur ;
   - réouverture.
5. **Retour arrière** possible jusqu'à la réouverture, et seulement jusque-là : on redéploie l'ancien site, Supabase n'ayant pas été touché. Avant de rouvrir, seuls les contrôles du § 13 écrivent dans la nouvelle base, avec un compte de test supprimé ensuite. Après la réouverture, un problème se corrige sur le nouveau serveur : aucune écriture ne repart vers Supabase.
6. **Après 30 jours** sans incident, et une sauvegarde du nouveau serveur restaurée avec succès : le projet Supabase est supprimé, après un dernier export archivé.
   *Note du 14 décembre 2026 (revue finale de la branche) : écart par D77 et D79, comme au § 9. Sans sauvegarde planifiée, « une sauvegarde du nouveau serveur restaurée avec succès » est la restauration essayée sur des données d'essai avant la bascule. L'export final du jour J est archivé chiffré, hors ligne, puis détruit avec le projet, 30 jours après la bascule ; ce n'est pas une sauvegarde. `docs/compte.md`, 12.4 (2) et 12.7.*

## 13. Contrôles de la migration

Avant de rouvrir, comparés entre Supabase et la nouvelle base :

- le nombre de lignes de chaque table ;
- le nombre d'utilisateurs, chacun avec son empreinte et son état de confirmation ;
- par entreprise : le nombre de factures, la somme des TTC, le dernier numéro et la numérotation ;
- chaque PDF présent avec la même empreinte SHA-256 ;
- un compte de test qui se connecte, lit une facture, télécharge son PDF et en émet une nouvelle avec le numéro suivant.

Un seul écart arrête la bascule.

## 14. Documents à reprendre

- `docs/compte.md` : le guide d'exploitation est réécrit pour Coolify, Postgres, Scaleway et Better Auth.
- `docs/decisions.md` : une décision D76 (ou la suivante libre) enregistre la sortie de Supabase. Elle remplace D75 et les passages qui la citent.
- **Politique de confidentialité et CGU** : les sous-traitants changent (l'hébergeur du serveur Coolify remplace Supabase, Scaleway s'ajoute pour les fichiers). Le serveur Coolify est hébergé dans l'UE (confirmé par l'éditeur le 14 décembre 2026) : la promesse « données hébergées dans l'UE » tient. Le nom de l'hébergeur et le pays s'écrivent dans la politique avant la réouverture.

## 15. Laissé au constructeur

Le découpage exact des routes `/serveur/donnees/…` et leurs formats ; la bibliothèque S3 ; le détail du client `fetch` ; l'ordre des tâches, tant que la bascule reste la dernière ; la façon d'exécuter `tests.agir_comme()`.
