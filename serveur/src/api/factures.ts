/**
 * `POST /v1/factures` (spec API § 6) : le corps du contrat devient une facture émise par le cœur
 * d'émission (`emission.ts`), comme le Studio l'émettrait pour la même saisie.
 *
 * L'ordre des contrôles : corps (10 Mio, 413 `TAILLE`), JSON (400 `CORPS`), `Idempotency-Key`
 * (1 à 255 caractères), contrat (`lireDemande`), profil (403 `PROFIL` sans SIREN), traduction
 * (`traduire`), rejeu hors transaction, paiement, devise d'un avoir ; puis la transaction, sous le
 * verrou de la numérotation : rejeu de nouveau (deux appels simultanés de la même clé se suivent),
 * quota du mois (402 `QUOTA`), client rapproché, émission, paiement. Le rejeu rend la facture déjà
 * émise (200) si le corps est le même (empreinte SHA-256 du texte reçu), 409 `IDEMPOTENCE` sinon.
 *
 * Tout refus survient avant la validation de la transaction : aucun numéro n'est consommé. Seul un
 * PDF déjà déposé peut rester sans facture (un paiement refusé par la base) : la purge l'efface.
 */
import { createHash, randomInt } from 'node:crypto';
import { fromDecimal, type Invoice, type IsoDate, MoneyError } from 'facturx-sdk';
import { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import type { Numbering } from '../../../site-src/shared/numerotation.ts';
import {
  type CompanyProfile,
  defaultAppearance,
  defaultCompany,
  fill,
} from '../../../site-src/studio/library.ts';
import type { Dependances } from '../app.js';
import { aujourdhui } from '../commun/contexte.js';
import {
  cheminInadmissible,
  examinerJson,
  lireTexte,
  PLAFOND_CORPS,
  UUID,
} from '../commun/corps.js';
import { type ApparenceEmise, produirePdf } from '../commun/pdf.js';
import { systeme } from '../db.js';
import {
  emettreSousVerrou,
  numeroter,
  SANS_NUMERO,
  validerFacture,
  verifierDate,
  verrouillerNumerotation,
} from '../emission.js';
import { coderCurseur } from '../routes/donnees/commun.js';
import { controlerDeviseDeLAvoir } from '../routes/emettre.js';
import type { Appelant, EnvApi } from './authentification.js';
import { rapprocherClient } from './clients.js';
import { type DemandeFacture, lireDemande, type Traduction, traduire } from './contrat.js';
import { erreurApi } from './erreurs.js';
import { compterAppel } from './limites.js';
import { facturesConsommees, OFFRES, offreActive } from './offres.js';
import { type LigneFacture, presenterFacture, type StatutPaiement } from './presentation.js';

/** Durée de validité de l'URL signée du PDF, en secondes. */
const DUREE_URL = 3600;

const CONTRAINTE_IDEMPOTENCE = 'factures_cle_idempotence_key';

/** Le chemin de `cheminInadmissible` (`.lignes[0].libelle`) en chemin pointé (`lignes.0.libelle`). */
const cheminPointe = (chemin: string): string =>
  chemin.replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '');

const corps = (message: string, champ?: string): Response =>
  erreurApi(400, 'CORPS', message, champ === undefined ? {} : { champ });

/** Le corps reçu, en JSON ; 400 `CORPS` s'il n'en est pas, ou porte un texte que la base refuse. */
function lireJson(texte: string): unknown {
  const exces = examinerJson(texte);
  if (exces !== undefined) throw corps(exces);
  let valeur: unknown;
  try {
    valeur = JSON.parse(texte);
  } catch {
    throw corps('Le corps n’est pas du JSON.');
  }
  const inadmissible = cheminInadmissible(valeur);
  if (inadmissible !== undefined) {
    throw corps(
      'Le texte contient un caractère nul ou un demi-substitut isolé.',
      cheminPointe(inadmissible),
    );
  }
  return valeur;
}

