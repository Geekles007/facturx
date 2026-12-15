/** Les plafonds de débit de l'API : 120 requêtes par minute et par clé, 100 émissions par jour pour une clé test. */
import type { Sql } from 'postgres';

export type Fenetre = 'minute' | 'test_jour';

/**
 * Compte un appel dans la fenêtre de la clé (minute UTC, ou jour de Paris pour `test_jour`) : un
 * `insert … on conflict` atomique, sans lecture préalable. Rend `undefined` tant que le plafond tient,
 * sinon les secondes (au moins 1) avant la fenêtre suivante.
 */
export async function compterAppel(
  q: Sql,
  cleId: string,
  fenetre: Fenetre,
  plafond: number,
  maintenant: Date,
): Promise<number | undefined> {
  let debut: Date;
  let fin: Date;
  if (fenetre === 'minute') {
    debut = new Date(Math.floor(maintenant.getTime() / 60_000) * 60_000);
    fin = new Date(debut.getTime() + 60_000);
  } else {
    // Le jour de Paris (23 ou 25 heures les jours de changement d'heure) : la base le calcule.
    const [jour] = await q<{ debut: Date; fin: Date }[]>`
      select (date_trunc('day', t at time zone 'Europe/Paris') at time zone 'Europe/Paris') as debut,
             ((date_trunc('day', t at time zone 'Europe/Paris') + interval '1 day')
                at time zone 'Europe/Paris') as fin
        from (select ${maintenant}::timestamptz as t) s`;
    if (!jour) throw new Error('fenêtre du jour illisible');
    debut = jour.debut;
    fin = jour.fin;
  }
  const [ligne] = await q<{ nombre: number }[]>`
    insert into public.limites_api (cle_id, fenetre, debut, nombre)
    values (${cleId}, ${fenetre}, ${debut}, 1)
    on conflict (cle_id, fenetre, debut) do update set nombre = public.limites_api.nombre + 1
    returning nombre`;
  if ((ligne?.nombre ?? 0) <= plafond) return undefined;
  return Math.max(1, Math.ceil((fin.getTime() - maintenant.getTime()) / 1000));
}
