# L'API en vitrine : entrée, tarifs, documentation — design

*Approuvé le 16 décembre 2026.*

## Intention

L'API `/v1` est construite (spec `2026-12-14-api-et-abonnements-design.md`) mais le site la cache : un lien de pied de page, une page unique de huit sections. Un développeur doit pouvoir la **trouver**, l'**évaluer** (ce qu'elle fait, combien elle coûte) et l'**intégrer seul**, sans écrire à l'éditeur. La page d'accueil est bonne : on n'y ajoute qu'un encart, sans rien retirer.

## Objectifs

- L'API visible depuis toutes les pages (menu du haut) et depuis l'accueil (un encart).
- Une page d'entrée `/api/`, une page de tarifs `/api/tarifs/`, une documentation `/api/docs/` complète.
- Français et anglais (`/en/api/…`), comme le reste du site.

## Non-objectifs

- Aucun encaissement, aucun bouton de paiement : il n'est pas construit (spec § 11).
- Pas de refonte de l'accueil ni des autres pages.
- Pas de générateur de documentation : HTML statique écrit à la main, comme les pages actuelles.

## Anti-objectifs

- Laisser croire qu'une offre payante se souscrit aujourd'hui.
- Une documentation qui diverge du contrat réel : chaque exemple de requête et de réponse doit correspondre au serveur (`serveur/src/api/`) et à `openapi.json`.

## Approches

1. **Trois pages sous `/api/` (retenue)** : entrée, tarifs, documentation à menu latéral fixe. Chaque public trouve sa page ; la doc peut grandir sans alourdir l'entrée.
2. Une seule page longue enrichie (l'actuelle) : simple, mais mêle argumentaire, prix et référence ; le développeur s'y perd.
3. Documentation générée depuis `openapi.json` (Redoc, Scalar) : référence exhaustive sans effort, mais une dépendance et un style étrangers au site, et une CSP à ouvrir. Écartée ; `openapi.json` reste publié pour qui veut l'importer.

## La conception

- **Menu du haut** : lien « API » entre Validateur et Preuves, sur toutes les pages qui portent ce menu (FR et EN).
- **Accueil** : un encart « Émettre par API » : une phrase, un `curl` de cinq lignes, boutons « Documentation » et « Tarifs ».
- **`/api/`** : ce que fait l'API (émettre, valider, lire), le démarrage en trois étapes, ce qui la distingue (elle **émet** : numérotation continue, conservation, suivi ; d'autres convertissent), liens vers docs et tarifs.
- **`/api/tarifs/`** : les quatre offres côte à côte (Découverte 0 €, Starter 29 €, Pro 119 €, Business 399 € par mois ; factures, validations, clés live, prix par facture). Découverte « disponible » ; les payantes marquées « bientôt », sans bouton. Mention HT/TVA laissée générique tant que le statut n'est pas fixé (spec § 11). Courte FAQ : quota dépassé (402 `QUOTA`), mode test sans limite de volume, Studio gratuit.
- **`/api/docs/`** : menu latéral fixe ; authentification et mode test ; chaque route avec requête et réponse complètes ; référence de chaque champ (type, obligatoire, exemple) ; exemples `curl`, Node, Python ; erreurs avec cause et correction ; quotas et limites ; lien vers `openapi.json`. L'actuelle `/api/` y est reprise et enrichie.

## Laissé au constructeur

La mise en page dans le style existant (`site/style.css`), le découpage exact des sections de la doc, les textes, les redirections ou ancres nécessaires pour que les anciens liens `api/#…` mènent au bon endroit, et les tests ou contrôles du site à étendre.
