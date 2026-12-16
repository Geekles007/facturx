import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enTantQue, systeme } from '../src/db.ts';
import { baseDeTest, creerUtilisateur, detruireBases, poolUnique } from './aide.ts';

let sql: Sql;
let ana: string;
let ben: string;

beforeAll(async () => {
  sql = await baseDeTest();
  ana = await creerUtilisateur(sql, 'ana@exemple.fr');
  ben = await creerUtilisateur(sql, 'ben@exemple.fr');
  await systeme(
    sql,
    (q) => q`insert into public.clients (id, entreprise_id, party, nom)
             select ${'c-' + 'x'}, entreprise_id, '{}'::jsonb, 'Client de ' || email
             from public.membres m join public.utilisateurs u on u.id = m.user_id`,
  );
}, 60_000);

afterAll(detruireBases, 30_000);

describe('rôles', () => {
  it('la connexion seule ne lit rien (noinherit)', async () => {
    await expect(sql`select * from public.clients`).rejects.toMatchObject({ code: '42501' });
  });

  it('enTantQue ne voit que son entreprise', async () => {
    const lignes = await enTantQue(sql, ana, (q) => q`select nom from public.clients`);
    expect(lignes.map((l) => l.nom)).toEqual(['Client de ana@exemple.fr']);
    const autres = await enTantQue(sql, ben, (q) => q`select nom from public.clients`);
    expect(autres.map((l) => l.nom)).toEqual(['Client de ben@exemple.fr']);
  });

  it('enTantQue ne peut pas écrire factures', async () => {
    await expect(
      enTantQue(sql, ana, (q) => q`insert into public.factures default values`),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('systeme lit tout', async () => {
    const lignes = await systeme(sql, (q) => q`select nom from public.clients order by nom`);
    expect(lignes.map((l) => l.nom)).toEqual([
      'Client de ana@exemple.fr',
      'Client de ben@exemple.fr',
    ]);
  });

  it('le rôle et le réglage ne survivent pas à la transaction', async () => {
    // Un pool d'une seule connexion : la requête suivante passe forcément par la même.
    const seul = poolUnique(sql);
    const etat = async () => {
      const [r] =
        await seul`select current_user as role, current_setting('facturx.utilisateur', true) as u`;
      return { role: r?.role, u: r?.u ?? '' };
    };
    try {
      await enTantQue(seul, ana, (q) => q`select 1`);
      expect(await etat()).toEqual({ role: 'facturx_serveur', u: '' });
      await systeme(seul, (q) => q`select 1`);
      expect(await etat()).toEqual({ role: 'facturx_serveur', u: '' });
    } finally {
      await seul.end({ timeout: 5 });
    }
  });
});
