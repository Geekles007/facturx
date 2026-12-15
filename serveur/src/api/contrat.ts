/**
 * Le contrat JSON de `POST /v1/factures` (spec § 6) et sa traduction en facture.
 *
 * Le corps est lu par un schéma zod strict, puis traduit en `InvoiceForm` du Studio et en `Invoice`
 * par `buildInvoice` : l'API émet ce que le Studio émettrait pour la même saisie. Le module est pur
 * (ni route ni base) ; la route appelle `lireDemande` puis `traduire`, et le cœur d'émission valide.
 */

import { type Invoice, isValidIsoDate, MoneyError } from 'facturx-sdk';
import { z } from 'zod';
import type { Numbering } from '../../../site-src/shared/numerotation.ts';
import { ADDRESS_SCHEMES, EXEMPT_CATEGORIES } from '../../../site-src/studio/catalog.ts';
import type { CompanyProfile } from '../../../site-src/studio/library.ts';
import { defaultAppearance, newInvoiceForm } from '../../../site-src/studio/library.ts';
import {
  blankLine,
  blankParty,
  buildInvoice,
  type FormParty,
  type InputError,
  type InvoiceForm,
  uid,
} from '../../../site-src/studio/model.ts';
import { dateAdmise } from '../commun/dates.ts';
import type { ApparenceEmise } from '../commun/pdf.ts';

// ---------- le schéma ----------

const texte = (max: number) => z.string().min(1).max(max);

/** Un montant décimal à 2 décimales au plus, en chaîne : jamais un nombre, jamais arrondi. */
const montant = z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/, 'montant décimal en chaîne attendu');
const quantite = z.string().regex(/^\d{1,9}(\.\d{1,4})?$/, 'quantité décimale en chaîne attendue');

/** `AAAA-MM-JJ`, jour réel du calendrier et admis par la base. */
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date AAAA-MM-JJ attendue')
  .refine((v) => isValidIsoDate(v) && dateAdmise(v), 'date inexistante');

const tva = z.union([
  z.enum(['20', '10', '5.5', '2.1', '0']),
  z.object({ categorie: z.enum(EXEMPT_CATEGORIES), motif: texte(500) }).strict(),
]);

const ligne = z
  .object({
    libelle: texte(500),
    quantite,
    unite: z.string().min(1).max(30).default('C62'),
    prix_unitaire_ht: montant,
    tva,
  })
  .strict();

const adresse = z
  .object({
    ligne1: texte(200),
    ligne2: texte(200).optional(),
    code_postal: texte(20),
    ville: texte(100),
    pays: z
      .string()
      .regex(/^[A-Z]{2}$/, 'code pays à deux lettres majuscules attendu')
      .default('FR'),
  })
  .strict();

/** Les schémas d'adresse électronique (EAS) que propose le Studio. */
const SCHEMAS_ADRESSE = ADDRESS_SCHEMES.map((o) => o.value) as [string, ...string[]];

/** L'adresse électronique de l'acheteur (BT-49) : par défaut, son SIREN en `0225`. */
const adresseElectronique = z
  .object({
    valeur: texte(200),
    schema: z.enum(SCHEMAS_ADRESSE, {
      error: `schéma attendu parmi ${SCHEMAS_ADRESSE.join(', ')}`,
    }),
  })
  .strict();

const client = z
  .object({
    nom: texte(200),
    siren: z
      .string()
      .regex(/^\d{9}$/, 'SIREN à 9 chiffres attendu')
      .optional(),
    tva: texte(30).optional(),
    email: z.email().max(254).optional(),
    adresse,
    adresse_electronique: adresseElectronique.optional(),
    /** Un particulier (B2C) : ni SIREN ni adresse électronique ne lui sont demandés. */
    particulier: z.boolean().optional(),
  })
  .strict();

export const MOYENS_PAIEMENT = [
  'virement',
  'cheque',
  'especes',
  'carte',
  'prelevement',
  'autre',
] as const;

const paiement = z
  .object({ date, moyen: z.enum(MOYENS_PAIEMENT), montant: montant.optional() })
  .strict();

