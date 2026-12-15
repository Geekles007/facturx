# API par clé et abonnements mensuels — design

*14 décembre 2026. Validé par l'éditeur le 14 décembre 2026. Les valeurs marquées **(à valider)** sont adoptées telles que proposées ; elles restent signalées parce qu'elles se règlent sans toucher au design.*

*Mis à jour le 14 décembre 2026 : la base quitte Supabase pour un Postgres sur Coolify (choix de l'éditeur). L'API est donc servie par un serveur Node sur Coolify (§ 4, § 10), et la sortie de Supabase devient un préalable (§ 12). Paliers revus d'après facturxapi.com (§ 8).*

*Mis à jour le 15 décembre 2026, après une étude des API concurrentes (Pennylane, Sellsy, Axonaut, Qonto, Stripe, Invoice Ninja, Iopole, B2Brouter, Invopop, FactPulse, micro-API JSON → Factur-X) : nouvelle route `POST /v1/validations` avec son propre quota (§ 6, § 8) ; champ `paiement` à l'émission (§ 6) ; `client.id` retiré, l'acheteur étant toujours envoyé en entier (§ 6). Choix de l'éditeur.*

## 1. Intention

Un développeur ou un logiciel (site e-commerce, ERP maison, outil no-code) envoie **un JSON** décrivant une facture, avec une **clé d'API**, et reçoit en retour **la facture émise** : son numéro, ses totaux et son PDF Factur-X. Il n'a pas besoin de connaître EN 16931 ni le SDK : le contrat est court, documenté, et le serveur fait le reste (identité du vendeur, calculs, numérotation, validation, PDF).

L'API est la première chose **payante** de facturx : un abonnement mensuel ouvre un quota de factures émises par l'API. C'est le sous-projet 3 de la spec des comptes (« Abonnement »), avancé et centré sur l'API.

**Mesure du succès.** Des comptes payants, et des factures émises par l'API chaque mois. Calculé en SQL, sans traceur, comme les indicateurs des comptes.

## 2. Ce qui existe et sur quoi on s'appuie

- Un compte = une entreprise, avec son profil vendeur (SIREN, TVA, adresse, IBAN, conditions de paiement), ses clients et sa numérotation (`entreprises`, `clients`, `numerotation`).
- L'Edge Function `emettre` (aujourd'hui sur Supabase, demain dans le serveur, § 12) fait déjà tout le travail juridique : transaction, verrou de numérotation, contrôle des dates, premier numéro libre, `validateInvoice`, PDF Factur-X, dépôt dans le bucket `factures`, facture immuable. Elle part d'un brouillon et d'une `Invoice` construite par le Studio.
- Le tableau de bord, les paiements et les relances s'appliquent à toute ligne de `factures` : une facture émise par l'API y apparaît sans rien de plus.

Ce qui manque : une authentification par clé, un contrat JSON simple traduit en `Invoice` **côté serveur**, et l'encaissement d'un abonnement.

## 3. Objectifs, non-objectifs, anti-objectifs

**Objectifs (v1)**

- Clés d'API créées, listées et révoquées depuis le Studio (mode compte).
- `POST /v1/factures` : JSON en entrée, facture émise en sortie, rejouable sans doublon.
- Lecture d'une facture et de son PDF, liste des factures, quota restant.
- Une facture déjà payée à l'émission (site e-commerce) le dit dans le même appel : elle naît payée.
- `POST /v1/validations` : valider un fichier existant (PDF Factur-X, XML CII ou UBL) contre les règles du SDK et les schematrons officiels, sans rien conserver.
- Un mode **test** gratuit, sans valeur juridique, pour intégrer avant de payer.
- Abonnement mensuel à paliers, payé en ligne, qui fixe le quota du mois.
- Une page de documentation publique du contrat, avec un schéma OpenAPI.

**Non-objectifs (v1)**

