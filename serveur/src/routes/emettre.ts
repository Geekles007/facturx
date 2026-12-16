/**
 * Route `emettre` (spec § 7) : le brouillon d'une entreprise devient une facture émise, avec
 * le numéro que le serveur attribue, validée par le SDK, son PDF Factur-X déposé, le tout dans une
 * transaction.
 *
 *   POST /serveur/emettre   { brouillonId, version, invoice, appearance, clientId? },
 *                                en JSON portable, 10 Mio au plus
 *
 * `invoice` est construite par le Studio (traduction du formulaire, `computeTotals`) et porte le
 * numéro qu'il propose ; le serveur le remplace par celui qu'il attribue. `clientId`, l'uid du client
 * dans la bibliothèque du Studio, n'est retenu que s'il désigne un client de l'entreprise (Ruling 29).
 * Réponse 201 `{ id, numero }`, ou 200 avec le même corps pour un rejeu du même brouillon. Erreurs
 * (§ 13) : 401 `SESSION`, 403 `DROITS`, `NON_CONFIRME` ou `SUPPRESSION` (pendant le délai de grâce de la
 * suppression du compte, spec § 12), 409 `BROUILLON_MODIFIE`, `DATE` ou `DOUBLON`, 413 et 422
 * `ANOMALIES`, 429 `LIMITE`, 500 `INTERNE`.
 *
 * Le cœur de l'émission (étapes 5 à 10 : date, numéro, validation, PDF, enregistrement) est dans
 * `emission.ts`, commun avec l'API ; cette route garde ce qui tient au brouillon : le rejeu par
 * `brouillonId`, la limite par heure, la vérification du brouillon et sa suppression.
 *
 * Tout refus survient avant la validation de la transaction : aucun numéro n'est consommé, et le
 * brouillon reste intact. Seul un PDF déjà déposé peut rester sans facture (étape 9) : la
 * purge (`purger`) efface ces orphelins au bout d'un jour, et on ne tente pas de le faire ici, dans
 * un chemin d'erreur qui pourrait lui-même échouer.
 */
import { type Invoice, isValidIsoDate } from 'facturx-sdk';
import type { Sql } from 'postgres';
import type { Dependances } from '../app.js';
import { aujourdhui, contexte, exigerCompteActif } from '../commun/contexte.js';
import {
  estObjet,
  exigerAdmissible,
  lireObjetPortable,
  lireTexte,
  serialiser,
  UUID,
} from '../commun/corps.js';
import { dateAdmise } from '../commun/dates.js';
import { type Anomalie, anomalies, erreur, json, traiter } from '../commun/erreurs.js';
import { reessayerApres } from '../commun/factures.js';
import { type ApparenceEmise, lireApparence } from '../commun/pdf.js';
import { systeme } from '../db.js';
import { emettreSousVerrou, SANS_NUMERO, verrouillerNumerotation } from '../emission.js';

/** Émissions par heure et par compte (spec § 11), comptées sur `factures.emise_le`. */
const LIMITE_PAR_HEURE = 60;

interface Corps {
  brouillonId: string;
  version: number;
  invoice: Invoice;
  appearance: ApparenceEmise;
  clientId: string | undefined;
}

/** Le corps de la requête, vérifié dans sa forme ; la facture elle-même l'est par le SDK. */
function lireCorps(texte: string): Corps {
  const message = `La demande d’émission est illisible : ${SANS_NUMERO}.`;
  const refus = (anomalie: Anomalie) => anomalies([anomalie], message);
  const corps = lireObjetPortable(texte, message);
  if (typeof corps.brouillonId !== 'string' || !UUID.test(corps.brouillonId)) {
    throw refus({
      code: 'CORPS',
      path: 'brouillonId',
      message: 'Identifiant de brouillon attendu.',
    });
  }
  if (!Number.isInteger(corps.version)) {
    throw refus({ code: 'CORPS', path: 'version', message: 'Version du brouillon attendue.' });
  }
  if (!estObjet(corps.invoice)) {
    throw refus({ code: 'CORPS', path: 'invoice', message: 'Facture attendue.' });
  }
  if (corps.clientId != null && typeof corps.clientId !== 'string') {
    throw refus({ code: 'CORPS', path: 'clientId', message: 'Identifiant de client attendu.' });
  }
  // Le client est cherché par ce texte, sous le verrou : un caractère nul ferait lever la requête.
  exigerAdmissible(corps.clientId, 'clientId', 'CORPS', message);
  // Les textes que `jsonb` refuserait (caractère nul, demi-substitut isolé) : un 500 à l'étape 10,
  // après le dépôt du PDF. La facture se lit depuis sa racine, comme les `Issue` du SDK.
  exigerAdmissible(corps.invoice, '', 'CORPS', message);
  const appearance = lireApparence(corps.appearance);
  exigerAdmissible(appearance, 'appearance', 'CORPS', message);
  // Sérialisable dès la lecture du corps : le cœur de l'émission la sérialise avant le dépôt du PDF,
  // et le refus vient ici, avec le message de la demande illisible.
  serialiser(appearance, 'appearance', 'CORPS', message);
  // La date est lue avant la validation (étapes 5 et 6) : elle doit déjà être une date, de l'an 1
  // au moins (Postgres refuse l'an 0, que `isValidIsoDate` admet) ; l'échéance de même, que la
  // validation laisse passer.
  const refusDate = (path: string, detail: string) =>
    anomalies(
      [{ code: 'FORMAT-DATE', path, message: detail }],
      `La facture comporte des anomalies : ${SANS_NUMERO}.`,
    );
  const { issueDate, paymentTerms } = corps.invoice;
  if (typeof issueDate !== 'string' || !isValidIsoDate(issueDate) || !dateAdmise(issueDate)) {
    throw refusDate('issueDate', 'Date d’émission (BT-2) invalide.');
  }
  const echeance = estObjet(paymentTerms) ? paymentTerms.dueDate : undefined;
  if (typeof echeance === 'string' && isValidIsoDate(echeance) && !dateAdmise(echeance)) {
    throw refusDate('paymentTerms.dueDate', 'Date d’échéance (BT-9) invalide.');
  }
  return {
    brouillonId: corps.brouillonId,
    version: corps.version as number,
    invoice: corps.invoice as unknown as Invoice,
    appearance,
    clientId: corps.clientId ?? undefined,
  };
}

