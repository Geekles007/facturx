/**
 * Route `relancer` (spec § 9) : l'e-mail de relance d'une facture en retard, que l'utilisateur
 * a relu, part par Brevo avec le PDF de la facture en pièce jointe, et est consigné.
 *
 *   POST /serveur/relancer   { factureId, destinataire, objet, corps, langue? }
 *
 * `langue` (`fr` ou `en`, sinon 422 `ANOMALIES`, anomalie `CORPS`) est celle du texte que le Studio
 * a préparé : les libellés de l'habillage de l'e-mail (`message.ts`, D76) s'y accordent. Absente (un
 * Studio d'avant l'habillage), c'est celle de la facture (`appearance.language`), puis le français.
 *
 * Réponse 201 `{ id, niveau }`. Le niveau (1, rappel courtois ; 2, ferme ; 3, dernier rappel, qui se
 * répète) est le nombre de relances `envoyee` de la facture plus un, plafonné à 3. Si l'on ne sait pas
 * ce qu'est devenu l'e-mail (Brevo n'a pas répondu à temps, ou sa réponse est illisible), la réponse est
 * encore 201 mais porte `incertain: true` : l'e-mail a pu partir, il est consigné `envoyee` sans
 * identifiant de message, compte dans les limites, et une nouvelle tentative attend le délai. Le Studio
 * l'affiche comme « envoyée, à confirmer » plutôt que de proposer de réessayer aussitôt. Les
 * vérifications suivent le § 9, et chacune a son erreur (§ 13) :
 *
 *   1. 401 `SESSION` ; la forme du corps (422 `CORPS`, et 422 `DESTINATAIRE` pour une adresse qui n'est
 *      pas une seule adresse) ; la facture est lue dans l'entreprise du compte, sinon 403 `DROITS` ; son
 *      échéance est passée et son reste dû positif, sinon 422 `ANOMALIES` `PAS_DE_RETARD` ;
 *   2. adresse du compte confirmée (403 `NON_CONFIRME`) ; SIREN du vendeur renseigné (422 `SIREN`,
 *      `company.seller.siren`) ; une relance par facture tous les 72 heures et vingt par jour de Paris
 *      et par entreprise (`limites.ts`), sinon 429 `LIMITE` avec `details.reessayerApres` ;
 *   3. composition (`message.ts`) : le corps est échappé, l'objet sur une ligne, le destinataire une
 *      seule adresse. L'objet et le corps refusent (422 avec le `path` du champ) un caractère de
 *      contrôle autre que tabulation, saut de ligne et retour chariot, et un demi-substitut isolé ;
 *   4. envoi, 5. consignation. Un refus explicite de Brevo (4xx ou 5xx) est consigné aussi
 *      (`etat = 'refusee'`), puis 502 `ENVOI` : rien n'est parti, et la ligne ne compte ni pour le délai,
 *      ni pour le niveau, ni pour le plafond de 20 (elle compte pour le plafond lâche des refus).
 *
 * La facture est lue avec l'entreprise du compte pour seul filtre : une facture inconnue et celle
 * d'une autre entreprise donnent la même réponse (403 `DROITS`, même message), sans oracle. Pendant le
 * délai de grâce de la suppression du compte (spec § 12), la relance est refusée avant tout le reste
 * (403 `SUPPRESSION`, comme pour `emettre`).
 *
 * Les limites sont exactes sous concurrence : la transaction prend un verrou consultatif par
 * entreprise, avant de compter, et le garde jusqu'à la consignation. L'envoi se fait donc sous le
 * verrou : compter, essayer l'insertion, envoyer, consigner, valider. La transaction dure le temps de
 * l'appel à Brevo (15 secondes au plus), faute d'un état « en cours » dans `relances` (ajout seul, spec
 * § 6) : une relance consignée avant l'envoi, puis corrigée, serait une écriture de plus dans une table
 * figée, et un envoi hors verrou laisserait deux requêtes simultanées passer le même plafond. Seules
 * les relances de la même entreprise s'attendent, et pas plus de 10 secondes. Ce qui est lent et ne
 * dépend pas du verrou, la lecture du PDF, se fait avant lui.
 *
 * Rien ne part qui ne puisse être consigné : l'insertion de la ligne est d'abord essayée dans un point
 * de sauvegarde, défait aussitôt, avant l'appel à Brevo. Toute valeur que la base refuserait l'est ainsi
 * avant l'envoi, et non après, quand un e-mail serait parti sans trace et sans compter dans les limites.
 * Si la base tombe malgré tout entre l'envoi et la consignation, l'e-mail est parti sans trace : cas
 * rare, qu'on préfère à une relance consignée « envoyée » qui ne serait pas partie.
 */