- Webhooks, route de paiement après coup (`POST /v1/factures/{id}/paiements`, v1.1), route des clients (`client.id`, `GET /v1/clients`), contrôle PDF/A-3 du fichier validé (veraPDF), envoi de la facture au client par e-mail, transmission à une PA (sous-projet 2), facturation au-delà du quota (dépassement payant), bibliothèques clientes, OAuth, plusieurs entreprises par compte.
- Exposer le modèle `Invoice` complet du SDK en entrée (porte de sortie « avancée ») : possible plus tard, pas en v1.

**Anti-objectifs (ce qui serait un échec même si ça marche)**

- Une facture émise par l'API qui contourne une règle d'`emettre` (date, numérotation continue, validation). L'API est une autre porte d'entrée, pas un autre chemin juridique.
- Une clé lisible en base ou dans un journal.
- Un client facturé alors que le service ne peut pas émettre (projet en pause, quota mal compté).

## 4. Approches envisagées

La base quitte Supabase pour un Postgres sur Coolify (choix de l'éditeur, § 12). Les Edge Functions partent avec Supabase : l'API est servie par un serveur à nous.

| | Approche | Ce qu'elle apporte | Ce qu'elle coûte |
|---|---|---|---|
| **A** | Un seul serveur Node (Hono) sur Coolify, qui sert l'API publique **et** les routes privées du Studio ; le cœur d'émission d'`emettre` y est repris une fois | Un seul chemin d'émission pour le Studio et l'API ; pas de budget CPU ni de démarrage à froid ; même machine que Postgres | Tout le serveur est à écrire et à exploiter (§ 12) |
| B | Deux serveurs : un pour le Studio, un pour l'API publique | Une panne ou une surcharge de l'API ne touche pas le Studio | Le cœur d'émission dans deux déploiements, deux choses à surveiller, pour un trafic qui tient sur une machine |
| C | A, mais le contrat est l'`Invoice` du SDK telle quelle | Presque pas de code de traduction | Le client doit connaître EN 16931 et les règles FR : l'inverse de « envoyer juste un JSON » |

**Proposé : A**, avec le contrat simplifié du § 6. L'API se sépare plus tard (B) si son trafic le demande : elle est déjà isolée sous `/v1`.

## 5. Clés d'API

- **Format.** `fx_live_` ou `fx_test_` suivi de 32 octets aléatoires en base62. Les 12 premiers caractères (`fx_live_a1b2`) forment le **préfixe**, affiché dans le Studio pour reconnaître une clé.
- **Stockage.** Seule l'empreinte SHA-256 est stockée. La clé complète est montrée **une seule fois**, à la création, avec un bouton copier. Perdue, elle se révoque et se remplace.
- **Table `cles_api`** : `id`, `entreprise_id`, `nom`, `mode` (`live`/`test`), `prefixe`, `empreinte` (unique), `cree_le`, `cree_par`, `derniere_utilisation_le`, `revoquee_le`. Lecture par les membres sous RLS (sans l'empreinte) ; création et révocation par le serveur, jamais d'écriture directe depuis le navigateur.
- **Règles.** 10 clés actives au plus par entreprise **(à valider)**. Une clé `live` exige une offre active à sa création et à chaque appel, et le nombre de clés live est celui de l'offre (§ 8). Découverte est une offre gratuite toujours active : tout compte a une clé live et 10 factures par mois sans payer. Une clé `test` n'exige rien. Révocation immédiate. Adresse du compte confirmée et SIREN du vendeur renseigné, comme pour `emettre`.
- **Dans le Studio**, rubrique « API » du compte : créer (nom, mode), liste (nom, préfixe, mode, dernière utilisation), révoquer ; quota du mois consommé ; lien vers la documentation.

## 6. Le contrat

Base : `https://api.facturx.ibird.dev/v1` **(à valider)**, servie par le serveur Node sur Coolify. JSON en UTF-8. Montants en **chaînes décimales** (`"120.00"`) pour éviter les arrondis des flottants. En-tête `Authorization: Bearer <clé>`.

### `POST /v1/factures`

En-tête obligatoire `Idempotency-Key` (1 à 255 caractères) : le même appel rejoué rend la même facture, sans en émettre une seconde (remplace le rejeu par `brouillon_id` d'`emettre`). Même clé avec un corps différent : 409 `IDEMPOTENCE`.

```json
{
  "type": "facture",
  "date": "2026-12-14",
  "echeance": "2027-01-13",
  "devise": "EUR",
  "nature": "services",
  "langue": "fr",
  "client": {
    "nom": "Atelier Durand SARL",
    "siren": "123456789",
    "tva": "FR12123456789",
    "email": "compta@atelier-durand.fr",
    "adresse": { "ligne1": "12 rue des Lilas", "code_postal": "69003", "ville": "Lyon", "pays": "FR" }
  },
  "lignes": [
    { "libelle": "Développement site vitrine", "quantite": "1", "unite": "forfait", "prix_unitaire_ht": "1200.00", "tva": "20" },
    { "libelle": "Hébergement (12 mois)", "quantite": "12", "unite": "mois", "prix_unitaire_ht": "15.00", "tva": "20" }
  ],
  "reference_commande": "CMD-2026-118",
  "note": "Merci pour votre confiance."
}
```

- **Obligatoires** : `client.nom`, `client.adresse`, au moins une ligne avec `libelle`, `quantite`, `prix_unitaire_ht`, `tva`.
- **Par défaut** : `type` = `facture` ; `date` = aujourd'hui (Europe/Paris) ; `echeance` d'après les conditions de paiement du profil ; `devise` = celle de l'entreprise ; `nature` et `langue` d'après le profil.
- `type` : `facture` (380), `acompte` (386), `avoir` (381). Un avoir porte `facture_origine` : le **numéro** d'une facture de l'entreprise.
- `tva` : un taux (`"20"`, `"10"`, `"5.5"`, `"2.1"`, `"0"`) ou un objet `{ "categorie": "E", "motif": "…" }` pour l'exonération, l'autoliquidation, la franchise en base (catégories EN 16931).
- **Pas de `client.id` en v1** (décidé le 15 décembre 2026) : le logiciel appelant a déjà ses clients et envoie l'acheteur en entier à chaque facture ; une route de liste des clients ne lui apporterait rien. Le serveur enregistre tout de même l'acheteur dans les `clients` du compte, pour qu'il apparaisse dans le Studio : retrouvé par son SIREN, sinon par nom et adresse identiques, sinon créé ; ses coordonnées sont mises à jour sur celles de la dernière facture.
- `remise` par ligne (montant ou pourcentage) **(à valider, peut attendre la v1.1)**.
- Le **vendeur** n'est jamais dans le corps : c'est le profil de l'entreprise de la clé. Une clé ne peut pas émettre au nom d'un autre.
- `paiement` (facultatif) : `{ "date": "2026-12-15", "moyen": "carte" }`, pour une facture déjà payée à l'émission. `moyen` parmi `virement`, `cheque`, `especes`, `carte`, `prelevement`, `autre` (ceux de la table `paiements`) ; `montant` facultatif, par défaut le net à payer ; `date` ni future ni antérieure à la date de la facture. Le paiement est écrit dans la même transaction que la facture (`cree_par` = l'auteur de la clé) : sans lui, la facture d'un site payée à la commande apparaîtrait impayée au tableau de bord, puis à relancer. Refusé sur un avoir (400 `CORPS`).

Le serveur traduit ce corps en `Invoice` (avec `computeTotals`), puis suit les étapes 4 à 10 d'`emettre` à l'identique.

**Réponse 201** (200 pour un rejeu) :

```json
{
  "id": "3f6c…",
  "numero": "F2026-0042",
  "type": "facture",
  "date": "2026-12-14",
  "echeance": "2027-01-13",
  "devise": "EUR",
  "total_ht": "1380.00",
  "total_tva": "276.00",
  "total_ttc": "1656.00",
  "net_a_payer": "1656.00",
  "mode": "live",
  "pdf": { "url": "https://…", "expire_le": "2026-12-14T11:05:00Z" }
}
```

L'URL du PDF est signée et valable une heure **(à valider)** ; `GET /v1/factures/{id}/pdf` en redonne une à tout moment.

### `POST /v1/validations`

Valide un fichier de facture existant, produit par n'importe quel logiciel, sans rien émettre ni conserver (décidé le 15 décembre 2026). Le corps est le fichier brut :

- `Content-Type: application/pdf` : un PDF Factur-X, dont le serveur extrait le XML embarqué (`extractFacturX` du SDK) ;
- `Content-Type: application/xml` : un XML CII ou UBL, le format étant reconnu à la lecture.

10 Mo au plus **(à valider)** (413 `TAILLE` au-delà). Le serveur reprend l'orchestration du validateur en ligne (`site-src/validateur/analyze.ts`, écrite sans dépendance au navigateur pour être réutilisée ici) : lecture de la facture, puis un rapport par juge — les règles du SDK (`validateInvoice`), le schematron EN 16931, celui du profil Factur-X, les règles françaises — exécutés avec Saxon-JS sous Node.

**Réponse 200**, que la facture soit conforme ou non :

```json
{
  "valide": false,
  "format": "facturx-pdf",
  "profil": "EN 16931",
  "facture": { "numero": "F2026-0042", "date": "2026-12-14", "vendeur": "…", "acheteur": "…", "total_ttc": "1656.00", "devise": "EUR" },
  "controles": [
    { "juge": "schematron-en16931", "valide": false,
      "anomalies": [ { "regle": "BR-CO-15", "gravite": "erreur", "chemin": "/rsm:CrossIndustryInvoice/…", "message": "…" } ] },
    { "juge": "regles-francaises", "valide": true, "anomalies": [] }
  ]
}
```

- `valide` est vrai si aucun juge ne relève d'erreur (les avertissements n'empêchent pas). Les messages suivent `Accept-Language` (`fr` par défaut, `en`).
- Un fichier qu'on ne peut pas lire comme une facture répond **422** : `AUCUN_XML` (PDF sans pièce Factur-X), `XML_ILLISIBLE` (XML mal formé), `FORMAT_INCONNU` (ni CII ni UBL), `TYPE` (415 si le `Content-Type` n'est ni PDF ni XML).
- **Rien n'est conservé** : le fichier est lu en mémoire puis oublié. Ni base, ni bucket, ni journal de son contenu ; seuls la taille, le format, le verdict et la durée sont journalisés.
- **Limite affichée dans la documentation** : la conformité PDF/A-3 de l'enveloppe n'est pas contrôlée en v1 (elle demande veraPDF, un outil Java que le dépôt n'emploie qu'en CI). La route juge le contenu de la facture, pas le PDF qui la porte.
- Clés `live` et `test` acceptées : valider n'émet rien. Les deux décomptent le même quota de validations (§ 8).

