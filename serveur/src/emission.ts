/**
 * Le cœur d'émission (spec § 7, étapes 5 à 10), commun au Studio (`emettre`) et à l'API
 * (`POST /v1/factures`) : sous le verrou de la numérotation, la facture reçoit le premier numéro
 * libre, est validée par le SDK, son PDF Factur-X déposé, puis elle est enregistrée et la
 * numérotation avancée. L'appelant ouvre la transaction (`systeme`), pose le verrou par
 * `verrouillerNumerotation`, fait ses propres contrôles sous ce verrou (rejeu, limites), puis appelle
 * `emettreSousVerrou`. Les refus sont des `Response` levées, avant toute écriture en base.
 *
 * Outre les bornes du § 7 (étape 5), une numérotation annuelle n'admet pas de date antérieure au
 * 1er janvier de son année (Ruling 30) : une facture de l'année précédente prendrait le rang 1 de la
 * série en cours. Elle passe par l'import des factures locales.
 *
 * Le numéro attribué est le premier libre de la numérotation (Ruling 55) : des factures importées
 * (`origine = 'importee'`) peuvent occuper les rangs qui suivent, en particulier quand l'année de la
 * numérotation est en retard sur la leur (la remise à zéro annuelle repartirait sur leurs numéros, et
 * ni `prochain` ni `annee` n'y changeraient rien). Un numéro sauté n'est pas un trou : une facture le
 * porte. La recherche va par lots de rangs, une requête par lot, et s'arrête au bout d'une borne :
 * au-delà, 409 `DOUBLON`, avec `details.compteur` faux si le gabarit n'a pas de compteur (`{N…}`).
 *
 * Seul un PDF déjà déposé peut rester sans facture (étape 9) : la purge (`purger`) efface ces
 * orphelins au bout d'un jour.
 */
import { type Invoice, validateInvoice } from 'facturx-sdk';
import type { Sql } from 'postgres';
import {
  advance,
  formatNumber,
  type Numbering,
  nextRank,
  numberProblems,
} from '../../site-src/shared/numerotation.ts';
import { serialiser } from './commun/corps.js';
import { type Anomalie, anomalies, erreur } from './commun/erreurs.js';
import { enregistrerFacture } from './commun/factures.js';
import { type ApparenceEmise, produirePdf } from './commun/pdf.js';
import { controlerDate } from './routes/regles.js';
import type { Stockage } from './stockage.js';

/**
 * La facture sous le numéro `numero` : la référence de paiement (BT-83) qui rappelait l'ancien numéro
 * le rappelle aussi. L'émission du Studio et le mode test de l'API numérotent de même.
 */
export function numeroter(invoice: Invoice, numero: string): Invoice {
  const numerotee: Invoice = { ...invoice, id: numero };
  if (typeof invoice.id === 'string' && invoice.id !== '') {
    if (invoice.remittanceInformation === invoice.id) numerotee.remittanceInformation = numero;
  }
  return numerotee;
}
/** La fin des messages de refus : tout refus survient avant la validation de la transaction. */
export const SANS_NUMERO = 'aucun numéro n’a été consommé';

/**
 * La recherche du premier numéro libre (Ruling 55) : des lots de 100 rangs, chacun vérifié en une
 * requête, 100 lots au plus (10 000 numéros pris d'affilée) avant de renoncer (409 `DOUBLON`).
 */
const RANGS_PAR_LOT = 100;
const LOTS_MAX = 100;

/** Le compteur d'un gabarit (`{N…}`) : sans lui, toutes les factures auraient le même numéro. */
const COMPTEUR = /\{N+\}/;

/** La ligne de `numerotation` de l'entreprise, lue sous verrou. */
export interface EtatNumerotation {
  gabarit: string;
  prochain: number;
  annuelle: boolean;
  annee: number | null;
}

