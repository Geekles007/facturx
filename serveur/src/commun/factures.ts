/**
 * Ce que l'émission (`emission.ts`, pour `emettre` et l'API) et `importer`, les seules à écrire dans
 * `factures`, font de cette table de la même façon : y enregistrer une ligne, et savoir si la fenêtre
 * d'une heure de leur limite de débit est pleine. La liste des colonnes et la conversion des JSON en
 * `jsonb` ne s'écrivent qu'ici.
 *
 * `q` est la transaction que l'appelant a ouverte par `systeme()` : aucune requête ne passe par la RLS,
 * chaque appelant filtre par l'entreprise du contexte (spec § 11).
 */
import type { Invoice } from 'facturx-sdk';
import type { Sql } from 'postgres';
import { SDK_VERSION } from './sdk-version.js';

export interface FactureAEnregistrer {
  /** L'identifiant de la facture : il nomme son PDF, déposé avant la ligne qui le désigne. */
  id: string;
  entrepriseId: string;
  /** La facture, numéro compris (`facture.id`) ; ses montants et ses dates sont ceux des colonnes. */
  facture: Invoice;
  /** Le client de la bibliothèque, s'il est de l'entreprise. */
  clientId: string | null;
  /**
   * La facture, le formulaire et l'apparence en texte JSON portable (le texte de la base pour le
   * formulaire d'un brouillon, sinon `serialiser`) : sérialisés une fois par l'appelant, avant son dépôt.
   */
  invoice: string;
  form: string;
  appearance: string;
  pdfChemin: string;
  /** La facture qu'un avoir corrige (`facture_origine_id`). */
  factureOrigineId: string | null;
  brouillonId: string | null;
  origine: 'emise' | 'importee' | 'api';
  emisePar: string;
  /** Pour une facture de l'API : la clé qui l'a émise, son `Idempotency-Key`, l'empreinte du corps. */
  cleApiId?: string;
  cleIdempotence?: string;
  empreinteRequete?: Uint8Array;
}

/**
 * Enregistre la facture (la version du SDK est celle des fonctions, `emise_le` l'heure de la base). Les
 * JSON passent en `text` avant `jsonb` : un paramètre que Postgres annonce en `jsonb`, postgres.js le
 * sérialise encore, et la colonne recevrait une chaîne au lieu d'un objet. Ni les textes, ni les dates,
 * ni la sérialisation ne sont contrôlés ici : l'appelant l'a fait avant son dépôt de fichier
 * (`exigerAdmissible`, `dateAdmise`, `serialiser`).
 */
export async function enregistrerFacture(q: Sql, f: FactureAEnregistrer): Promise<void> {
  const { facture } = f;
  await q`
    insert into public.factures (
      id, entreprise_id, numero, type_code, date_emission, date_echeance, client_id, client_nom,
      client_email, devise, ht, ttc, net_a_payer, invoice, form, appearance, pdf_chemin,
      sdk_version, facture_origine_id, brouillon_id, origine, emise_par, cle_api_id,
      cle_idempotence, empreinte_requete
    ) values (
      ${f.id}, ${f.entrepriseId}, ${facture.id}, ${facture.typeCode}, ${facture.issueDate},
      ${facture.paymentTerms?.dueDate ?? null}, ${f.clientId}, ${facture.buyer.name},
      ${facture.buyer.contact?.email || null}, ${facture.currency},
      ${facture.totals.taxExclusiveAmount}, ${facture.totals.taxInclusiveAmount},
      ${facture.totals.amountDueForPayment}, ${f.invoice}::text::jsonb,
      ${f.form}::text::jsonb, ${f.appearance}::text::jsonb, ${f.pdfChemin},
      ${SDK_VERSION}, ${f.factureOrigineId}, ${f.brouillonId}, ${f.origine}, ${f.emisePar},
      ${f.cleApiId ?? null}, ${f.cleIdempotence ?? null}, ${f.empreinteRequete ?? null}
    )`;
}

/**
 * Quand la fenêtre d'une heure se libère, si l'entreprise a déjà `limite` factures de cette `origine`
 * dans la dernière heure (`emise_le`) ; `undefined` s'il en reste de la place. À appeler sous le verrou
 * de la numérotation : le compte n'est exact que si les écritures se suivent.
 */
export async function reessayerApres(
  q: Sql,
  entrepriseId: string,
  origine: 'emise' | 'importee' | 'api',
  limite: number,
): Promise<Date | undefined> {
  const [pleine] = await q<{ reessayer_apres: Date }[]>`
    select emise_le + interval '1 hour' as reessayer_apres from public.factures
     where entreprise_id = ${entrepriseId} and origine = ${origine}
       and emise_le > now() - interval '1 hour'
     order by emise_le desc
    offset ${limite - 1} limit 1`;
  return pleine?.reessayer_apres;
}