import type { Sql, TransactionSql } from 'postgres';
import type { Langue } from '../../../site-src/shared/courriel.ts';
import { destinataireValide } from '../../../site-src/shared/destinataire.ts';
import type { Dependances } from '../app.js';
import { aujourdhui, contexte, exigerCompteActif } from '../commun/contexte.js';
import { exigerAdmissible, lireObjetPortable, lireTexte, UUID } from '../commun/corps.js';
import { type Anomalie, anomalies, erreur, json, traiter } from '../commun/erreurs.js';
import { systeme } from '../db.js';
import { EnvoiIncertain, ErreurBrevo, expediteurConfigure } from './brevo.js';
import { appliquerLimites } from './limites.js';
import { composer, nettoyerObjet, uneLigne } from './message.js';

/** Longueur du message, en caractères : au-delà, ce n'est plus une relance. */
const CORPS_MAX = 10_000;

/** Une requête de relance tient en quelques Kio ; ce plafond est celui de la lecture du corps. */
const PLAFOND_REQUETE = 100 * 1024;

/** L'identifiant que Brevo rend (une soixantaine de caractères) est borné avant d'être consigné. */
const MESSAGE_ID_MAX = 200;

/** Combien de temps la lecture du PDF dans le stockage peut durer, en millisecondes. */
const DELAI_PDF_MS = 10_000;

const SANS_ENVOI = 'aucune relance n’est partie';

/**
 * Le PDF de la facture, lu dans le bucket `factures` ; le stockage n'a pas de délai propre, la lecture
 * est donc abandonnée au bout de `DELAI_PDF_MS`. Un PDF absent est une panne (500), non un refus.
 */
async function lireLePdf(deps: Dependances, chemin: string): Promise<Uint8Array> {
  let minuteur: NodeJS.Timeout | undefined;
  const delai = new Promise<never>((_, rejeter) => {
    minuteur = setTimeout(
      () => rejeter(new Error('Lecture du PDF : délai dépassé.')),
      DELAI_PDF_MS,
    );
  });
  try {
    const pdf = await Promise.race([deps.stockage.lire('factures', chemin), delai]);
    if (!pdf) throw new Error('Le PDF de la facture est introuvable dans le stockage.');
    return pdf;
  } finally {
    clearTimeout(minuteur);
  }
}

interface Corps {
  factureId: string;
  destinataire: string;
  objet: string;
  corps: string;
  /** La langue demandée ; absente, le serveur la déduit de la facture. */
  langue?: Langue | undefined;
}

/** `fr` ou `en` ; toute autre valeur ne se lit pas. */
function langueLue(valeur: unknown): Langue | undefined {
  return valeur === 'fr' || valeur === 'en' ? valeur : undefined;
}

/** Le corps de la requête, vérifié dans sa forme ; `objet` est rendu nettoyé (une seule ligne). */
function lireCorps(texte: string): Corps {
  const message = `La demande de relance est illisible : ${SANS_ENVOI}.`;
  const refus = (anomalie: Anomalie) => anomalies([anomalie], message);
  const requete = lireObjetPortable(texte, message);

  const { factureId, destinataire, objet, corps, langue } = requete;
  if (typeof factureId !== 'string' || !UUID.test(factureId)) {
    throw refus({ code: 'CORPS', path: 'factureId', message: 'Identifiant de facture attendu.' });
  }
  if (typeof destinataire !== 'string') {
    throw refus({
      code: 'CORPS',
      path: 'destinataire',
      message: 'Adresse du destinataire attendue.',
    });
  }
  if (!destinataireValide(destinataire)) {
    throw refus({
      code: 'DESTINATAIRE',
      path: 'destinataire',
      message:
        'Une seule adresse e-mail est attendue, sans espace, virgule, point-virgule ni retour à la ligne.',
    });
  }
  if (typeof objet !== 'string') {
    throw refus({ code: 'CORPS', path: 'objet', message: 'Objet de l’e-mail attendu.' });
  }
  if (typeof corps !== 'string') {
    throw refus({ code: 'CORPS', path: 'corps', message: 'Message attendu.' });
  }
  if (langue !== undefined && langueLue(langue) === undefined) {
    throw refus({ code: 'CORPS', path: 'langue', message: 'Langue attendue : fr ou en.' });
  }
  // Ce qui part dans l'e-mail est aussi ce qui est consigné : un caractère que la base refuse (le NUL)
  // ferait échouer la consignation après l'envoi. Rien d'autre que `\t`, `\n` et `\r` comme contrôle.
  exigerAdmissible({ objet, corps }, '', 'CORPS', message, true);

  const objetNettoye = nettoyerObjet(objet);
  if (objetNettoye === '') {
    throw refus({ code: 'CORPS', path: 'objet', message: 'Objet de l’e-mail attendu.' });
  }
  if (corps.trim() === '' || [...corps].length > CORPS_MAX) {
    throw refus({
      code: 'CORPS',
      path: 'corps',
      message: `Message attendu, de ${CORPS_MAX} caractères au plus.`,
    });
  }
  return { factureId, destinataire, objet: objetNettoye, corps, langue: langueLue(langue) };
}