/** Ce qu'il faut pour émettre une facture, une fois les contrôles de l'appelant faits. */
export interface DemandeEmission {
  /** Tiré par l'appelant : il nomme le PDF, déposé avant que la facture soit enregistrée. */
  factureId: string;
  entrepriseId: string;
  emisePar: string;
  origine: 'emise' | 'api';
  /** La facture, avec le numéro proposé (remplacé par celui qu'attribue le serveur). */
  invoice: Invoice;
  /**
   * Le formulaire du Studio : déjà en texte JSON portable (celui de la base, pour un brouillon), ou un
   * objet, sérialisé ici avant le dépôt du PDF.
   */
  form: unknown;
  appearance: ApparenceEmise;
  /** Le client de la bibliothèque, que l'appelant a vérifié être de l'entreprise (Ruling 29). */
  clientId: string | null;
  brouillonId: string | null;
  /** La date du jour à Paris (`aujourdhui(req, config)`). */
  aujourdhui: string;
  cleApiId?: string;
  cleIdempotence?: string;
  empreinteRequete?: Uint8Array;
}

export interface FactureEmise {
  id: string;
  numero: string;
  /** La facture telle qu'enregistrée : numérotée et validée par le SDK. */
  facture: Invoice;
  pdfChemin: string;
}

/**
 * Pose le verrou de la numérotation de l'entreprise et la lit. Le verrou fait se suivre les émissions
 * de l'entreprise : chacune lit le rang que la précédente a laissé. `set local` annonce l'émission au
 * déclencheur de la numérotation, qui la laisse seule changer l'année et repartir à 1
 * (migration 000200). `tx` est une transaction ouverte par `systeme`.
 */
export async function verrouillerNumerotation(
  tx: Sql,
  entrepriseId: string,
): Promise<EtatNumerotation> {
  await tx`set local facturx.emission = 'on'`;
  const [ligne] = await tx<EtatNumerotation[]>`
    select gabarit, prochain, annuelle, annee from public.numerotation
     where entreprise_id = ${entrepriseId}
       for update`;
  if (!ligne) throw new Error('numérotation absente pour l’entreprise');
  return ligne;
}

/**
 * Le premier numéro de la numérotation que l'entreprise n'a pas encore, à partir du rang `depart`
 * (Ruling 55) ; rien si les `RANGS_PAR_LOT × LOTS_MAX` suivants sont tous pris. Chaque lot est
 * vérifié en une requête, la liste passée comme un seul tableau (`= any($1::text[])`) : une liste
 * dépliée (`in (...)`) compterait un paramètre par numéro. Exact sous le verrou de la numérotation,
 * que prend aussi `importer`.
 */
async function premierNumeroLibre(
  q: Sql,
  entrepriseId: string,
  gabarit: string,
  depart: number,
  date: string,
): Promise<string | undefined> {
  // Un gabarit sans compteur (`{N…}`) ne donne qu'un numéro : un seul lot suffit à le savoir pris.
  const lots = COMPTEUR.test(gabarit) ? LOTS_MAX : 1;
  for (let lot = 0; lot < lots; lot++) {
    const debut = depart + lot * RANGS_PAR_LOT;
    const numeros = Array.from({ length: RANGS_PAR_LOT }, (_, i) =>
      formatNumber(gabarit, debut + i, date),
    );
    const pris = await q<{ numero: string }[]>`
      select numero from public.factures
       where entreprise_id = ${entrepriseId} and numero = any(${numeros}::text[])`;
    const occupes = new Set(pris.map((l) => l.numero));
    const libre = numeros.find((n) => !occupes.has(n));
    if (libre !== undefined) return libre;
  }
  return undefined;
}

/**
 * Le contrôle de date de l'étape 5 : 409 `DATE` (avec `details {min, max}`) si `issueDate` sort des
 * bornes. `derniere` est la date de la dernière facture de l'entreprise, `null` s'il n'y en a pas.
 * Le mode test de l'API le refait sans verrou, sur la même règle.
 */