/**
 * Un avoir est dans la devise des factures qu'il cite (Ruling 49) : la vue de suivi et le contrôle des
 * paiements déduisent son TTC du reste dû de sa facture, sans conversion, et la base refuse l'écriture
 * d'un tel avoir (`AVOIR_DEVISE`, migration 000900). Le refus vient ici, avant le verrou et avant le
 * dépôt du PDF : 422 `ANOMALIES`, une `Issue` sur la devise (`currency`). Seules les factures de
 * l'entreprise sont lues : un numéro d'une autre entreprise ne laisse rien voir de sa devise (il
 * reste inconnu, `ORIGINE` à l'étape 8). Une facture émise ne change plus : le contrôle n'a pas besoin
 * du verrou. Les numéros passent en un seul tableau (`= any($1::text[])`), quel que soit leur nombre :
 * une liste dépliée compterait un paramètre par numéro, au-delà du plafond de Postgres (65 535).
 * Une facture que le SDK ne saurait lire (type, devise ou références absents) passe ici
 * sans contrôle : la validation la refusera.
 */
export async function controlerDeviseDeLAvoir(
  q: Sql,
  entrepriseId: string,
  invoice: Invoice,
): Promise<void> {
  const { typeCode, currency } = invoice as { typeCode?: unknown; currency?: unknown };
  const references = (invoice as { references?: { precedingInvoices?: unknown } }).references;
  const precedentes = references?.precedingInvoices;
  if (typeof typeCode !== 'string' || typeof currency !== 'string' || !Array.isArray(precedentes)) {
    return;
  }
  const numeros = precedentes.flatMap((p) =>
    estObjet(p) && typeof p.id === 'string' && p.id !== '' ? [p.id] : [],
  );
  if (numeros.length === 0) return;
  const autres = await q<{ numero: string; devise: string }[]>`
    select numero, devise from public.factures
     where public.est_un_avoir(${typeCode}) and entreprise_id = ${entrepriseId}
       and numero = any(${numeros}::text[]) and devise <> ${currency}
     order by numero`;
  if (autres.length === 0) return;
  const citees = autres.map((f) => `${f.numero} (${f.devise})`).join(', ');
  throw anomalies(
    [
      {
        code: 'AVOIR_DEVISE',
        path: 'currency',
        message: `L’avoir est en ${currency} ; la facture citée ${citees} ne l’est pas : un avoir est dans la devise de la facture qu’il corrige.`,
      },
    ],
    `L’avoir n’est pas dans la devise de la facture qu’il cite : ${SANS_NUMERO}.`,
  );
}

/** La facture déjà émise depuis ce brouillon, s'il y en a une. */
async function factureDuBrouillon(
  q: Sql,
  entrepriseId: string,
  brouillonId: string,
): Promise<{ id: string; numero: string } | undefined> {
  const [facture] = await q<{ id: string; numero: string }[]>`
    select id, numero from public.factures
     where brouillon_id = ${brouillonId} and entreprise_id = ${entrepriseId}`;
  return facture ? { id: facture.id, numero: facture.numero } : undefined;
}

/**
 * Le formulaire du brouillon, s'il appartient à l'entreprise et en est à `version` ; sinon 409
 * `BROUILLON_MODIFIE`, que le brouillon ait changé ou qu'il ne soit pas (ou plus) de l'entreprise.
 * `verrou` : la ligne est verrouillée jusqu'à la fin de la transaction, et un enregistrement venu
 * d'un autre onglet attend la suppression du brouillon au lieu de passer entre la vérification et
 * l'émission.
 */
