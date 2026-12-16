/** Les clés d'API du Studio : création, liste, révocation, usage de l'offre, export. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arreter, base, demarrer } from '../harnais.ts';
import { deuxComptes, lire, lu, requete } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

const CLES = '/serveur/donnees/cles-api';

describe('clés d’API', () => {
  it('création : la clé n’est rendue qu’une fois', async () => {
    const [a] = await deuxComptes();
    const cree = await lu(await requete(a, 'POST', CLES, { nom: ' Compta ', mode: 'live' }));
    expect(cree.statut).toEqual(201);
    expect(cree.corps.cle).toMatch(/^fx_live_[0-9A-Za-z]{43}$/);
    expect(cree.corps).toMatchObject({ nom: 'Compta', mode: 'live', revoquee_le: null });
    expect(cree.corps.prefixe).toEqual(cree.corps.cle.slice(0, 12));

    const liste = await lu(await lire(a, CLES));
    expect(liste.statut).toEqual(200);
    expect(liste.corps).toHaveLength(1);
    const texte = JSON.stringify(liste.corps);
    expect(texte).not.toContain(cree.corps.cle);
    expect(texte).not.toContain('empreinte');
    expect(liste.corps[0].id).toEqual(cree.corps.id);

    // Seule l'empreinte est rangée, et c'est celle de la clé.
    const [ligne] = await base(
      (q) =>
        q`select encode(empreinte, 'hex') as h, cree_par from cles_api where id = ${cree.corps.id}`,
    );
    const { createHash } = await import('node:crypto');
    expect(ligne?.h).toEqual(createHash('sha256').update(cree.corps.cle).digest('hex'));
    expect(ligne?.cree_par).toEqual(a.userId);
  });

  it('un corps mal formé : 400 CORPS avec le champ', async () => {
    const [a] = await deuxComptes();
    for (const [corps, champ] of [
      [{ nom: '', mode: 'test' }, 'nom'],
      [{ nom: '   ', mode: 'test' }, 'nom'],
      [{ nom: 'x'.repeat(81), mode: 'test' }, 'nom'],
      [{ nom: 3, mode: 'test' }, 'nom'],
      [{ nom: 'x', mode: 'prod' }, 'mode'],
      [{ nom: 'x' }, 'mode'],
      [{ nom: 'x', mode: 'test', autre: 1 }, 'autre'],
    ] as const) {
      const { statut, corps: r } = await lu(await requete(a, 'POST', CLES, corps));
      expect([statut, r.code, r.details?.champ], JSON.stringify(corps)).toEqual([
        400,
        'CORPS',
        champ,
      ]);
    }
  });

  it('une seule clé live en Découverte', async () => {
    const [a] = await deuxComptes();
    expect((await requete(a, 'POST', CLES, { nom: 'L1', mode: 'live' })).status).toEqual(201);
    const seconde = await lu(await requete(a, 'POST', CLES, { nom: 'L2', mode: 'live' }));
    expect([seconde.statut, seconde.corps.code]).toEqual([402, 'ABONNEMENT']);
    expect((await requete(a, 'POST', CLES, { nom: 'T1', mode: 'test' })).status).toEqual(201);
  });

  it('dix clés actives au plus', async () => {
    const [a] = await deuxComptes();
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await lu(await requete(a, 'POST', CLES, { nom: `T${i}`, mode: 'test' }));
      expect(r.statut).toEqual(201);
      ids.push(r.corps.id);
    }
    const onzieme = await lu(await requete(a, 'POST', CLES, { nom: 'T10', mode: 'test' }));
    expect([onzieme.statut, onzieme.corps.code, onzieme.corps.details]).toEqual([
      409,
      'REGLE',
      { regle: 'CLES_MAX' },
    ]);
    await requete(a, 'POST', `${CLES}/${ids[0]}/revocation`);
    expect((await requete(a, 'POST', CLES, { nom: 'T10', mode: 'test' })).status).toEqual(201);
  });

  it('création simultanée : jamais plus d’une clé live', async () => {
    const [a] = await deuxComptes();
    const rs = await Promise.all(
      [1, 2, 3].map((i) => requete(a, 'POST', CLES, { nom: `L${i}`, mode: 'live' })),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([201, 402, 402]);
  });

  it('révocation idempotente, et une révoquée libère la clé live', async () => {
    const [a] = await deuxComptes();
    const { corps: cree } = await lu(await requete(a, 'POST', CLES, { nom: 'L', mode: 'live' }));
    const premiere = await lu(await requete(a, 'POST', `${CLES}/${cree.id}/revocation`));
    expect(premiere.statut).toEqual(200);
    expect(premiere.corps.revoquee_le).toEqual(expect.any(String));
    const seconde = await lu(await requete(a, 'POST', `${CLES}/${cree.id}/revocation`));
    expect(seconde.statut).toEqual(200);
    expect(seconde.corps.revoquee_le).toEqual(premiere.corps.revoquee_le);
    expect(JSON.stringify(seconde.corps)).not.toContain('empreinte');
    // Révoquées comprises, les plus récentes d'abord.
    expect((await requete(a, 'POST', CLES, { nom: 'L bis', mode: 'live' })).status).toEqual(201);
    const liste = (await lu(await lire(a, CLES))).corps;
    expect(liste.map((l: { nom: string }) => l.nom)).toEqual(['L bis', 'L']);
  });

  it('clé d’une autre entreprise, ou inconnue : 404', async () => {
    const [a, b] = await deuxComptes();
    const { corps: cleB } = await lu(await requete(b, 'POST', CLES, { nom: 'B', mode: 'test' }));
    const autre = await lu(await requete(a, 'POST', `${CLES}/${cleB.id}/revocation`));
    expect([autre.statut, autre.corps.code]).toEqual([404, 'INTROUVABLE']);
    const inconnue = await lu(
      await requete(a, 'POST', `${CLES}/00000000-0000-4000-8000-000000000000/revocation`),
    );
    expect(inconnue).toEqual(autre);
    // La clé de B est intacte, et A ne la voit pas.
    expect((await lu(await lire(b, CLES))).corps[0].revoquee_le).toBeNull();
    expect((await lu(await lire(a, CLES))).corps).toEqual([]);
    expect((await requete(a, 'POST', `${CLES}/pas-un-uuid/revocation`)).status).toEqual(400);
  });

  it('sans session : 401 ; sans Origin : 403 ORIGINE', async () => {
    const [a] = await deuxComptes();
    expect((await requete(undefined, 'GET', CLES)).status).toEqual(401);
    const { appelerBrut } = await import('../harnais.ts');
    const { config } = await import('../harnais.ts');
    const r = await appelerBrut(CLES, {
      method: 'POST',
      headers: {
        cookie: a.cookie,
        'content-type': 'application/json',
        origin: 'https://autre.exemple',
      },
      body: JSON.stringify({ nom: 'x', mode: 'test' }),
    });
    expect(config().facturxOrigine).not.toEqual('https://autre.exemple');
    expect([r.status, (await lu(r)).corps.code]).toEqual([403, 'ORIGINE']);
  });
});

describe('usage de l’offre', () => {
  it('quota du mois', async () => {
    const [a] = await deuxComptes();
    await requete(a, 'POST', CLES, { nom: 'L', mode: 'live' });
    const { statut, corps } = await lu(await requete(a, 'GET', '/serveur/donnees/api'));
    expect(statut).toEqual(200);
    expect(corps).toMatchObject({
      offre: 'decouverte',
      factures: { quota: 1000, consommees: 0 },
      validations: { quota: null, consommees: 0 },
      cles_live: { quota: 1, actives: 1 },
    });
    expect(corps.periode_debut).toMatch(/^\d{4}-\d{2}-01$/);
    expect(corps.periode_fin > corps.periode_debut).toBe(true);
  });

  it('compte les factures de l’API et les validations du mois', async () => {
    const [a, b] = await deuxComptes();
    await base(async (q) => {
      for (const e of [a, b]) {
        await q`insert into compteurs_validations (entreprise_id, periode_debut, nombre)
                values (${e.entrepriseId}, date_trunc('month', now() at time zone 'Europe/Paris')::date,
                        ${e === a ? 7 : 50})`;
      }
    });
    const { ecrireFacture } = await import('./aide.ts');
    await ecrireFacture(a, { source: 'api' });
    await ecrireFacture(a, { source: 'api' });
    await ecrireFacture(a);
    await ecrireFacture(b, { source: 'api' });
    const { corps } = await lu(await requete(a, 'GET', '/serveur/donnees/api'));
    expect(corps.factures.consommees).toEqual(2);
    expect(corps.validations.consommees).toEqual(7);
  });
});

describe('export', () => {
  it('cles_api figure dans l’export, sans empreinte', async () => {
    const [a, b] = await deuxComptes();
    const { corps: cree } = await lu(await requete(a, 'POST', CLES, { nom: 'A', mode: 'test' }));
    await requete(b, 'POST', CLES, { nom: 'B', mode: 'test' });
    const { statut, corps } = await lu(await lire(a, '/serveur/donnees/export/cles_api'));
    expect(statut).toEqual(200);
    expect(corps.lignes).toHaveLength(1);
    expect(corps.lignes[0]).toMatchObject({ id: cree.id, entreprise_id: a.entrepriseId });
    expect(JSON.stringify(corps)).not.toContain('empreinte');
    expect(Object.keys(corps.lignes[0])).not.toContain('empreinte');
  });

  it('compteurs_validations figure dans l’export', async () => {
    const [a] = await deuxComptes();
    await base(
      (q) => q`insert into compteurs_validations (entreprise_id, periode_debut, nombre)
               values (${a.entrepriseId}, '2026-11-01', 3)`,
    );
    const { statut, corps } = await lu(
      await lire(a, '/serveur/donnees/export/compteurs_validations'),
    );
    expect(statut).toEqual(200);
    expect(corps.lignes).toEqual([
      { entreprise_id: a.entrepriseId, periode_debut: '2026-11-01', nombre: 3 },
    ]);
  });
});