export function verifierDate(
  issueDate: string,
  aujourdhui: string,
  derniere: string | null,
  etat: Pick<EtatNumerotation, 'annuelle' | 'annee'>,
): void {
  const bornes = controlerDate(
    issueDate,
    aujourdhui,
    derniere ?? undefined,
    etat.annuelle ? `${String(etat.annee).padStart(4, '0')}-01-01` : undefined,
  );
  if (bornes) {
    throw erreur(
      409,
      'DATE',
      `La date d’émission sort des dates admises : ${SANS_NUMERO}.`,
      bornes,
    );
  }
}

/**
 * L'étape 7 : valide la facture numérotée. Un corps qui n'a pas la forme d'une facture peut faire
 * lever le SDK : c'est une anomalie, pas une panne. Lève 422 `ANOMALIES`.
 */
export function validerFacture(numerotee: Invoice): Invoice {
  let resultat: ReturnType<typeof validateInvoice>;
  try {
    resultat = validateInvoice(numerotee);
  } catch {
    throw anomalies(
      [{ code: 'CORPS', path: 'invoice', message: 'La facture est illisible.' }],
      `La facture est illisible : ${SANS_NUMERO}.`,
    );
  }
  if (!resultat.ok) {
    throw anomalies(resultat.issues, `La facture comporte des anomalies : ${SANS_NUMERO}.`);
  }
  return resultat.invoice;
}

/**
 * Les étapes 5 à 10 de l'émission, sous le verrou que `verrouillerNumerotation` a posé et dont `etat`
 * est la lecture : date, numéro, validation, origine d'un avoir, PDF, enregistrement, numérotation.
 */
