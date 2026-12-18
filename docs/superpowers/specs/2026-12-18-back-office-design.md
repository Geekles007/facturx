# Back-office de l'éditeur — conception

*18 décembre 2026. Approuvée par l'éditeur le 18 décembre (« oui » à la proposition).*

## Pourquoi

L'éditeur veut savoir chaque jour, en un coup d'œil et depuis son téléphone, si des gens
s'inscrivent, émettent des factures, utilisent l'API et paient, sans ouvrir Coolify ni le terminal
de la base. Aujourd'hui les chiffres des comptes (comptes, factures, relances, API, abonnements) ne
se lisent que par `psql` dans le terminal de la base de Coolify : la base n'est joignable que depuis
le serveur. Les visites (GoAccess, `/stats/`), les compteurs du Studio et du validateur
(`/stats/compteurs.html`) et npm ont déjà leur page.

## Objectifs

- Une page faite pour un écran de téléphone, qui donne les chiffres d'activité et le fil des
  dernières activités.
- Réservée à l'éditeur : un seul compte (ou quelques-uns) désigné par une variable de Coolify.
- Lecture seule.

## Non-objectifs

- Aucune action : ni blocage de compte, ni révocation de clé, ni remboursement, ni modification.
  Le portail et le tableau de bord de Dodo restent l'endroit des actions sur les paiements.
- Pas de reprise des visites, des compteurs PDF/validateur ni de npm : un lien vers chacun suffit.
- Pas de graphiques ni d'historique au-delà du mois en cours ; pas de notifications poussées.

## Anti-objectifs

- Que la page révèle son existence à qui n'y a pas droit : tout autre visiteur reçoit 404, comme
  pour une adresse inconnue.
- Que la page montre des données personnelles au-delà du nécessaire : jamais d'adresse
  électronique, jamais le contenu d'une facture (client, montants, lignes), jamais une clé ni un
  identifiant de Dodo.
- Qu'elle ralentisse le service : une poignée de requêtes agrégées, pas de balayage coûteux.

## Ce que voit l'éditeur

```
facturx · activité            18 déc. 14:05
┌──────────────┬────────┬────────┬────────┐
│              │ Aujourd│ 7 jours│ Ce mois│
│ Comptes créés│    2   │   11   │   23   │
│ Factures     │   14   │   80   │  210   │
│   dont API   │    9   │   41   │   97   │
│ Validations  │    5   │   30   │   61   │
│ Clés créées  │    1   │    4   │    9   │
└──────────────┴────────┴────────┴────────┘
Abonnements : Starter 3 · Pro 1 · Business 0 · en retard 1

⚠ Alertes
  · Paiement en retard — Entreprise X (depuis le 15 déc.)
  · Suppression demandée — Entreprise Y (le 17 déc.)

Dernières activités
  14:02  compte créé (en)
  13:40  3 factures par l'API — Entreprise X
  hier   abonnement Pro actif — Entreprise Z
  …

Visites · Compteurs · npm
```

- **Les trois colonnes** : aujourd'hui, les 7 derniers jours, le mois civil en cours, jours et mois
  à l'heure de Paris. Lignes : comptes créés, factures émises (toutes origines) dont celles de l'API,
  validations de l'API, clés d'API créées. Puis les abonnements en cours par offre et le nombre en
  retard ou suspendus.
- **Les alertes**, en tête et mises en évidence : un abonnement en retard ou suspendu, une
  suppression de compte demandée et pas encore appliquée. Une entreprise ne se nomme que par le nom
  de son profil.
- **Le fil** : les 50 activités les plus récentes, tous types mêlés, de la plus récente à la plus
  ancienne : compte créé (avec sa langue), factures émises (regroupées par entreprise et par heure,
  avec l'origine Studio, import ou API), clé créée ou révoquée, abonnement devenu actif, en retard,
  suspendu ou résilié, suppression demandée.
- **Les liens** vers `/stats/`, `/stats/compteurs.html` et la page npm du SDK.
- Français seulement : la page n'a qu'un lecteur.

## L'accès

- La page est servie par le serveur (seul à voir la base), sous `/serveur/` sur `facturxsdk.com`,
  puisque nginx ne transmet au serveur que ce chemin.
- L'éditeur s'y connecte avec son compte facturx habituel : la session du Studio suffit. Sans session,
  ou avec la session d'un compte qui n'est pas dans la liste, la réponse est 404.
- La liste est une variable du service `serveur` dans Coolify, par exemple `FACTURX_OPERATEURS`, qui
  contient les identifiants des comptes autorisés (pas des adresses électroniques, que le dépôt
  public ne doit pas porter en exemple). Variable absente ou vide : la page n'existe pour personne.
- La page n'est jamais mise en cache (`Cache-Control: no-store`) et n'est pas indexée.

## Approche

Approches considérées :

- **Page servie par le serveur, en HTML rendu côté serveur (retenue).** Le serveur lit la base et
  renvoie une page complète, sans script ; elle s'affiche vite sur un téléphone, ne dépend pas de la
  construction du site, et respecte la CSP du site sans exception.
- **Rubrique dans le Studio**, alimentée par une route JSON. Réutilise la connexion et les styles du
  Studio, mais charge tout le Studio sur le téléphone et mêle un outil d'éditeur à l'application des
  clients.
- **Rapport régénéré toutes les cinq minutes**, comme `/stats/compteurs.html`, derrière le mot de
  passe des statistiques. Le conteneur du site ne voit pas la base : il faudrait que le serveur
  pousse le rapport, plus de pièces pour moins de fraîcheur.

## Contraintes

- Dépôt public : ni identifiant de compte, ni nom d'hôte, ni clé dans le code, les tests ou la
  documentation.
- Les lectures passent par le rôle système (`systeme`) : elles traversent toutes les entreprises.
  Aucune nouvelle table ; une migration seulement si une fonction SQL d'agrégat est plus simple
  qu'une requête du serveur (les migrations 0001 à 0005 restent intactes).
- La page dépend de la table `abonnements` de la branche `encaissement-dodo` : elle part de cette
  branche.
- **Révision du 18 décembre 2026** : l'éditeur déploie le back-office avant l'encaissement. La page
  part de `main`, sans la table `abonnements` : ni ligne « Abonnements », ni alerte d'impayé, ni
  événement d'abonnement dans le fil. Ils reviendront avec l'encaissement.

## Laissé au constructeur

- Le nom exact de la route et de la variable, la forme du HTML et du CSS (sobre, lisible au pouce).
- Où lire le nom d'une entreprise dans `entreprises.profil`, et le libellé de repli quand il manque.
- La requête du fil (union des sources, tri, limite) et le regroupement des factures par heure.
- Les tests : 404 sans session, 404 pour un compte non listé, 404 quand la variable est vide, 200 et
  chiffres justes pour l'éditeur, aucune adresse électronique dans la page.