### Autres routes

- `GET /v1/factures/{id}` : la facture, avec son statut de paiement (`suivi_factures`).
- `GET /v1/factures/{id}/pdf` : le PDF (`application/pdf`).
- `GET /v1/factures?depuis=…&jusqu_a=…&curseur=…` : liste paginée, 100 par page.
- `GET /v1/compte` : entreprise, offre, quota du mois, consommé, date de renouvellement.

### Erreurs

Corps commun `{ "code", "message", "anomalies"? }`, les codes d'`emettre` réutilisés là où ils existent :

| Statut | Code | Cas |
|---|---|---|
| 400 | `CORPS` | JSON illisible ou hors contrat, avec le chemin du champ fautif |
| 401 | `CLE` | clé absente, inconnue ou révoquée |
| 402 | `ABONNEMENT` | clé `live` sans abonnement actif |
| 402 | `QUOTA` | quota du mois atteint |
| 403 | `NON_CONFIRME`, `SUPPRESSION`, `PROFIL` | compte non confirmé, en suppression, profil vendeur incomplet |
| 409 | `DATE`, `DOUBLON`, `IDEMPOTENCE` | comme `emettre`, plus le conflit d'idempotence |
| 422 | `ANOMALIES` | facture refusée par `validateInvoice`, avec la liste |
| 402 | `QUOTA_VALIDATIONS` | quota de validations du mois atteint |
| 413 | `TAILLE` | fichier à valider trop lourd |
| 415 | `TYPE` | fichier à valider ni PDF ni XML |
| 422 | `AUCUN_XML`, `XML_ILLISIBLE`, `FORMAT_INCONNU` | fichier à valider illisible comme facture |
| 429 | `LIMITE` | trop de requêtes, avec `Retry-After` |
| 500 | `INTERNE` | |

