/**
 * Une facture telle que l'API la rend (spec API § 6) : montants en chaînes décimales, type et dates du
 * contrat, PDF par URL signée (live) ou en base64 (mode test). `POST /v1/factures` et les lectures
 * (`GET /v1/factures…`) la présentent de la même façon.
 */
import { type Cents, centsToString } from 'facturx-sdk';
import type { ModeCle } from './cles.js';

/** Les colonnes de `factures` que l'API présente ; montants en centimes, la TVA est `ttc - ht`. */
export interface LigneFacture {
  id: string;
  numero: string;
  type_code: string;
  date_emission: string;
  date_echeance: string | null;
  devise: string;
  ht: number;
  ttc: number;
  net_a_payer: number;
  pdf_chemin: string;
}

/** Le statut de paiement d'une facture (`suivi_factures`), reste dû en centimes. */
export type StatutPaiement = { statut: string; reste_du: number };

export type PdfApi = { url: string; expire_le: string } | { base64: string };

export interface FactureApi {
  id: string;
  numero: string;
  type: string;
  date: string;
  echeance: string | null;
  devise: string;
  total_ht: string;
  total_tva: string;
  total_ttc: string;
  net_a_payer: string;
  mode: ModeCle;
  /** Absent d'une liste : l'URL signée se demande facture par facture. */
  pdf?: PdfApi;
  paiement?: { statut: string; reste_du: string };
}

/** Les types du contrat ; un autre code (facture importée) est rendu tel quel. */
const TYPES: Record<string, string> = { '380': 'facture', '386': 'acompte', '381': 'avoir' };

const montant = (centimes: number): string => centsToString(centimes as Cents);

export function presenterFacture(
  ligne: LigneFacture,
  mode: ModeCle,
  pdf: PdfApi | undefined,
  statut?: StatutPaiement,
): FactureApi {
  return {
    id: ligne.id,
    numero: ligne.numero,
    type: TYPES[ligne.type_code] ?? ligne.type_code,
    date: ligne.date_emission,
    echeance: ligne.date_echeance,
    devise: ligne.devise,
    total_ht: montant(ligne.ht),
    total_tva: montant(ligne.ttc - ligne.ht),
    total_ttc: montant(ligne.ttc),
    net_a_payer: montant(ligne.net_a_payer),
    mode,
    ...(pdf && { pdf }),
    ...(statut && {
      paiement: { statut: statut.statut, reste_du: montant(statut.reste_du) },
    }),
  };
}
