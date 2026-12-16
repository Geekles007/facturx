/**
 * Les aides des tests des routes de données : deux comptes (donc deux entreprises) par fichier, des
 * requêtes comme le Studio les fera (cookie de session, JSON), et des factures écrites en base (elles
 * ne s'écrivent que par les chemins système).
 */
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { appelerBrut, base, type Compte, creerCompte, type Reponse } from '../harnais.ts';
import type { CorpsJson } from '../outils.ts';

export type { Compte };

/** Un compte et un second, d'une autre entreprise : chaque test d'isolation croise leurs identifiants. */
export async function deuxComptes(): Promise<[Compte, Compte]> {
  const a = await creerCompte();
  const b = await creerCompte();
  expect(a.entrepriseId).not.toEqual(b.entrepriseId);
  return [a, b];
}

/** Une requête de `compte` sur `chemin` ; le corps, s'il y en a un, est du JSON. */
export function requete(
  compte: Compte | undefined,
  methode: string,
  chemin: string,
  corps?: unknown,
): Promise<Reponse> {
  return appelerBrut(chemin, {
    method: methode,
    headers: {
      ...(compte ? { cookie: compte.cookie } : {}),
      ...(corps === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
  });
}

/** Comme `requete`, avec le texte du corps tel quel. */
export function requeteBrute(
  compte: Compte,
  methode: string,
  chemin: string,
  texte: string,
): Promise<Reponse> {
  return appelerBrut(chemin, {
    method: methode,
    headers: { cookie: compte.cookie, 'content-type': 'application/json' },
    body: texte,
  });
}

export const lire = (compte: Compte | undefined, chemin: string) => requete(compte, 'GET', chemin);

/** Le statut et le corps (JSON) d'une réponse. */
export async function lu(r: Reponse): Promise<{ statut: number; corps: CorpsJson }> {
  const texte = await r.text();
  return { statut: r.status, corps: texte ? JSON.parse(texte) : {} };
}

/** Le statut et le texte brut d'une réponse, pour comparer deux corps octet pour octet. */
export async function brut(r: Reponse): Promise<{ statut: number; texte: string }> {
  return { statut: r.status, texte: await r.text() };
}

/** Une facture de l'entreprise de `compte`, écrite en base ; son identifiant. */
export async function ecrireFacture(
  compte: Compte,
  o: {
    id?: string;
    numero?: string;
    typeCode?: string;
    devise?: string;
    ttc?: number;
    net?: number;
    emission?: string;
    echeance?: string | null;
    origine?: string | null;
    brouillon?: string | null;
    /** La colonne `origine` (« emise » par défaut ; « api », « importee »). */
    source?: string;
  } = {},
): Promise<string> {
  const id = o.id ?? randomUUID();
  const ttc = o.ttc ?? 120000;
  await base(
    (sql) => sql`
      insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
                            client_id, client_nom, client_email, devise, ht, ttc, net_a_payer, invoice,
                            form, appearance, pdf_chemin, sdk_version, facture_origine_id,
                            brouillon_id, origine, emise_par)
      values (${id}, ${compte.entrepriseId}, ${o.numero ?? `F-${id.slice(0, 8)}`},
              ${o.typeCode ?? '380'}, ${o.emission ?? '2026-01-15'}::date,
              ${o.echeance === undefined ? '2026-02-15' : o.echeance}::date,
              'c1', 'Client Démo SARL', 'client@exemple.fr', ${o.devise ?? 'EUR'}, ${Math.round(ttc / 1.2)},
              ${ttc}, ${o.net ?? ttc}, '{"x":1}'::jsonb, '{"id":"F"}'::jsonb, '{}'::jsonb,
              ${`${compte.entrepriseId}/${id}.pdf`}, '0', ${o.origine ?? null},
              ${o.brouillon ?? null}, ${o.source ?? 'emise'}, ${compte.userId})`,
  );
  return id;
}

/** Une relance consignée sur une facture. */
export async function ecrireRelance(compte: Compte, factureId: string, niveau = 1): Promise<void> {
  await base(
    (sql) => sql`
      insert into relances (entreprise_id, facture_id, niveau, destinataire, objet, corps, message_id, etat)
      values (${compte.entrepriseId}, ${factureId}, ${niveau}, 'client@exemple.fr', 'Relance', 'Bonjour',
              'm-1', 'envoyee')`,
  );
}