La règle de date d'`emettre` vaut ici : pas de date future, pas de date antérieure à la dernière facture émise. La documentation le dit en tête : l'API ne sert pas à antidater.

## 7. Le mode test

Une clé `fx_test_` suit le même contrat, valide de la même façon, et rend un PDF marqué « SPÉCIMEN — sans valeur » avec un numéro `TEST-…`. **Rien n'est enregistré** : aucun numéro consommé, aucune ligne dans `factures`, le PDF rendu dans la réponse (`pdf.base64`) au lieu d'une URL. Gratuit, hors quota, limité à 100 appels par jour **(à valider)**. L'idempotence n'y est pas garantie.

## 8. Abonnements

**Paliers (montants à valider)**, calés un cran sous facturxapi.com (grille lue le 14 décembre 2026 : Sandbox gratuit à 10 factures par mois après 14 jours, Launch 39 € pour 100, Scale 149 € pour 500, Business à partir de 499 € pour 2 000) :

| Offre | Prix par mois | Factures API par mois | Validations par mois | Clés live | Prix par facture | facturxapi.com |
|---|---|---|---|---|---|---|
| Découverte | 0 € | 10, plus les clés test sans limite de volume | 100 | 1 | — | Sandbox, 0 € |
| Starter | 29 € HT | 100 | 1 000 | 2 | 0,29 € | Launch, 39 € (−26 %) |
| Pro | 119 € HT | 500 | 5 000 | 5 | 0,24 € | Scale, 149 € (−20 %) |
| Business | 399 € HT | 2 000, au-delà sur devis | 20 000 | 10 | 0,20 € | Business, dès 499 € (−20 %) |