export async function emettreSousVerrou(
  tx: Sql,
  stockage: Stockage,
  etat: EtatNumerotation,
  d: DemandeEmission,
): Promise<FactureEmise> {
  const e = d.entrepriseId;
  const { invoice } = d;

  // 5. Contrôler la date : ni après aujourd'hui (Paris), ni avant la dernière facture, ni, en
  // numérotation annuelle, avant le 1er janvier de son année (Ruling 30).
  const [{ derniere }] = await tx<[{ derniere: string | null }]>`
    select max(date_emission)::text as derniere from public.factures where entreprise_id = ${e}`;
  verifierDate(invoice.issueDate, d.aujourdhui, derniere, etat);

  // 6. Attribuer le numéro : le premier libre de la numérotation (Ruling 55).
  const numbering: Numbering = {
    pattern: etat.gabarit,
    next: etat.prochain,
    yearly: etat.annuelle,
    // `annee` n'est jamais nulle en base (`not null`) : le type de l'état suit celui de l'interface.
    year: etat.annee as number,
  };
  const depart = nextRank(numbering, invoice.issueDate);
  const numero = await premierNumeroLibre(tx, e, numbering.pattern, depart, invoice.issueDate);
  if (!numero) {
    const pris = formatNumber(numbering.pattern, depart, invoice.issueDate);
    // Sans compteur, le gabarit ne donne que ce numéro-là : `details.compteur` (additif) le dit
    // au Studio, qui propose alors d'en ajouter un plutôt que d'attendre un numéro suivant.
    const compteur = COMPTEUR.test(numbering.pattern);
    const lesSuivants = compteur
      ? ` et les ${RANGS_PAR_LOT * LOTS_MAX - 1} suivants sont déjà pris : changez le gabarit de la numérotation`
      : ' est déjà pris, et le gabarit n’a pas de compteur qui en donnerait un autre : ajoutez-en un ({NNNN}), ou changez le gabarit';
    throw erreur(409, 'DOUBLON', `Le numéro ${pris}${lesSuivants}. ${SANS_NUMERO}.`, {
      numero: pris,
      compteur,
    });
  }
  const problemes = numberProblems(numero);
  if (problemes.length > 0) {
    throw anomalies(
      problemes.map((probleme) =>
        probleme === 'length'
          ? { code: 'BR-FR-01', path: 'id', message: `${numero} : 35 caractères au plus.` }
          : {
              code: 'BR-FR-02',
              path: 'id',
              message: `${numero} : caractères A-Z a-z 0-9 - + _ /.`,
            },
      ),
      `Le gabarit de la numérotation produit un numéro invalide : ${SANS_NUMERO}.`,
    );
  }
  // Le numéro proposé, et la référence de paiement qui le rappelait.
  const numerotee = numeroter(invoice, numero);

  // 7. Valider la facture numérotée.
  const facture = validerFacture(numerotee);
  // Sérialisés ici, avant le dépôt du PDF : le SDK laisse passer une propriété inconnue, et une
  // imbrication que `toPortableJson` ne sait pas écrire le ferait lever à l'étape 10, PDF déposé.
  const factureJson = serialiser(
    facture,
    'invoice',
    'CORPS',
    `La facture est trop imbriquée : ${SANS_NUMERO}.`,
  );
  const formJson =
    typeof d.form === 'string'
      ? d.form
      : serialiser(d.form, 'form', 'CORPS', `Le formulaire est trop imbriqué : ${SANS_NUMERO}.`);
  const appearanceJson = serialiser(
    d.appearance,
    'appearance',
    'CORPS',
    `La demande d’émission est illisible : ${SANS_NUMERO}.`,
  );

  // 8. Un avoir cite des factures de l'entreprise, et la première devient son origine ; elles sont
  // dans sa devise (`controlerDeviseDeLAvoir`, avant le verrou). La liste des types d'avoir est celle
  // de la base, que la vue de suivi applique aussi.
  let origine: string | null = null;
  const [{ avoir }] = await tx<[{ avoir: boolean }]>`
    select public.est_un_avoir(${facture.typeCode}) as avoir`;
  if (avoir) {
    const absentes: Anomalie[] = [];
    for (const [i, citee] of (facture.references?.precedingInvoices ?? []).entries()) {
      const [trouvee] = await tx<{ id: string }[]>`
        select id from public.factures where entreprise_id = ${e} and numero = ${citee.id}`;
      // Le message ne dit pas si ce numéro existe dans une autre entreprise.
      if (!trouvee) {
        absentes.push({
          code: 'ORIGINE',
          path: `references.precedingInvoices[${i}].id`,
          message: `Aucune facture ${citee.id} parmi celles de l’entreprise.`,
        });
      }
      origine ??= trouvee?.id ?? null;
    }
    if (absentes.length > 0) {
      throw anomalies(absentes, `L’avoir cite une facture inconnue : ${SANS_NUMERO}.`);
    }
  }

  // 9. Produire le PDF, une fois, et le déposer avant d'enregistrer la facture qui le désigne.
  const pdf = await produirePdf(facture, d.appearance, e, stockage);
  const pdfChemin = `${e}/${d.factureId}.pdf`;
  await stockage.deposer('factures', pdfChemin, pdf, 'application/pdf', { remplacer: false });

  // 10. Enregistrer la facture (montants de `invoice.totals`, facture sous sa forme portable) et
  // avancer la numérotation ; l'appelant finit sa transaction (`systeme` valide en sortant).
  await enregistrerFacture(tx, {
    id: d.factureId,
    entrepriseId: e,
    facture,
    clientId: d.clientId,
    invoice: factureJson,
    form: formJson,
    appearance: appearanceJson,
    pdfChemin,
    factureOrigineId: origine,
    brouillonId: d.brouillonId,
    origine: d.origine,
    emisePar: d.emisePar,
    ...(d.cleApiId !== undefined && { cleApiId: d.cleApiId }),
    ...(d.cleIdempotence !== undefined && { cleIdempotence: d.cleIdempotence }),
    ...(d.empreinteRequete !== undefined && { empreinteRequete: d.empreinteRequete }),
  });
  const suivante = advance(numbering, facture.issueDate, numero);
  await tx`
    update public.numerotation set prochain = ${suivante.next}, annee = ${suivante.year}
     where entreprise_id = ${e}`;
  return { id: d.factureId, numero, facture, pdfChemin };
}