/** Ce que la demande devient avant toute émission : la demande lue et sa traduction. */
interface Preparation {
  demande: DemandeFacture;
  t: Traduction;
}

/**
 * Lit la demande, le profil de l'entreprise (complété comme le Studio le complète), son apparence par
 * défaut et sa numérotation, puis traduit la demande en facture. Lève 400 `CORPS` ou 403 `PROFIL`.
 */
async function preparer(
  deps: Dependances,
  entrepriseId: string,
  valeur: unknown,
  jour: string,
): Promise<Preparation> {
  const lue = lireDemande(valeur);
  if (!lue.ok) throw corps(lue.message, lue.champ);

  const [ligne] = await systeme(
    deps.sql,
    (q) => q<
      {
        profil: unknown;
        apparence: unknown;
        gabarit: string;
        prochain: number;
        annuelle: boolean;
        annee: number;
      }[]
    >`
      select e.profil, e.apparence_defaut as apparence, n.gabarit, n.prochain, n.annuelle, n.annee
        from public.entreprises e
        join public.numerotation n on n.entreprise_id = e.id
       where e.id = ${entrepriseId}`,
  );
  if (!ligne) throw new Error('entreprise ou numérotation absente');
  const profil = fill(defaultCompany(), ligne.profil) as CompanyProfile;
  if (!profil.seller?.siren?.trim()) {
    throw erreurApi(
      403,
      'PROFIL',
      'Renseignez le SIREN de l’entreprise dans le profil du Studio avant d’émettre par l’API.',
    );
  }
  const apparence =
    ligne.apparence == null
      ? null
      : (fill(defaultAppearance(), ligne.apparence) as unknown as ApparenceEmise);
  const numerotation: Numbering = {
    pattern: ligne.gabarit,
    next: ligne.prochain,
    yearly: ligne.annuelle,
    year: ligne.annee,
  };
  const traduite = traduire(lue.demande, profil, numerotation, apparence, jour);
  if (!traduite.ok) {
    const [premiere] = traduite.anomalies;
    throw corps(premiere?.message ?? 'corps invalide', premiere?.path);
  }
  return { demande: lue.demande, t: traduite.t };
}

/** Le paiement à enregistrer avec la facture, vérifié ; montant en centimes. */
interface PaiementAEnregistrer {
  date: string;
  moyen: string;
  montant: number;
}

/**
 * Le paiement de la demande, s'il y en a un, contrôlé avant la transaction (Décision 11) : pas sur un
 * avoir, pas sur une facture au net à payer nul, un montant positif qui n'excède pas le net à payer
 * (par défaut, le net à payer), une date ni antérieure à la facture ni postérieure à aujourd'hui.
 * Le déclencheur de `paiements` refait ces contrôles dans la transaction.
 */
function controlerPaiement(
  d: DemandeFacture,
  invoice: Invoice,
  jour: string,
): PaiementAEnregistrer | undefined {
  const p = d.paiement;
  if (!p) return undefined;
  if (d.type === 'avoir') throw corps('Un avoir ne reçoit pas de paiement.', 'paiement');
  const net = invoice.totals.amountDueForPayment as number;
  if (net <= 0) {
    throw corps('Le net à payer est nul : aucun paiement à enregistrer.', 'paiement');
  }
  const montant = p.montant === undefined ? net : fromDecimal(p.montant, 2);
  if (montant <= 0) throw corps('Le montant du paiement doit être positif.', 'paiement.montant');
  if (montant > net) {
    throw corps('Le montant du paiement dépasse le net à payer.', 'paiement.montant');
  }
  if (p.date < invoice.issueDate || p.date > jour) {
    throw corps(
      'La date du paiement ne peut être ni antérieure à la facture, ni future.',
      'paiement.date',
    );
  }
  return { date: p.date, moyen: p.moyen, montant };
}

type LigneRejeu = LigneFacture & { empreinte_requete: Uint8Array | null };