**Les validations ont leur propre quota** (décidé le 15 décembre 2026), dix fois celui des factures **(montants à valider)** : valider ne coûte presque rien au serveur et mène souvent à l'émission ; le décompter des factures découragerait de valider avant d'émettre.

Toutes les offres donnent le même service : émission numérotée et conservée, PDF Factur-X, validation, suivi des paiements. Seul le volume change. Le Studio, les paiements et les relances restent gratuits pour tous. Business se souscrit en ligne comme les autres, au lieu du devis de facturxapi.com. Au-delà du quota : 402 `QUOTA` jusqu'au renouvellement ou au passage à l'offre supérieure, pas de dépassement facturé en v1. Pas de report du quota non consommé. Mensuel seulement en v1.

**Ce qui nous distingue à prix plus bas**, à mettre en avant sur la page des tarifs : facturxapi.com convertit et valide des factures que le client a déjà produites ; facturx les **émet** (numérotation continue garantie, conservation, tableau de bord des paiements, relances), et le SDK reste libre et gratuit.

**Le prestataire d'encaissement (à valider)** : proposé, **Dodo Payments** en *merchant of record* : il vend l'abonnement en son nom, collecte et reverse la TVA de chaque pays, émet les factures d'abonnement aux clients, et offre un portail client (carte, résiliation, factures). Alternative : Stripe Billing, où facturx est le vendeur et émet lui-même ses factures d'abonnement (avec son propre SDK, comme le prévoyait le sous-projet 3), mais gère seul la TVA.

**Table `abonnements`** : `entreprise_id` (unique), `offre`, `statut` (`actif`, `en_retard`, `resilie`), `periode_debut`, `periode_fin`, `fournisseur_client_id`, `fournisseur_abonnement_id`, `modifie_le`. Écrite seulement par la route `POST /webhooks/paiements` du serveur, qui vérifie la signature du prestataire et rejoue sans effet un événement déjà traité (table `evenements_paiement`).

**Le quota de factures n'est pas un compteur stocké** : c'est le nombre de `factures` d'`origine = 'api'` émises dans la période en cours de l'abonnement, compté dans la transaction d'émission, sous le verrou de numérotation déjà pris. Deux appels simultanés ne dépassent donc pas le quota.