async function formulaireDuBrouillon(
  q: Sql,
  entrepriseId: string,
  brouillonId: string,
  version: number,
  verrou: boolean,
): Promise<string> {
  const [brouillon] = await q<{ version: number; form: string }[]>`
    select version, form::text as form from public.brouillons
     where id = ${brouillonId} and entreprise_id = ${entrepriseId}
     ${verrou ? q`for update` : q``}`;
  if (!brouillon || brouillon.version !== version) {
    throw erreur(
      409,
      'BROUILLON_MODIFIE',
      `Le brouillon a changé depuis qu’il a été ouvert : rechargez-le. ${SANS_NUMERO}.`,
    );
  }
  return brouillon.form;
}

/** Le gestionnaire de la route, monté par `app.ts` sur la requête brute. */
export function gestionnaire(deps: Dependances): (req: Request) => Promise<Response> {
  return traiter(async (req) => {
    // Tiré dès le début : il nomme le PDF, déposé avant que la facture soit enregistrée.
    const factureId = crypto.randomUUID();

    // 1. Authentifier : l'entreprise vient du jeton, par `membres` ; l'adresse doit être confirmée, et
    // la suppression du compte ne pas être demandée.
    const ctx = await contexte(req, deps);
    exigerCompteActif(ctx, SANS_NUMERO);
    if (!ctx.confirme) {
      throw erreur(
        403,
        'NON_CONFIRME',
        'Confirmez l’adresse e-mail du compte avant d’émettre une facture.',
      );
    }
    const { brouillonId, version, invoice, appearance, clientId } = lireCorps(await lireTexte(req));
    const e = ctx.entrepriseId;

    // 2. Rejouer sans dupliquer : un double clic, ou un réseau qui coupe, rend la même facture.
    const deja = await systeme(deps.sql, (q) => factureDuBrouillon(q, e, brouillonId));
    if (deja) return json(deja, 200);

    // 3. Vérifier le brouillon : ce qu'on émet est ce que l'utilisateur voit. Un avoir est dans la
    // devise des factures qu'il cite (Ruling 49) : refusé ici, avant le verrou.
    try {
      await systeme(deps.sql, async (q) => {
        await formulaireDuBrouillon(q, e, brouillonId, version, false);
        await controlerDeviseDeLAvoir(q, e, invoice);
      });
    } catch (echec) {
      // Un appel simultané du même brouillon a pu émettre entre la lecture de l'étape 2 et celle-ci :
      // le brouillon n'existe plus parce qu'il est émis, et c'est un rejeu, non un brouillon modifié.
      // Un serveur à un seul fil, que le PDF d'un autre appel occupe, laisse cet intervalle s'ouvrir.
      if (echec instanceof Response && echec.status === 409) {
        const emise = await systeme(deps.sql, (q) => factureDuBrouillon(q, e, brouillonId));
        if (emise) return json(emise, 200);
      }
      throw echec;
    }

    // 4. La transaction, en rôle système, sous le verrou de la numérotation.
    const emise = await systeme(deps.sql, async (tx) => {
      const etat = await verrouillerNumerotation(tx, e);

      // Le rejeu, de nouveau : un appel simultané du même brouillon a pu émettre pendant l'attente.
      const rejeu = await factureDuBrouillon(tx, e, brouillonId);
      if (rejeu) return { ...rejeu, rejeu: true };

      // La limite de débit, exacte sous le verrou : la 60e émission de l'heure, s'il y en a une, dit
      // quand la fenêtre se libère.
      const libre = await reessayerApres(tx, e, 'emise', LIMITE_PAR_HEURE);
      if (libre) {
        throw erreur(
          429,
          'LIMITE',
          `${LIMITE_PAR_HEURE} factures émises dans l’heure : réessayez plus tard. ${SANS_NUMERO}.`,
          { reessayerApres: libre.toISOString() },
        );
      }
      const form = await formulaireDuBrouillon(tx, e, brouillonId, version, true);

      // Le client de la bibliothèque n'est retenu que s'il est de l'entreprise (Ruling 29) ; sinon
      // `null`, sans erreur : un uid d'une autre entreprise ne se distingue pas d'un uid inconnu.
      const [client] =
        clientId === undefined
          ? []
          : await tx<{ id: string }[]>`
              select id from public.clients where entreprise_id = ${e} and id = ${clientId}`;

      // 5 à 10. Le cœur de l'émission (`emission.ts`), puis le brouillon supprimé ; `systeme` valide
      // en sortant.
      const { id, numero } = await emettreSousVerrou(tx, deps.stockage, etat, {
        factureId,
        entrepriseId: e,
        emisePar: ctx.userId,
        origine: 'emise',
        invoice,
        form,
        appearance,
        clientId: client?.id ?? null,
        brouillonId,
        aujourdhui: aujourdhui(req, deps.config),
      });
      await tx`delete from public.brouillons where id = ${brouillonId} and entreprise_id = ${e}`;
      return { id, numero, rejeu: false };
    });

    const { rejeu, ...corps } = emise;
    return json(corps, rejeu ? 200 : 201);
  });
}