/** La facture de l'entreprise émise sous cette `Idempotency-Key`, s'il y en a une. */
async function factureDeLaCle(
  q: Sql,
  entrepriseId: string,
  cle: string,
): Promise<LigneRejeu | undefined> {
  const [l] = await q<
    (Omit<LigneRejeu, 'ht' | 'ttc' | 'net_a_payer'> & {
      ht: string;
      ttc: string;
      net_a_payer: string;
    })[]
  >`
    select id, numero, type_code, date_emission::text, date_echeance::text, devise, ht, ttc,
           net_a_payer, pdf_chemin, empreinte_requete
      from public.factures
     where entreprise_id = ${entrepriseId} and cle_idempotence = ${cle}`;
  // Les `bigint` arrivent en texte : des centimes, entiers sûrs.
  return l && { ...l, ht: Number(l.ht), ttc: Number(l.ttc), net_a_payer: Number(l.net_a_payer) };
}

/** Le rejeu : la facture déjà émise si le corps est le même, 409 `IDEMPOTENCE` sinon. */
function rejouer(ligne: LigneRejeu, empreinte: Buffer): LigneFacture {
  if (!ligne.empreinte_requete || !empreinte.equals(Buffer.from(ligne.empreinte_requete))) {
    throw erreurApi(
      409,
      'IDEMPOTENCE',
      'Cette Idempotency-Key a déjà servi pour une autre demande : choisissez-en une nouvelle.',
    );
  }
  const { empreinte_requete: _, ...facture } = ligne;
  return facture;
}

/**
 * L'en-tête `Content-Disposition` du PDF de la facture `numero`. Un en-tête HTTP ne porte que du
 * Latin-1 (un « € » ferait lever `Response`, un 500) : `filename` en garde un nom de secours en ASCII
 * imprimable (tout autre caractère, `"` et `\` deviennent `_`), `filename*` le numéro exact en UTF-8
 * (RFC 6266, RFC 8187), que les clients récents préfèrent.
 */