**Le quota de validations, lui, est un compteur**, puisqu'une validation ne laisse aucune ligne : table `compteurs_validations` (`entreprise_id`, `periode_debut`, `nombre`), incrémentée d'un seul `insert … on conflict do update … returning nombre` avant la validation ; au-delà du quota, 402 `QUOTA_VALIDATIONS`. Elle ne contient rien du fichier.

**Cycle.** Paiement échoué : `en_retard`, l'API continue 7 jours **(à valider)**, puis 402 `ABONNEMENT`. Résiliation : effective en fin de période. Les factures déjà émises restent accessibles et téléchargeables en toute offre.

**Dans le Studio** : rubrique « Abonnement » : offre actuelle, quota, renouvellement, bouton « Choisir une offre » (page de paiement du prestataire), « Gérer » (son portail).

## 9. Changements au modèle de données

- `factures.origine` admet `api`. Ajout de `cle_api_id` (nullable) et `cle_idempotence` (nullable), avec `unique (entreprise_id, cle_idempotence)`. `brouillon_id` reste nul pour une facture de l'API, comme pour une facture importée (la colonne est déjà nullable).
- Nouvelles tables `cles_api`, `abonnements`, `evenements_paiement`, `compteurs_validations`, sous RLS (lecture par les membres, aucune écriture depuis le navigateur).
- `paiements` : aucune colonne nouvelle ; un paiement donné à l'émission par l'API a pour `cree_par` l'auteur de la clé.
- `clients` : le rapprochement de l'acheteur envoyé par l'API (§ 6) demande un index sur `(entreprise_id, siren)`.
- Indicateurs : comptes payants par offre, factures `api` par mois, validations par mois (somme de `compteurs_validations`).

## 10. Architecture

```
Client (curl, ERP, site)          Studio (statique, Coolify)
   │ Bearer fx_live_…                │ cookie de session
   ▼                                 ▼
api.facturx.ibird.dev ──► serveur Node (Hono), conteneur Coolify
                            ├─ /v1/…        API publique : clé, offre, quota, contrat → Invoice ; validation de fichiers
                            ├─ /serveur/…   routes privées du Studio : connexion, émission, clés, abonnement
                            ├─ /webhooks/paiements  signature vérifiée
                            └─ cœur d'émission (transaction, numéro, validation, PDF)
                                   ├──► Postgres (Coolify, réseau privé)
                                   ├──► Cloudflare R2, juridiction UE (PDF, logos, polices ; D80)
                                   └──► Brevo (e-mails)
Prestataire de paiement ──webhook──┘
```

- **Le cœur d'émission** (étapes 4 à 10 d'`emettre`) est repris tel quel dans `serveur/src/emission.ts`, appelé par la route d'émission du Studio et par `POST /v1/factures`. Ses tests suivent.
- **Le validateur** (`POST /v1/validations`) reprend `site-src/validateur/analyze.ts` côté serveur, avec Saxon-JS et les jeux de règles compilés (SEF) déjà servis au validateur en ligne, chargés une fois au démarrage. Une validation tourne hors de toute transaction, sans toucher à la base sauf le compteur.
- **Limites.** 120 requêtes par minute par clé **(à valider)**, à la place des 60 émissions par heure d'`emettre`, trop basses pour un envoi par lots.
- **Journaux.** La clé n'est jamais journalisée ; seul son préfixe l'est.
- **Documentation.** Une page `/api` sur le site : démarrage en trois étapes (créer une clé test, un `curl`, passer en live), le contrat, les erreurs, les tarifs, et `openapi.json` produit depuis le schéma de validation du corps, pour qu'ils ne divergent pas.

## 11. Préalables avant d'encaisser

Ces points ne sont pas du code, mais l'API payante n'ouvre pas sans eux :

