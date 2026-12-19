# Le registre des traitements

Le registre des activités de traitement de facturx (RGPD, article 30). facturx traite des données personnelles à deux titres : comme **responsable** pour les comptes et les journaux du site (article 30, paragraphe 1), et comme **sous-traitant** de chaque utilisateur pour les données de ses clients (article 30, paragraphe 2). L'exemption des structures de moins de 250 personnes ne s'applique pas : ces traitements ne sont pas occasionnels.

Il décrit les textes de la version 2026-12 (CGU, [politique de confidentialité](../site/confidentialite/index.html), [accord de sous-traitance](../site/sous-traitance/index.html)), en vigueur le 16 décembre 2026, à la sortie de Supabase (D79). La version `2026-11`, du 9 novembre 2026 à cette date, nommait Supabase et ses transferts : elle se lit dans l'historique du dépôt (commit `5f83ed7`). Il se reprend avec les textes : nouvelle version, nouveau sous-traitant, nouvelle donnée, autre durée, reprise de la sauvegarde (D77).

**Qui tient le registre.** Ibird, particulier, éditeur du site et du service à titre non professionnel et gratuit. Contact : `hello@ibird.dev`. Aucun délégué à la protection des données n'est désigné : l'article 37 ne l'impose pas ici (ni autorité publique, ni suivi régulier et systématique à grande échelle, ni données sensibles à grande échelle).

## 1. Les traitements dont facturx est responsable

### 1.1 Les comptes du Studio