export function dispositionPdf(numero: string): string {
  const secours = numero.replace(/[^\x20-\x7e]|["\\]/g, '_');
  // `encodeURIComponent` laisse `'`, `(`, `)` et `*`, que RFC 8187 n'admet pas sans encodage.
  const exact = encodeURIComponent(numero).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${secours}.pdf"; filename*=UTF-8''${exact}.pdf`;
}

/**
 * L'URL signée du PDF de `ligne`, valable `DUREE_URL` secondes, et son expiration en ISO à la seconde.
 * L'heure est prise avant de signer : l'expiration annoncée ne dépasse jamais celle de la signature.
 */
async function lienPdf(
  deps: Dependances,
  ligne: LigneFacture,
): Promise<{ url: string; expire_le: string }> {
  const debut = Date.now();
  const url = await deps.stockage.urlSignee('factures', ligne.pdf_chemin, DUREE_URL);
  const expire = new Date(debut + DUREE_URL * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { url, expire_le: expire };
}

/** La réponse : la facture et l'URL signée de son PDF (`lienPdf`). */
async function repondre(
  deps: Dependances,
  ligne: LigneFacture,
  statut: 200 | 201,
): Promise<Response> {
  return new Response(JSON.stringify(presenterFacture(ligne, 'live', await lienPdf(deps, ligne))), {
    status: statut,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/**
 * Un avoir cite le numéro d'une facture de l'entreprise (`facture_origine`) ; la date de celle-ci
 * (BT-26, BR-FR-CO-05) est lue ici et posée sur la facture et le formulaire. Un numéro inconnu :
 * 422 `ORIGINE`, sans dire s'il existe dans une autre entreprise. Une facture émise ne change plus :
 * la lecture n'a pas besoin du verrou.
 */
async function daterLesFacturesCitees(q: Sql, entrepriseId: string, t: Traduction): Promise<void> {
  const citees = t.invoice.references?.precedingInvoices ?? [];
  if (citees.length === 0) return;
  const numeros = citees.map((p) => p.id);
  const trouvees = await q<{ numero: string; date: string }[]>`
    select numero, date_emission::text as date from public.factures
     where entreprise_id = ${entrepriseId} and numero = any(${numeros}::text[])`;
  const dates = new Map(trouvees.map((f) => [f.numero, f.date]));
  const absentes = citees.filter((p) => !dates.has(p.id));
  if (absentes.length > 0) {
    throw erreurApi(422, 'ORIGINE', `L’avoir cite une facture inconnue : ${SANS_NUMERO}.`, {
      anomalies: absentes.map((p) => ({
        code: 'ORIGINE',
        path: 'facture_origine',
        message: `Aucune facture ${p.id} parmi celles de l’entreprise.`,
      })),
    });
  }
  t.invoice = {
    ...t.invoice,
    references: {
      ...t.invoice.references,
      precedingInvoices: citees.map((p) => ({ ...p, issueDate: dates.get(p.id) as IsoDate })),
    },
  };
  for (const p of t.form.references.precedingInvoices) {
    p.issueDate = dates.get(p.id.trim()) ?? p.issueDate;
  }
}

/** Le numéro d'une facture d'essai : `TEST-AAAAMMJJ-XXXXXX` (6 caractères base36 en majuscules). */
export function numeroDeTest(jour: string): string {
  let suffixe = '';
  for (let i = 0; i < 6; i++) suffixe += randomInt(36).toString(36).toUpperCase();
  return `TEST-${jour.replaceAll('-', '')}-${suffixe}`;
}

/** Les plafonds du mode test : 100 émissions par jour et par clé. */
const EMISSIONS_TEST_PAR_JOUR = 100;

/**
 * Le mode test (spec API § 6) : les contrôles de l'émission live, sans rien écrire. La date est
 * contrôlée sans verrou (lecture seule, `max(date_emission)`), la facture reçoit un numéro d'essai,
 * est validée, et son PDF « SPÉCIMEN » rendu puis rendu en base64 : ni facture, ni client, ni
 * paiement, ni PDF stocké, ni numéro consommé, ni quota du mois. `Idempotency-Key` est facultative
 * et sans effet.
 */
async function emettreEnTest(
  deps: Dependances,
  appelant: Appelant,
  valeur: unknown,
  jour: string,
  cle: string | undefined,
): Promise<Response> {
  const e = appelant.entrepriseId;
  if (cle !== undefined && (cle.length < 1 || cle.length > 255)) {
    return corps('En-tête Idempotency-Key de 1 à 255 caractères attendu.', 'Idempotency-Key');
  }
  const { demande, t } = await preparer(deps, e, valeur, jour);
  try {
    controlerPaiement(demande, t.invoice, jour);
    const etat = await systeme(deps.sql, async (q) => {
      await daterLesFacturesCitees(q, e, t);
      await controlerDeviseDeLAvoir(q, e, t.invoice);
      const [ligne] = await q<{ derniere: string | null; annuelle: boolean; annee: number }[]>`
        select (select max(date_emission)::text from public.factures where entreprise_id = ${e})
                 as derniere, n.annuelle, n.annee
          from public.numerotation n where n.entreprise_id = ${e}`;
      if (!ligne) throw new Error('numérotation absente pour l’entreprise');
      return ligne;
    });
    verifierDate(t.invoice.issueDate, jour, etat.derniere, etat);

    const numero = numeroDeTest(jour);
    const facture = validerFacture(numeroter(t.invoice, numero));

    // Le plafond du jour ne compte que les essais qui vont jusqu'au rendu, le coûteux.
    const attente = await systeme(deps.sql, (q) =>
      compterAppel(q, appelant.cleId, 'test_jour', EMISSIONS_TEST_PAR_JOUR, new Date()),
    );
    if (attente !== undefined) {
      return erreurApi(
        429,
        'LIMITE',
        `Plus de ${EMISSIONS_TEST_PAR_JOUR} émissions test aujourd’hui avec cette clé : réessayez demain.`,
        { details: { retry_apres: attente } },
      );
    }

    const pdf = await produirePdf(facture, t.appearance, e, deps.stockage, { specimen: true });
    const ligne: LigneFacture = {
      id: crypto.randomUUID(),
      numero,
      type_code: facture.typeCode,
      date_emission: facture.issueDate,
      date_echeance: facture.paymentTerms?.dueDate ?? null,
      devise: facture.currency,
      ht: facture.totals.taxExclusiveAmount as number,
      ttc: facture.totals.taxInclusiveAmount as number,
      net_a_payer: facture.totals.amountDueForPayment as number,
      pdf_chemin: '',
    };
    return new Response(
      JSON.stringify(
        presenterFacture(ligne, 'test', { base64: Buffer.from(pdf).toString('base64') }),
      ),
      { status: 201, headers: { 'content-type': 'application/json; charset=utf-8' } },
    );
  } catch (echec) {
    if (echec instanceof MoneyError) return corps('Montant trop grand.', 'lignes');
    throw echec;
  }
}

/** Factures par page de `GET /v1/factures`. */
const PAR_PAGE = 100;

/** Une date `AAAA-MM-JJ` qui existe au calendrier. */
function dateValide(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Le curseur de `?curseur` : `[date, numero]` de la dernière facture rendue (même codage que les
 * routes du Studio : JSON puis base64url). Illisible : 400 `CORPS`, `champ: 'curseur'`.
 */
function lireCurseurListe(brut: string | undefined): [string, string] | undefined {
  if (brut === undefined || brut === '') return undefined;
  try {
    const v: unknown = JSON.parse(Buffer.from(brut, 'base64url').toString('utf8'));
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === 'string' &&
      typeof v[1] === 'string' &&
      dateValide(v[0]) &&
      v[1].isWellFormed() &&
      !v[1].includes('\0')
    ) {
      return [v[0], v[1]];
    }
  } catch {
    // Rien : refusé plus bas.
  }
  throw corps('Curseur illisible.', 'curseur');
}

/** Une date de filtre : absente, ou `AAAA-MM-JJ` valide ; sinon 400 `CORPS`. */
function dateDeFiltre(valeur: string | undefined, champ: string): string | undefined {
  if (valeur === undefined || valeur === '') return undefined;
  if (!dateValide(valeur)) throw corps('Date attendue au format AAAA-MM-JJ.', champ);
  return valeur;
}

type LigneLue = Omit<LigneFacture, 'ht' | 'ttc' | 'net_a_payer'> & {
  ht: string;
  ttc: string;
  net_a_payer: string;
  statut: string | null;
  reste_du: string | null;
};

/** La ligne lue (les `bigint` arrivent en texte : des centimes, entiers sûrs) et son statut de paiement. */
function versLigne(l: LigneLue): { ligne: LigneFacture; statut?: StatutPaiement } {
  const { statut, reste_du, ...brut } = l;
  const ligne: LigneFacture = {
    ...brut,
    ht: Number(l.ht),
    ttc: Number(l.ttc),
    net_a_payer: Number(l.net_a_payer),
  };
  // Un avoir n'a pas de ligne dans `suivi_factures` : pas de bloc `paiement`.
  return statut === null || reste_du === null
    ? { ligne }
    : { ligne, statut: { statut, reste_du: Number(reste_du) } };
}

export function factures(deps: Dependances): Hono<EnvApi> {
  const app = new Hono<EnvApi>();

  app.post('/factures', async (c) => {
    const appelant = c.get('appelant');
    const e = appelant.entrepriseId;
    const req = c.req.raw;
    const jour = aujourdhui(req, deps.config);

    let texte: string;
    try {
      texte = await lireTexte(req, PLAFOND_CORPS);
    } catch (refus) {
      if (refus instanceof Response && refus.status === 413) {
        return erreurApi(413, 'TAILLE', 'Le corps de la requête dépasse 10 Mo.');
      }
      throw refus;
    }
    const valeur = lireJson(texte);
    const cle = c.req.header('idempotency-key');
    if (appelant.mode === 'test') return emettreEnTest(deps, appelant, valeur, jour, cle);

    if (cle === undefined || cle.length < 1 || cle.length > 255) {
      return corps('En-tête Idempotency-Key attendu, de 1 à 255 caractères.', 'Idempotency-Key');
    }
    const empreinte = createHash('sha256').update(texte).digest();
    const { demande, t } = await preparer(deps, e, valeur, jour);

    try {
      // Le rejeu, d'abord hors transaction : un appel répété n'attend pas le verrou.
      const deja = await systeme(deps.sql, (q) => factureDeLaCle(q, e, cle));
      if (deja) return await repondre(deps, rejouer(deja, empreinte), 200);

      const paiement = controlerPaiement(demande, t.invoice, jour);
      await systeme(deps.sql, async (q) => {
        await daterLesFacturesCitees(q, e, t);
        await controlerDeviseDeLAvoir(q, e, t.invoice);
      });

      let resultat: { ligne: LigneFacture; rejeu: boolean };
      try {
        resultat = await systeme(deps.sql, async (tx) => {
          const etat = await verrouillerNumerotation(tx, e);

          // Le rejeu, de nouveau : un appel simultané de la même clé a pu émettre pendant l'attente.
          const rejeu = await factureDeLaCle(tx, e, cle);
          if (rejeu) return { ligne: rejouer(rejeu, empreinte), rejeu: true };

          // Le quota du mois, exact sous le verrou : les émissions de l'entreprise se suivent.
          const active = await offreActive(tx, e, jour);
          const quota = OFFRES[active.offre].factures;
          const consommees = await facturesConsommees(tx, e, active);
          if (consommees >= quota) {
            throw erreurApi(
              402,
              'QUOTA',
              `Quota du mois atteint : ${quota} factures émises par l’API ; ${SANS_NUMERO}.`,
              { details: { quota, consommees } },
            );
          }

          const clientId = await rapprocherClient(tx, e, t.acheteur);
          const emise = await emettreSousVerrou(tx, deps.stockage, etat, {
            factureId: crypto.randomUUID(),
            entrepriseId: e,
            emisePar: appelant.creePar,
            origine: 'api',
            invoice: t.invoice,
            form: t.form,
            appearance: t.appearance,
            clientId,
            brouillonId: null,
            aujourdhui: jour,
            cleApiId: appelant.cleId,
            cleIdempotence: cle,
            empreinteRequete: empreinte,
          });
          if (paiement) {
            await tx`
              insert into public.paiements (entreprise_id, facture_id, date, montant, moyen, cree_par)
              values (${e}, ${emise.id}, ${paiement.date}, ${paiement.montant}, ${paiement.moyen},
                      ${appelant.creePar})`;
          }
          const ligne = await factureDeLaCle(tx, e, cle);
          if (!ligne) throw new Error('facture émise introuvable');
          const { empreinte_requete: _, ...facture } = ligne;
          return { ligne: facture, rejeu: false };
        });
      } catch (echec) {
        if (echec instanceof postgres.PostgresError) {
          // Un paiement que le déclencheur refuse (à l'horloge de la base) : rien n'est émis.
          if (echec.code === 'P0001' && echec.message.startsWith('PAIEMENT_')) {
            return corps('Le paiement est refusé : aucune facture n’a été émise.', 'paiement');
          }
          // Une course perdue malgré le verrou : la facture de l'autre appel est le rejeu.
          if (echec.code === '23505' && echec.constraint_name === CONTRAINTE_IDEMPOTENCE) {
            const gagnante = await systeme(deps.sql, (q) => factureDeLaCle(q, e, cle));
            if (gagnante) return await repondre(deps, rejouer(gagnante, empreinte), 200);
          }
        }
        throw echec;
      }
      return await repondre(deps, resultat.ligne, resultat.rejeu ? 200 : 201);
    } catch (echec) {
      // Des montants admis un à un dont une somme dépasse l'entier sûr du SDK.
      if (echec instanceof MoneyError) return corps('Montant trop grand.', 'lignes');
      throw echec;
    }
  });

  /** Une facture de l'entreprise de la clé live ; rien pour un autre `id`, un non-UUID ou une clé test. */
  async function trouver(appelant: Appelant, id: string) {
    if (appelant.mode === 'test' || !UUID.test(id)) return undefined;
    const [l] = await systeme(
      deps.sql,
      (q) => q<LigneLue[]>`
        select f.id, f.numero, f.type_code, f.date_emission::text, f.date_echeance::text, f.devise,
               f.ht, f.ttc, f.net_a_payer, f.pdf_chemin, s.statut, s.reste_du
          from public.factures f
          left join public.suivi_factures s on s.facture_id = f.id
         where f.entreprise_id = ${appelant.entrepriseId} and f.id = ${id}`,
    );
    return l && versLigne(l);
  }

  const introuvable = () => erreurApi(404, 'INTROUVABLE', 'Facture introuvable.');

  // Les routes à segment fixe (`/pdf`) n'entrent pas en conflit avec `/:id` : Hono les distingue.
  app.get('/factures/:id/pdf', async (c) => {
    const trouvee = await trouver(c.get('appelant'), c.req.param('id'));
    if (!trouvee) return introuvable();
    const octets = await deps.stockage.lire('factures', trouvee.ligne.pdf_chemin);
    if (!octets) throw new Error('PDF d’une facture émise absent du stockage');
    return new Response(Buffer.from(octets), {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': dispositionPdf(trouvee.ligne.numero),
      },
    });
  });

  app.get('/factures/:id', async (c) => {
    const trouvee = await trouver(c.get('appelant'), c.req.param('id'));
    if (!trouvee) return introuvable();
    return c.json(
      presenterFacture(trouvee.ligne, 'live', await lienPdf(deps, trouvee.ligne), trouvee.statut),
    );
  });

  app.get('/factures', async (c) => {
    const appelant = c.get('appelant');
    const depuis = dateDeFiltre(c.req.query('depuis'), 'depuis');
    const jusqua = dateDeFiltre(c.req.query('jusqu_a'), 'jusqu_a');
    const curseur = lireCurseurListe(c.req.query('curseur'));
    // Une clé test ne lit rien de live (décision 8).
    if (appelant.mode === 'test') return c.json({ factures: [], suivant: null });

    const e = appelant.entrepriseId;
    const lues = await systeme(
      deps.sql,
      (q) => q<LigneLue[]>`
        select f.id, f.numero, f.type_code, f.date_emission::text, f.date_echeance::text, f.devise,
               f.ht, f.ttc, f.net_a_payer, f.pdf_chemin, s.statut, s.reste_du
          from public.factures f
          left join public.suivi_factures s on s.facture_id = f.id
         where f.entreprise_id = ${e}
           ${depuis ? q`and f.date_emission >= ${depuis}::date` : q``}
           ${jusqua ? q`and f.date_emission <= ${jusqua}::date` : q``}
           ${curseur ? q`and (f.date_emission, f.numero) < (${curseur[0]}::date, ${curseur[1]}::text)` : q``}
         order by f.date_emission desc, f.numero desc
         limit ${PAR_PAGE + 1}`,
    );
    const page = lues.slice(0, PAR_PAGE);
    const derniere = page.at(-1);
    const suivant =
      lues.length > PAR_PAGE && derniere
        ? coderCurseur([derniere.date_emission, derniere.numero])
        : null;
    return c.json({
      factures: page.map((l) => {
        const { ligne, statut } = versLigne(l);
        return presenterFacture(ligne, 'live', undefined, statut);
      }),
      suivant,
    });
  });

  return app;
}