1. **La sortie de Supabase terminée** (§ 12), comptes existants migrés.
2. **Un serveur Coolify dimensionné et sauvegardé** : sauvegarde planifiée de la base vers Cloudflare R2 (D80, `docs/compte.md` § 9), et une restauration essayée une fois. C'est ce qui remplace le plan Pro de Supabase.
3. **Un statut pour encaisser.** D75 note que l'éditeur est un particulier. Vendre un abonnement suppose un statut (micro-entreprise ou autre), même avec un *merchant of record*. À vérifier avec un comptable. Le régime de TVA décide aussi si les prix du § 8 s'affichent HT ou « TVA non applicable ».
4. **CGV** du service payant, et mise à jour des CGU et de la politique de confidentialité (le prestataire de paiement et l'hébergeur deviennent sous-traitants).

## 12. Préalable : quitter Supabase pour Postgres sur Coolify

L'éditeur crée la base Postgres sur Coolify. Tout ce que Supabase fournissait autour d'elle est à remplacer. **Ce chantier a sa propre spec, `2026-12-14-sortie-de-supabase-design.md`, qui fait foi sur ce tableau** ; à construire avant celle-ci :

| Ce que Supabase fournit aujourd'hui | Remplacé par (proposé) |
|---|---|
| Auth : inscription, confirmation, réinitialisation, session ; `auth.users` | Une bibliothèque d'authentification dans le serveur (Better Auth, **à valider**), sessions par cookie, e-mails par Brevo. Les comptes existants gardent leur mot de passe : on reprend les empreintes bcrypt de `auth.users`. |
| RLS fondée sur `auth.uid()` | RLS conservée, sur `current_setting('facturx.utilisateur')` posé par le serveur à chaque transaction : les tests pgTAP d'isolation restent valables. |
| PostgREST : lectures et écritures libres depuis le navigateur (clients, brouillons, paiements…) | Routes `/serveur/…` du serveur ; le Studio remplace `supabase-js` par un client `fetch`. |
| Storage : buckets `factures`, `fichiers`, `polices` | Scaleway Object Storage (`fr-par`, déjà employé pour les sauvegardes), URL présignées. |
| Edge Functions `emettre`, `importer`, `relancer`, `supprimer-compte`, `purger` | Routes du serveur, en Node au lieu de Deno ; le SDK s'importe directement. |
| `pg_cron` + `pg_net` (purge de nuit) | Tâche planifiée de Coolify qui lance la purge dans le conteneur du serveur. |
| Sauvegarde de nuit (workflow GitHub vers Scaleway) | Sauvegarde planifiée de Coolify vers Scaleway. |

*Note du 15 décembre 2026 : la sortie de Supabase est construite et le serveur déployé ; les fichiers sont allés chez Cloudflare R2 en juridiction UE plutôt que chez Scaleway (D80).*

Migration des données : un `pg_dump` des schémas `public` et `auth` du projet Supabase, réimporté, puis la copie des objets des buckets ; une fenêtre de maintenance annoncée aux comptes ouverts.

## 13. Laissé au constructeur

Le schéma de validation du corps (et sa traduction exacte en `Invoice`, en réutilisant ce que le Studio fait du formulaire là où c'est possible) ; la règle exacte de rapprochement d'un acheteur sans SIREN (§ 6) ; le découpage de `analyze.ts` entre le site et le serveur ; le format du curseur de pagination ; le texte de la documentation ; les tests, dans le style de ceux d'`emettre`.

## Note du 15 décembre 2026 : décisions prises à la construction

L'API est construite (plan `docs/superpowers/plans/2026-12-15-api.md`). Là où la spec ou le code laissaient un choix, ou s'en écartent :

**Décisions du plan**

1. Sans encaissement, tout compte est en Découverte : `offreActive` la rend toujours, sur le mois civil en cours (Europe/Paris). Le second plan remplace son corps par la lecture d'`abonnements`.
2. Format d'erreur de `/v1` : `{ code, message, champ?, anomalies?, details? }` ; `champ` (chemin pointé) accompagne `CORPS`, `anomalies` remplace le `details` d'`ANOMALIES`. Un JSON illisible donne 400 `CORPS`.
3. Idempotence : une colonne de plus, `factures.empreinte_requete` (SHA-256 du corps), pour répondre 409 `IDEMPOTENCE` quand la même clé revient avec un autre corps.
4. Le vendeur vient de `entreprises.profil` (`newInvoiceForm`) ; un `profil.seller.siren` vide donne 403 `PROFIL`.
5. `langue` vient d'`entreprises.apparence_defaut.language`, sinon `fr`, et le corps peut la fixer ; l'apparence enregistrée est `apparence_defaut`, sinon `defaultAppearance()`.
6. Valeurs du contrat en français : `nature` (`biens`, `services`, `mixte`), `type` (`facture`, `acompte`, `avoir`), `unite` (code UN/ECE rec. 20 ou alias, `C62` par défaut), `tva` `"0"` en catégorie `Z`. `remise` attend la v1.1.
7. Limites : 120 requêtes par minute et par clé, toutes routes ; une clé test a en plus 100 `POST /v1/factures` par jour. Compteurs dans `limites_api`, élaguée par la purge.
8. Une clé test ne lit rien de live : liste vide, 404 sur une facture.
9. Juges de `/v1/validations` : `sdk`, `schematron-en16931`, `schematron-facturx`, `schematron-facturx-basicwl`, `schematron-facturx-extended`, `schematron-extended-ctc-fr`, `regles-francaises` ; gravités `erreur`, `avertissement`, `toleree`. Les messages des juges restent dans leur langue d'origine.
10. Numéro du mode test : `TEST-AAAAMMJJ-XXXXXX` (6 caractères base36 en majuscules).
11. Paiement à l'émission refusé (400 `CORPS`, `champ: "paiement"`) sur un avoir et quand le net à payer est nul.

**Décisions prises en construisant**

- **R5** : `client.siren` donne à l'acheteur l'adresse électronique `{siren, 0225}` par défaut ; `client.adresse_electronique {valeur, schema}` et `client.particulier` (B2C) sont facultatifs ; sans l'un d'eux, BR-FR-11/12 refuse (422).
- **R6** : le rapprochement par SIREN ignore les espaces.
- **R7** : la date de la facture citée est lue par son numéro avant le verrou (422 `ORIGINE` si elle est inconnue).
- **R8** : les 100 par jour du mode test comptent les émissions test produites ; les refus ne comptent que dans les 120 par minute.
- **R9** : l'adresse électronique du vendeur vaut par défaut son SIREN en `0225` quand le profil n'en a pas (BR-FR-13 officielle l'exige ; `validateInvoice` du SDK ne l'exige que pour l'autofacturation). **Lacune du SDK à traiter à part ; elle touche aussi le Studio.**
- **R10** : un profil non pris en charge sur `/v1/validations` donne 200 `valide: false` avec un contrôle `profil`.
- **R11** : les messages de la v1 sont en français seulement ; `Accept-Language` attend la v1.1 (**écart avec la spec**, qui le prévoyait pour les messages propres à l'API et les erreurs).
- **R12** : le PDF est plafonné à 10 Mio ; le XML jugé, envoyé seul ou embarqué, à 2 Mio (413 `TAILLE` pour un XML envoyé seul, 422 `AUCUN_XML` pour un XML embarqué).
- **R15** (revue finale) : l'analyse d'un fichier (lecture, SDK, schematrons) tourne dans un travailleur `worker_threads` (`serveur/src/validateur-isole.ts`), qui charge les règles à son démarrage ; le serveur n'écoute qu'une fois le travailleur prêt (et refuse de démarrer, en production, si les règles manquent). Un seul travailleur, une analyse à la fois ; trois au plus attendent, au-delà 429 `LIMITE` (`Retry-After: 15`). Chaque analyse a 20 s : au-delà, le travailleur est arrêté et remplacé, et la réponse est 422 `DELAI`. Le quota se décompte toujours avant l'analyse ; il est rendu sur `LIMITE`, `DELAI` et une erreur du serveur (500).
- **R14** : le code d'erreur `REQUETE` existe sur `/v1` et est documenté.

**Limites connues** : une analyse longue occupe le travailleur jusqu'à 20 s, et les validations des autres comptes attendent derrière elle (Saxon-JS juge un CII de 1,2 Mo en quelque 25 s : un XML de plus d'1 Mo environ finit en `DELAI`) ; les coordonnées enregistrées d'un client rapproché sont remplacées par celles de la dernière facture.