/** Le gestionnaire de la route, monté par `app.ts` sur la requête brute. */
export function gestionnaire(deps: Dependances): (req: Request) => Promise<Response> {
  return traiter(async (req) => {
    // 1. Authentifier : l'entreprise vient du jeton, par `membres` ; la suppression du compte ne doit
    // pas être demandée.
    const ctx = await contexte(req, deps);
    exigerCompteActif(ctx, SANS_ENVOI);
    const { factureId, destinataire, objet, corps, langue } = lireCorps(
      await lireTexte(req, PLAFOND_REQUETE),
    );
    const e = ctx.entrepriseId;

    // La facture de l'entreprise du compte, et son reste dû d'après la vue de suivi (qui déduit les
    // paiements et les avoirs ; un avoir n'y figure pas). Inconnue ou d'une autre entreprise : la même
    // réponse, rien ne dit que l'identifiant existe ailleurs. `reste_du` (des centimes, un `bigint`
    // que postgres.js rendrait en texte) est lu en `float8`, exact jusqu'à 2^53 ; il est `null` sans
    // ligne de suivi, et la devise et la langue de la facture servent à l'habillage du message.
    const [facture] = await systeme(
      deps.sql,
      (q) =>
        q<
          {
            numero: string;
            pdf_chemin: string;
            echeance: string | null;
            reste_du: number | null;
            devise: string;
            langue_facture: string | null;
          }[]
        >`
      select f.numero, f.pdf_chemin, f.date_echeance::text as echeance,
             s.reste_du::float8 as reste_du, f.devise,
             f.appearance ->> 'language' as langue_facture
        from public.factures f
        left join public.suivi_factures s on s.entreprise_id = f.entreprise_id and s.facture_id = f.id
       where f.id = ${factureId} and f.entreprise_id = ${e}`,
    );
    if (!facture) throw erreur(403, 'DROITS', 'Cette facture n’existe pas dans votre entreprise.');

    // Une échéance du jour n'est pas encore passée ; une facture sans échéance n'est jamais en retard.
    // « Aujourd'hui » est celui de la route, comme pour `emettre` (les tests le fixent).
    if (
      facture.echeance === null ||
      facture.echeance >= aujourdhui(req, deps.config) ||
      facture.reste_du === null ||
      facture.reste_du <= 0
    ) {
      throw anomalies(
        [
          {
            code: 'PAS_DE_RETARD',
            path: 'factureId',
            message:
              'Cette facture n’est pas en retard : l’échéance n’est pas passée ou rien n’est dû.',
          },
        ],
        `La facture n’est pas à relancer : ${SANS_ENVOI}.`,
      );
    }

    // Ce que l'habillage du message dit de la facture, lu une fois la facture reconnue en retard.
    const echeance = facture.echeance;
    const resteDu = facture.reste_du;
    // La langue du texte : celle que le Studio demande, sinon celle de la facture, sinon le français.
    const langueMessage: Langue = langue ?? langueLue(facture.langue_facture) ?? 'fr';

    // 2. L'adresse du compte, puis le SIREN du vendeur (le profil de l'entreprise).
    if (!ctx.confirme) {
      throw erreur(
        403,
        'NON_CONFIRME',
        'Confirmez l’adresse e-mail du compte avant de relancer une facture.',
      );
    }
    const [vendeur] = await systeme(
      deps.sql,
      (q) => q<{ siren: string | null; nom: string | null }[]>`
      select profil -> 'seller' ->> 'siren' as siren, profil -> 'seller' ->> 'name' as nom
        from public.entreprises where id = ${e}`,
    );
    if (!vendeur?.siren?.trim()) {
      throw anomalies(
        [
          {
            code: 'SIREN',
            path: 'company.seller.siren',
            message:
              'Renseignez le SIREN du vendeur dans la fiche de l’entreprise avant de relancer.',
          },
        ],
        `Le SIREN du vendeur est absent : ${SANS_ENVOI}.`,
      );
    }
    // La configuration de l'envoi se vérifie avant de prendre le verrou : un secret absent est une
    // panne du serveur (500), pas une relance refusée.
    const expediteur = expediteurConfigure(deps.config, deps.stockage);

    // Le PDF de la facture, lu avant le verrou (la facture est figée, et la lecture est lente) :
    // son chemin est celui que la ligne de l'entreprise porte, et il doit être
    // dans le dossier de l'entreprise (spec § 11).
    if (!facture.pdf_chemin.startsWith(`${e}/`)) {
      throw new Error('Le chemin du PDF de la facture sort du dossier de l’entreprise.');
    }
    const pdf = await lireLePdf(deps, facture.pdf_chemin);

    // 3. La transaction, en rôle système : verrou de l'entreprise et limites, essai de la
    // consignation, composition, envoi, consignation (voir l'en-tête).
    const relance = await systeme(deps.sql, async (tx) => {
      const niveau = await appliquerLimites(tx, e, factureId, req, deps.config);

      // L'entreprise que la relance référence (clé étrangère) est tenue jusqu'à la fin de la transaction :
      // l'essai de consignation ci-dessous la prend aussi, mais sa défaite aussitôt la relâche, et la purge
      // d'un compte (`purger`) pourrait supprimer l'entreprise pendant l'appel à Brevo, puis faire échouer
      // la vraie consignation après l'envoi. Ainsi tenue, elle ne se supprime qu'après la relance (la purge
      // attend, puis reprend la nuit suivante). La facture n'a pas à l'être : elle ne disparaît que par la
      // suppression en cascade de l'entreprise, et la tenir ferait attendre un paiement (`for update` sur
      // la facture, sous le délai de 8 secondes des comptes) pendant tout l'envoi. Supprimée depuis la
      // lecture de la facture, l'entreprise n'est pas trouvée, et l'essai de consignation échoue sur la clé
      // étrangère, avant tout envoi.
      await tx`select 1 from public.entreprises where id = ${e} for key share`;

      const consigner = (q: Sql, etat: 'envoyee' | 'refusee', messageId: string | null) =>
        q<[{ id: string }]>`
          insert into public.relances (
            entreprise_id, facture_id, niveau, envoyee_le, destinataire, objet, corps, message_id,
            etat
          ) values (
            ${e}, ${factureId}, ${niveau}, clock_timestamp(), ${destinataire}, ${objet}, ${corps},
            ${messageId}, ${etat}
          )
          returning id`;

      // L'essai : la même ligne, défaite aussitôt. Si la base la refuse, c'est avant l'envoi.
      const essai = new Error('essai de consignation');
      try {
        await (tx as unknown as TransactionSql).savepoint(async (sp) => {
          await consigner(sp as unknown as Sql, 'envoyee', null);
          throw essai;
        });
      } catch (echec) {
        if (echec !== essai) throw echec;
      }

      const message = composer({
        objet,
        corps,
        entreprise: vendeur.nom ?? '',
        destinataire,
        replyTo: ctx.email,
        numero: facture.numero,
        pdf,
        expediteur: deps.config.relancesExpediteur,
        langue: langueMessage,
        resteDu,
        devise: facture.devise,
        echeance,
      });

      // 4. L'envoi, sous le verrou. Un refus de Brevo ne lève pas ici : lever annulerait la
      // transaction, et la ligne `refusee` avec elle. Une issue inconnue se consigne comme un envoi.
      // Toute autre exception est une panne (500).
      let messageId: string | null = null;
      let refus: number | undefined;
      let incertain = false;
      try {
        ({ messageId } = await expediteur.envoyer(message));
      } catch (echec) {
        if (echec instanceof ErreurBrevo) refus = echec.statut;
        else if (echec instanceof EnvoiIncertain) incertain = true;
        else throw echec;
      }

      // 5. Consigner, dans tous les cas. L'instant est celui de l'envoi, et non du début de la
      // transaction : une requête qui a attendu le verrou ne date pas sa relance d'avant celle qui l'a
      // précédée. L'identifiant que Brevo rend est nettoyé (une ligne, 200 caractères) : ce n'est pas
      // nous qui l'avons écrit.
      const identifiant = messageId === null ? '' : uneLigne(messageId, MESSAGE_ID_MAX);
      const [ligne] = await consigner(
        tx,
        refus === undefined ? 'envoyee' : 'refusee',
        identifiant === '' ? null : identifiant,
      );
      return { id: ligne.id, niveau, refus, incertain };
    });

    // La transaction est validée : la ligne `refusee` est consignée, le 502 peut partir. Le statut de
    // Brevo va aux journaux du serveur, sans rien de sa réponse ni de la clé.
    if (relance.refus !== undefined) {
      console.error(JSON.stringify({ relancer: 'refus de Brevo', statut: relance.refus }));
      throw erreur(
        502,
        'ENVOI',
        'Le service d’envoi a refusé l’e-mail : la relance n’est pas partie.',
      );
    }
    if (relance.incertain) {
      console.error(JSON.stringify({ relancer: 'issue de l’envoi inconnue chez Brevo' }));
      return json({ id: relance.id, niveau: relance.niveau, incertain: true }, 201);
    }
    return json({ id: relance.id, niveau: relance.niveau }, 201);
  });
}
