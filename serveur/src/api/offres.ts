/**
 * Les offres de l'API et leurs plafonds. Sans encaissement (le second plan), tout compte est en
 * Découverte : `offreActive` en est le seul point d'entrée, et le plan d'encaissement n'en changera
 * que le corps (la lecture d'`abonnements`), jamais les appelants.
 */
import type { Sql } from 'postgres';

export type Offre = 'decouverte' | 'starter' | 'pro' | 'business';

/**
 * Par mois civil : factures émises par l'API ; et clés live actives. Les validations de fichiers ne
 * sont plafonnées par aucune offre (D82) : seuls le débit de l'API et la file des analyses les
 * bornent.
 */
export const OFFRES: Record<Offre, { factures: number; clesLive: number }> = {
  decouverte: { factures: 1000, clesLive: 1 },
  starter: { factures: 3000, clesLive: 2 },
  pro: { factures: 15000, clesLive: 5 },
  business: { factures: 60000, clesLive: 10 },
};

/** Clés actives (non révoquées, live et test confondues) au plus par entreprise. */
export const CLES_ACTIVES_MAX = 10;

/** L'offre en cours et sa période, en dates ISO ; `periodeFin` est exclue. */
export interface OffreActive {
  offre: Offre;
  periodeDebut: string;
  periodeFin: string;
}

/**
 * L'offre de l'entreprise le jour `aujourdhui` (date de Paris) : Découverte, sur le mois civil en
 * cours. Les paramètres `q` et `entrepriseId` attendent la lecture d'`abonnements`.
 */
export async function offreActive(
  _q: Sql,
  _entrepriseId: string,
  aujourdhui: string,
): Promise<OffreActive> {
  const annee = Number(aujourdhui.slice(0, 4));
  const mois = Number(aujourdhui.slice(5, 7));
  const debut = `${aujourdhui.slice(0, 7)}-01`;
  const fin =
    mois === 12
      ? `${String(annee + 1).padStart(4, '0')}-01-01`
      : `${String(annee).padStart(4, '0')}-${String(mois + 1).padStart(2, '0')}-01`;
  return { offre: 'decouverte', periodeDebut: debut, periodeFin: fin };
}

/**
 * Les factures émises par l'API sur la période. Les bornes sont des dates de Paris : `emise_le` se
 * compare à leur minuit parisien, intervalle ouvert à droite.
 */
export async function facturesConsommees(
  q: Sql,
  entrepriseId: string,
  periode: OffreActive,
): Promise<number> {
  const [ligne] = await q<{ n: number }[]>`
    select count(*)::int as n
      from public.factures
     where entreprise_id = ${entrepriseId}
       and origine = 'api'
       and emise_le >= (${periode.periodeDebut}::date::timestamp at time zone 'Europe/Paris')
       and emise_le < (${periode.periodeFin}::date::timestamp at time zone 'Europe/Paris')`;
  return ligne?.n ?? 0;
}
