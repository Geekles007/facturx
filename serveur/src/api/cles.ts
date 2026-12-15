/**
 * Les clés d'API : `fx_live_` ou `fx_test_` suivi de 32 octets aléatoires en base62. Seule l'empreinte
 * SHA-256 est rangée ; la clé complète n'est rendue qu'une fois, à la création. Le préfixe (les 12
 * premiers caractères) identifie la clé dans le Studio et dans les journaux.
 */
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { systeme } from '../db.js';
import { Refus } from '../routes/donnees/commun.js';
import { CLES_ACTIVES_MAX, OFFRES, offreActive } from './offres.js';

export type ModeCle = 'live' | 'test';

export interface CleApi {
  id: string;
  nom: string;
  mode: ModeCle;
  prefixe: string;
  cree_le: string;
  derniere_utilisation_le: string | null;
  revoquee_le: string | null;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 62^43 > 2^256 : 43 caractères tiennent 32 octets. */
const LONGUEUR = 43;

/** Une clé neuve : le texte à montrer, son préfixe et l'empreinte à ranger. */
export function genererCle(mode: ModeCle): {
  cle: string;
  prefixe: string;
  empreinte: Uint8Array;
} {
  const octets = crypto.getRandomValues(new Uint8Array(32));
  let n = 0n;
  for (const o of octets) n = (n << 8n) | BigInt(o);
  let corps = '';
  while (n > 0n) {
    corps = BASE62[Number(n % 62n)] + corps;
    n /= 62n;
  }
  const cle = `fx_${mode}_${corps.padStart(LONGUEUR, '0')}`;
  return { cle, prefixe: cle.slice(0, 12), empreinte: empreinteDe(cle) };
}

/** L'empreinte SHA-256 d'une clé. */
export function empreinteDe(cle: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(cle, 'utf8').digest());
}

interface LigneCle {
  id: string;
  nom: string;
  mode: ModeCle;
  prefixe: string;
  cree_le: Date;
  derniere_utilisation_le: Date | null;
  revoquee_le: Date | null;
}

/** La ligne de la base au format rendu : les horodatages en ISO 8601. */
export function versCle(l: LigneCle): CleApi {
  return {
    id: l.id,
    nom: l.nom,
    mode: l.mode,
    prefixe: l.prefixe,
    cree_le: l.cree_le.toISOString(),
    derniere_utilisation_le: l.derniere_utilisation_le?.toISOString() ?? null,
    revoquee_le: l.revoquee_le?.toISOString() ?? null,
  };
}

/**
 * Crée une clé pour l'entreprise, en `systeme` et sous un verrou par entreprise (deux créations
 * simultanées ne dépassent pas les plafonds). Refuse au-delà de 10 clés actives (409 `REGLE`,
 * `CLES_MAX`) ou des clés live de l'offre (402 `ABONNEMENT`).
 */
export function creerCle(
  q: Sql,
  entrepriseId: string,
  userId: string,
  nom: string,
  mode: ModeCle,
  aujourdhui: string,
): Promise<{ cle: string; ligne: CleApi }> {
  return systeme(q, async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended('cles_api:' || ${entrepriseId}::text, 0))`;
    const [n] = await tx<{ actives: number; live: number }[]>`
      select count(*)::int as actives, (count(*) filter (where mode = 'live'))::int as live
        from public.cles_api
       where entreprise_id = ${entrepriseId} and revoquee_le is null`;
    if ((n?.actives ?? 0) >= CLES_ACTIVES_MAX) {
      throw new Refus(409, 'REGLE', 'Le nombre maximal de clés actives est atteint.', {
        regle: 'CLES_MAX',
      });
    }
    if (mode === 'live') {
      const { offre } = await offreActive(tx, entrepriseId, aujourdhui);
      if ((n?.live ?? 0) >= OFFRES[offre].clesLive) {
        throw new Refus(402, 'ABONNEMENT', 'Votre offre ne permet pas de clé live de plus.', {
          offre,
          cles_live: OFFRES[offre].clesLive,
        });
      }
    }
    const { cle, prefixe, empreinte } = genererCle(mode);
    const [ligne] = await tx<LigneCle[]>`
      insert into public.cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
      values (${entrepriseId}, ${nom}, ${mode}, ${prefixe}, ${Buffer.from(empreinte)}, ${userId})
      returning id, nom, mode, prefixe, cree_le, derniere_utilisation_le, revoquee_le`;
    if (!ligne) throw new Error('clé non créée');
    return { cle, ligne: versCle(ligne) };
  });
}