| | |
|---|---|
| Finalités | Créer et gérer le compte, connecter l'utilisateur (par mot de passe ou avec Google), confirmer son adresse, réinitialiser son mot de passe, lui écrire dans sa langue ; garder la preuve de son acceptation des CGU ; établir ses factures à l'image de son entreprise ; compter, en totaux, les comptes créés et actifs, les factures émises et les relances envoyées |
| Bases légales | Exécution du contrat (article 6.1.b) ; intérêt légitime pour les totaux d'usage et la limite des tentatives répétées (article 6.1.f) |
| Personnes concernées | Les utilisateurs titulaires d'un compte |
| Données | Adresse e-mail, mot de passe (haché par le serveur du Service) ou, pour qui se connecte avec Google, identifiant du compte Google (ni nom, ni photo, ni jeton), langue de l'interface, version des CGU acceptée et date ; entreprise de l'utilisateur : nom, SIREN, adresse, numéro de TVA, coordonnées de paiement, apparence, logo et police déposés ; sessions du serveur (adresse IP et navigateur de chaque connexion) ; limites des tentatives répétées (connexion, inscription, envoi d'e-mails), dont la clé est l'adresse IP |
| Destinataires | Hetzner Online GmbH, Allemagne (hébergement du serveur du Service et de sa base) ; Cloudflare, Inc., société américaine (stockage des PDF, logos et polices, R2 en juridiction UE, D80) ; Brevo (e-mails du compte : confirmation, mot de passe oublié, changement d'adresse) |
| Transferts hors de l'UE | Stockage et hébergement dans l'UE (Hetzner, Allemagne ; Cloudflare R2, juridiction UE). Cloudflare, Inc. étant américaine, elle peut être tenue de communiquer des données aux autorités américaines (CLOUD Act) : transfert encadré par le Data Privacy Framework UE–États-Unis et les clauses contractuelles types de son accord de traitement, clauses lues dans le DPA 6.4 le 14 décembre 2026 (décision 2021/914, modules 2 et 3 ; traitement hors de l'EEE admis) ; adhésion au DPF vérifiée sur dataprivacyframework.gov le 15 décembre 2026 : participant actif, recertification due le 15 septembre 2027 (à revérifier à cette date) (section 4). Pour Hetzner, à confirmer à la lecture de son accord |
| Durées | Tant que le compte existe ; à sa suppression, 30 jours de délai de grâce, puis effacement à la première passe de nuit qui suit ; adresses IP des limites de tentatives : effacées par la passe de nuit, au plus deux jours après la dernière tentative (plus d'un jour d'ancienneté, puis la passe suivante), sauf quand la purge est suspendue (après une restauration, avant la réouverture de la bascule) : elles attendent sa reprise ; sessions du serveur (adresse IP et navigateur) : gardées jusqu'à la fin de la session (déconnexion, ou au plus 60 jours sans visite), puis effacées à la passe de nuit suivante, sous la même réserve d'une purge suspendue ; journaux techniques du serveur du Service : plafonnés en taille (trois fichiers de 10 Mo par conteneur) et effacés à chaque mise à jour du serveur ; copie figée chez Supabase : supprimée le 15 janvier 2027, avec le projet ; aucune sauvegarde (D77) |
| Sécurité | Section 3 |

### 1.2 Le journal des statistiques du site

| | |
|---|---|
| Finalité | Mesurer la fréquentation du site (rapport GoAccess, sur le serveur de l'éditeur, protégé par un mot de passe), dont le décompte des PDF produits et des fichiers contrôlés |
| Base légale | Intérêt légitime (article 6.1.f) |
| Personnes concernées | Les visiteurs du site |
| Données | Adresse IP tronquée de son dernier octet à l'écriture, page demandée, page d'origine (referer), navigateur, date |
| Destinataires | Aucun : le serveur de l'éditeur, loué chez Hetzner Online GmbH à Falkenstein (Allemagne) |
| Transferts hors de l'UE | Aucun |
| Durée | 13 mois : les lignes plus anciennes sont effacées chaque nuit |

### 1.3 Le journal d'exploitation du site

| | |
|---|---|
| Finalité | Diagnostiquer le fonctionnement du site |
| Base légale | Intérêt légitime (article 6.1.f) |
| Personnes concernées | Les visiteurs du site |
| Données | Adresse IP complète, page demandée, page d'origine (referer), navigateur, date |
| Destinataires | Aucun : le serveur de l'éditeur, chez Hetzner (Allemagne) |
| Transferts hors de l'UE | Aucun |
| Durée | Effacé à chaque mise à jour du site |

## 2. Les traitements faits pour le compte des utilisateurs

| | |
|---|---|
| Responsables du traitement | Chaque utilisateur titulaire d'un compte, pour les données de ses clients. Leur liste (adresse du compte, entreprise) se lit dans la base de production, en lecture seule ; elle n'est pas recopiée ici, le dépôt étant public |
| Catégories de traitements | Héberger et conserver ; émettre les factures (numérotation, contrôle, production du PDF) ; calculer les statuts de paiement et le tableau de bord ; envoyer les relances que l'utilisateur demande ; exporter et supprimer |
| Personnes concernées | Les clients de l'utilisateur quand ce sont des particuliers ou des entrepreneurs individuels, et les interlocuteurs qu'il désigne chez ses clients |
| Données | Nom ou raison sociale, nom de l'interlocuteur, adresse postale, SIREN, SIRET et numéro de TVA, adresse e-mail et téléphone de contact ; contenu des factures (lignes et montants) ; paiements saisis ; relances envoyées (destinataire, objet, texte) |
| Sous-traitants ultérieurs | Hetzner Online GmbH, Allemagne (hébergement du serveur du Service et de sa base) ; Cloudflare, Inc., société américaine (stockage des PDF, logos et polices ; R2 en juridiction UE) ; Brevo (envoi des relances ; hébergement dans l'UE) |
| Transferts hors de l'UE | Comme en 1.1 |
| Durée | Celle du compte, jusqu'à l'effacement qui suit sa suppression (accord de sous-traitance, article 10) |
| Sécurité | Section 3 |

## 3. Les mesures de sécurité

Description générale (article 32, paragraphe 1), détaillée dans la politique de confidentialité (article 7) et l'accord de sous-traitance (article 6) :

- des règles d'accès sur chaque table, qui refusent par défaut : un compte ne lit ni n'écrit les données d'un autre ;
- les écritures qui engagent juridiquement (émission, relance) faites uniquement par des fonctions du serveur ; aucune facture émise ne se modifie ni ne se supprime depuis le navigateur ;
- des espaces de stockage privés : les PDF s'ouvrent par des liens signés valables 60 secondes, les logos et les polices par le serveur seul ;
- les accès à la base et au stockage, gardés dans la configuration du serveur, jamais envoyés au navigateur ;
- pas de chiffrement de bout en bout : le Service lit les factures pour les émettre et les relancer. Le chiffrement au repos dépend des hébergeurs ; les textes n'en promettent plus depuis la sortie de Supabase (D79) ;
- **aucune sauvegarde à ce jour** (D77) : l'export est le moyen, pour l'utilisateur, d'en garder une copie. La capacité de rétablir les données après un incident (article 32, paragraphe 1, c) manque donc ; la sauvegarde prévue est décrite dans `docs/compte.md`, 9 (prête, non planifiée).

## 4. Les accords avec les sous-traitants ultérieurs

- **Hetzner Online GmbH** (depuis la sortie de Supabase, D79) et **Cloudflare, Inc.** (R2, D80). À lire et à garder en copie datée : l'accord de traitement des données de chacun (en principe avec leurs conditions), où leurs propres sous-traitants traitent les données, et s'ils peuvent y accéder hors de l'UE (support, exploitation). Pour Cloudflare, en plus : les clauses contractuelles types de son DPA (modules applicables), son adhésion au Data Privacy Framework UE–États-Unis sur la liste officielle (`dataprivacyframework.gov`), et ce que la juridiction UE de R2 couvre (stockage et traitement des objets dans l'UE).
- **Supabase**, jusqu'à la suppression du projet, le 15 janvier 2027 (30 jours après la bascule, D79) : il ne garde d'ici là qu'une copie figée, annoncée dans les textes ; la bascule rapide (D81) n'a pas fait d'export final archivé. Son accord de traitement des données (*Data Processing Addendum*) fait partie de ses conditions d'utilisation et prend effet avec elles ; leur acceptation vaut signature des clauses contractuelles types (décision 2021/914 ; module 2 pour les données dont facturx est responsable, module 3, de sous-traitant à sous-traitant, pour celles des clients des utilisateurs). Le sous-traitant est Supabase Pte. Ltd. (Singapour). Supabase annonce ses propres changements de sous-traitants au moins 30 jours à l'avance, à qui s'est abonné à ces annonces (liste : `supabase.com/legal/customer-resources/subprocessor-list`) : s'y abonner, pour suivre qui traite les données en aval. Lu le 9 novembre 2026 sur `supabase.com/legal/customer-resources/data-processing-addendum` : en garder une copie datée.
- **Brevo.** À vérifier : que son accord de traitement des données s'applique au compte (en principe avec ses conditions d'utilisation), et où ses propres sous-traitants traitent les données.

## 5. Ce que les textes engagent à faire

- Annoncer par e-mail, à l'adresse de chaque compte, tout ajout ou remplacement d'un sous-traitant ultérieur au moins 30 jours avant qu'il prenne effet (accord de sous-traitance, article 7). La sortie de Supabase (D79) en est un : Hetzner et Cloudflare (D80), annoncés au moins 30 jours avant la bascule (`docs/compte.md`, « La bascule »). La reprise de la sauvegarde (D77) en serait un autre si elle n'est pas annoncée avec eux.
- Prévenir l'utilisateur, par e-mail, d'une violation de données qui touche les données de ses clients au plus tard 48 heures après en avoir pris connaissance (accord de sous-traitance, article 9) ; pour les données dont facturx est responsable, notifier la CNIL dans les 72 heures si la violation présente un risque (article 33).
- Répondre aux demandes d'exercice des droits envoyées à `hello@ibird.dev` dans le mois (article 12, paragraphe 3) ; renvoyer vers l'utilisateur celles qui portent sur les données de ses clients.