export const schemaFacture = z
  .object({
    type: z.enum(['facture', 'acompte', 'avoir']).default('facture'),
    date: date.optional(),
    echeance: date.optional(),
    devise: z
      .string()
      .regex(/^[A-Z]{3}$/, 'code devise à trois lettres majuscules attendu')
      .optional(),
    nature: z.enum(['biens', 'services', 'mixte']).optional(),
    langue: z.enum(['fr', 'en']).optional(),
    client,
    lignes: z.array(ligne).min(1).max(1000),
    reference_commande: texte(200).optional(),
    note: texte(2000).optional(),
    facture_origine: texte(100).optional(),
    paiement: paiement.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.type === 'avoir' && d.facture_origine === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['facture_origine'],
        message: 'facture_origine est requise sur un avoir',
      });
    }
    if (d.type !== 'avoir' && d.facture_origine !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['facture_origine'],
        message: 'facture_origine ne s’emploie que sur un avoir',
      });
    }
  });

export type DemandeFacture = z.infer<typeof schemaFacture>;

/** Lit le corps reçu : la demande typée, ou le premier champ fautif (chemin pointé) et pourquoi. */
export function lireDemande(
  valeur: unknown,
): { ok: true; demande: DemandeFacture } | { ok: false; champ: string; message: string } {
  const r = schemaFacture.safeParse(valeur);
  if (r.success) return { ok: true, demande: r.data };
  const issue = r.error.issues[0];
  const chemin = (issue?.path ?? []).map(String);
  // Un champ inconnu : zod le rend dans `keys`, le chemin étant celui de son parent.
  if (issue?.code === 'unrecognized_keys') chemin.push(String(issue.keys[0]));
  return {
    ok: false,
    champ: chemin.join('.'),
    message: issue?.message ?? 'corps invalide',
  };
}

// ---------- la traduction ----------

export interface Traduction {
  form: InvoiceForm;
  invoice: Invoice;
  appearance: ApparenceEmise;
  acheteur: FormParty;
}

const TYPES = { facture: '380', acompte: '386', avoir: '381' } as const;
const NATURES = { biens: 'goods', services: 'services', mixte: 'mixed' } as const;

/** Les alias d'unité du contrat, vers UN/ECE rec. 20. */
const UNITES: Record<string, string> = {
  unite: 'C62',
  forfait: 'C62',
  heure: 'HUR',
  jour: 'DAY',
  mois: 'MON',
  an: 'ANN',
  kg: 'KGM',
  m: 'MTR',
  m2: 'MTK',
  litre: 'LTR',
};

const unite = (valeur: string): string | undefined =>
  /^[A-Z0-9]{2,3}$/.test(valeur) ? valeur : UNITES[valeur];

/** Le code de TVA du Studio (`S:20`) pour la TVA du contrat. */
const cleTva = (t: DemandeFacture['lignes'][number]['tva']): string =>
  typeof t === 'string' ? (t === '0' ? 'Z:0' : `S:${t}`) : `${t.categorie}:`;

/** Chemin d'une erreur du formulaire (`lines[1].unitPrice`) → chemin du contrat. */
const CHAMPS_LIGNE: Record<string, string> = {
  quantity: 'quantite',
  unitPrice: 'prix_unitaire_ht',
  tax: 'tva',
};

function cheminContrat(chemin: string): string {
  const m = /^lines\[(\d+)\]\.(\w+)/.exec(chemin);
  if (m) return `lignes.${m[1]}.${CHAMPS_LIGNE[m[2] as string] ?? m[2]}`;
  return chemin;
}

const MESSAGES: Record<InputError['kind'], string> = {
  number: 'nombre décimal attendu',
  decimals: 'trop de décimales',
  negative: 'une valeur négative est refusée',
  vat: 'taux de TVA illisible',
  gross: 'prix brut inférieur au prix',
};

/** Une anomalie de traduction, au chemin du contrat ; la route en fait le `champ` de /v1. */
export interface AnomalieCorps {
  code: 'CORPS';
  path: string;
  message: string;
}

const anomalie = (path: string, message: string): AnomalieCorps => ({
  code: 'CORPS',
  path,
  message,
});

/**
 * Traduit la demande en facture : le formulaire du Studio, posé sur le profil de l'entreprise
 * (vendeur, moyens de paiement, conditions), puis `buildInvoice`. Les erreurs de construction
 * deviennent des anomalies au chemin du contrat. La validation EN 16931 reste celle du cœur.
 */
export function traduire(
  d: DemandeFacture,
  profil: CompanyProfile,
  numerotation: Numbering,
  apparence: ApparenceEmise | null,
  aujourdhui: string,
): { ok: true; t: Traduction } | { ok: false; anomalies: AnomalieCorps[] } {
  const refus: AnomalieCorps[] = [];
  const form = newInvoiceForm(profil, numerotation, d.date ?? aujourdhui);

  form.typeCode = TYPES[d.type];
  form.issueDate = d.date ?? aujourdhui;
  if (d.echeance) form.paymentTerms.dueDate = d.echeance;
  if (d.devise) form.currency = d.devise;
  if (d.nature) form.operationCategory = NATURES[d.nature];

  const acheteur = blankParty();
  acheteur.name = d.client.nom;
  if (d.client.siren) acheteur.siren = d.client.siren;
  if (d.client.tva) acheteur.vatId = d.client.tva;
  if (d.client.email) acheteur.contact.email = d.client.email;
  // BT-49 : l'adresse donnée, sinon le SIREN en `0225` ; à défaut, aucune n'est inventée et les
  // règles françaises du SDK (BR-FR-11, BR-FR-12) s'appliquent.
  if (d.client.adresse_electronique) {
    acheteur.electronicAddress = {
      value: d.client.adresse_electronique.valeur,
      scheme: d.client.adresse_electronique.schema,
    };
  } else if (d.client.siren) {
    acheteur.electronicAddress = { value: d.client.siren, scheme: '0225' };
  }
  if (d.client.particulier) acheteur.consumer = true;
  acheteur.address = {
    ...acheteur.address,
    line1: d.client.adresse.ligne1,
    line2: d.client.adresse.ligne2 ?? '',
    postCode: d.client.adresse.code_postal,
    city: d.client.adresse.ville,
    countryCode: d.client.adresse.pays,
  };
  form.buyer = acheteur;
  // BT-34 : l'adresse du profil, sinon le SIREN du vendeur en `0225`, comme pour l'acheteur. Les
  // règles BR-FR officielles (BR-FR-13) l'exigent sur toute facture. Le Studio garde le SIREN tel que
  // saisi (« 732 829 320 ») : l'adresse n'en prend que les chiffres, sans quoi BR-FR-23 la refuse.
  // Celui de l'acheteur n'en a pas besoin : le contrat n'admet que 9 chiffres (`client.siren`).
  const sirenVendeur = form.seller.siren.replace(/\s/g, '');
  if (!form.seller.electronicAddress.value.trim() && sirenVendeur) {
    form.seller.electronicAddress = { value: sirenVendeur, scheme: '0225' };
  }

  const motifs: Record<string, string> = {};
  form.lines = d.lignes.map((l, i) => {
    const code = unite(l.unite);
    if (code === undefined) {
      refus.push(anomalie(`lignes.${i}.unite`, `unité « ${l.unite} » inconnue`));
    }
    if (typeof l.tva === 'object') {
      const deja = motifs[l.tva.categorie];
      if (deja !== undefined && deja !== l.tva.motif) {
        refus.push(
          anomalie(
            `lignes.${i}.tva`,
            `deux motifs différents pour la catégorie ${l.tva.categorie} : un seul par facture`,
          ),
        );
      }
      motifs[l.tva.categorie] = l.tva.motif;
      form.exemptions[l.tva.categorie].reason = l.tva.motif;
    }
    return {
      ...blankLine(cleTva(l.tva)),
      uid: uid(),
      name: l.libelle,
      quantity: l.quantite,
      unitCode: code ?? 'C62',
      unitPrice: l.prix_unitaire_ht,
    };
  });

  if (d.reference_commande) form.references.purchaseOrder = d.reference_commande;
  if (d.note) form.notes = [...form.notes, { uid: uid(), subjectCode: 'AAI', text: d.note }];
  if (d.type === 'avoir' && d.facture_origine) {
    form.references.precedingInvoices = [{ uid: uid(), id: d.facture_origine, issueDate: '' }];
  }
  if (refus.length) return { ok: false, anomalies: refus };

  let construit: ReturnType<typeof buildInvoice>;
  try {
    construit = buildInvoice(form);
  } catch (e) {
    // Des montants permis un à un dont le produit ou la somme dépasse l'entier sûr du SDK.
    if (!(e instanceof MoneyError)) throw e;
    return { ok: false, anomalies: [anomalie('lignes', 'Montant trop grand.')] };
  }
  const { invoice, errors } = construit;
  if (errors.length) {
    return {
      ok: false,
      anomalies: errors.map((e) => anomalie(cheminContrat(e.path), MESSAGES[e.kind])),
    };
  }

  const base = apparence ?? (defaultAppearance() as ApparenceEmise);
  const appearance: ApparenceEmise = {
    ...base,
    language: d.langue ?? apparence?.language ?? 'fr',
  };
  return { ok: true, t: { form, invoice, appearance, acheteur } };
}
