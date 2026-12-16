/** Les clients et les produits : aller-retour (upsert, suppression), pagination, isolation. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arreter, base, demarrer } from '../harnais.ts';
import { brut, deuxComptes, lire, lu, requete } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

const party = (name: string) => ({ name, contact: { email: `${name}@exemple.fr` } });

describe('clients', () => {
  it('aller-retour : PUT crée puis remplace, GET liste, DELETE supprime', async () => {
    const [a] = await deuxComptes();
    const cree = await lu(
      await requete(a, 'PUT', '/serveur/donnees/clients/c-1', {
        party: party('Zoé'),
        nom: 'Zoé',
        email: 'zoe@exemple.fr',
        modifie_le: '2026-03-04T09:30:00.000Z',
      }),
    );
    expect(cree.statut).toEqual(200);
    expect(cree.corps).toMatchObject({
      id: 'c-1',
      party: party('Zoé'),
      nom: 'Zoé',
      email: 'zoe@exemple.fr',
    });
    expect(new Date(cree.corps.modifie_le).toISOString()).toEqual('2026-03-04T09:30:00.000Z');

    // Remplacement, sans date : la base pose l'heure ; sans e-mail : null.
    await requete(a, 'PUT', '/serveur/donnees/clients/c-1', {
      party: party('Zoé B'),
      nom: 'Zoé B',
    });
    await requete(a, 'PUT', '/serveur/donnees/clients/a-0', { party: party('Abel'), nom: 'Abel' });
    const liste = await lu(await lire(a, '/serveur/donnees/clients'));
    expect(liste.corps.lignes.map((l: { id: string }) => l.id)).toEqual(['a-0', 'c-1']);
    expect(liste.corps.lignes[1]).toMatchObject({
      party: party('Zoé B'),
      nom: 'Zoé B',
      email: null,
    });
    expect(new Date(liste.corps.lignes[1].modifie_le).getTime()).toBeGreaterThan(
      Date.parse('2026-03-05T00:00:00Z'),
    );

    expect((await requete(a, 'DELETE', '/serveur/donnees/clients/c-1')).status).toEqual(204);
    expect((await requete(a, 'DELETE', '/serveur/donnees/clients/c-1')).status).toEqual(404);
    expect((await lu(await lire(a, '/serveur/donnees/clients'))).corps.lignes).toHaveLength(1);
  });

  it('un corps mal formé : 400 CORPS', async () => {
    const [a] = await deuxComptes();
    for (const corps of [
      { nom: 'x' },
      { party: 'x', nom: 'x' },
      { party: party('x') },
      { party: party('x'), nom: 'x', email: 3 },
      { party: party('x'), nom: 'x', entreprise_id: a.entrepriseId },
    ]) {
      const { statut, corps: reponse } = await lu(
        await requete(a, 'PUT', '/serveur/donnees/clients/c-9', corps),
      );
      expect([statut, reponse.code], JSON.stringify(corps)).toEqual([400, 'CORPS']);
    }
    expect(
      (
        await requete(a, 'PUT', `/serveur/donnees/clients/${'x'.repeat(201)}`, {
          party: {},
          nom: '',
        })
      ).status,
    ).toEqual(400);
  });

  it('se pagine par curseur, 1 000 lignes par page', async () => {
    const [a] = await deuxComptes();
    await base(
      (sql) => sql`
        insert into clients (id, entreprise_id, party, nom)
        select 'c-' || lpad(n::text, 5, '0'), ${a.entrepriseId}, '{}'::jsonb, 'n' from generate_series(1, 1003) n`,
    );
    const premiere = await lu(await lire(a, '/serveur/donnees/clients'));
    expect(premiere.corps.lignes).toHaveLength(1000);
    const seconde = await lu(
      await lire(
        a,
        `/serveur/donnees/clients?depuis=${encodeURIComponent(premiere.corps.suivant)}`,
      ),
    );
    expect(seconde.corps.lignes.map((l: { id: string }) => l.id)).toEqual([
      'c-01001',
      'c-01002',
      'c-01003',
    ]);
    expect(seconde.corps.suivant).toBeUndefined();
  });

  it('isolation : un même identifiant chez deux entreprises, deux lignes ; l’autre n’est ni lue ni supprimée', async () => {
    const [a, b] = await deuxComptes();
    await requete(a, 'PUT', '/serveur/donnees/clients/partage', {
      party: party('chez A'),
      nom: 'chez A',
    });
    await requete(b, 'PUT', '/serveur/donnees/clients/partage', {
      party: party('chez B'),
      nom: 'chez B',
    });
    expect((await lu(await lire(a, '/serveur/donnees/clients'))).corps.lignes).toMatchObject([
      { nom: 'chez A' },
    ]);
    expect((await lu(await lire(b, '/serveur/donnees/clients'))).corps.lignes).toMatchObject([
      { nom: 'chez B' },
    ]);

    await requete(a, 'PUT', '/serveur/donnees/clients/seul-a', { party: party('A'), nom: 'A' });
    const autre = await brut(await requete(b, 'DELETE', '/serveur/donnees/clients/seul-a'));
    const vide = await brut(await requete(b, 'DELETE', '/serveur/donnees/clients/n-existe-pas'));
    expect(autre.statut).toEqual(404);
    expect(autre).toEqual(vide);
    expect((await lu(await lire(a, '/serveur/donnees/clients'))).corps.lignes).toHaveLength(2);
  });
});

describe('produits', () => {
  it('aller-retour : PUT crée puis remplace, GET liste, DELETE supprime', async () => {
    const [a] = await deuxComptes();
    const fiche = { name: 'Conseil', unitPrice: '100' };
    const cree = await lu(
      await requete(a, 'PUT', '/serveur/donnees/produits/p-1', { fiche, nom: 'Conseil' }),
    );
    expect(cree.statut).toEqual(200);
    expect(cree.corps).toMatchObject({ id: 'p-1', fiche, nom: 'Conseil' });
    await requete(a, 'PUT', '/serveur/donnees/produits/p-1', {
      fiche: { ...fiche, unitPrice: '120' },
      nom: 'Conseil+',
    });
    const liste = await lu(await lire(a, '/serveur/donnees/produits'));
    expect(liste.corps.lignes).toMatchObject([
      { id: 'p-1', nom: 'Conseil+', fiche: { unitPrice: '120' } },
    ]);
    expect((await requete(a, 'DELETE', '/serveur/donnees/produits/p-1')).status).toEqual(204);
    expect((await requete(a, 'DELETE', '/serveur/donnees/produits/p-1')).status).toEqual(404);
    expect((await lu(await lire(a, '/serveur/donnees/produits'))).corps.lignes).toEqual([]);
    const mauvais = await lu(
      await requete(a, 'PUT', '/serveur/donnees/produits/p-2', { nom: 'x' }),
    );
    expect([mauvais.statut, mauvais.corps.code]).toEqual([400, 'CORPS']);
  });

  it('isolation : le catalogue de l’autre entreprise reste invisible et intact', async () => {
    const [a, b] = await deuxComptes();
    await requete(a, 'PUT', '/serveur/donnees/produits/p-a', { fiche: { name: 'A' }, nom: 'A' });
    expect((await lu(await lire(b, '/serveur/donnees/produits'))).corps.lignes).toEqual([]);
    const autre = await brut(await requete(b, 'DELETE', '/serveur/donnees/produits/p-a'));
    const vide = await brut(await requete(b, 'DELETE', '/serveur/donnees/produits/inconnu'));
    expect(autre.statut).toEqual(404);
    expect(autre).toEqual(vide);
    await requete(b, 'PUT', '/serveur/donnees/produits/p-a', { fiche: { name: 'B' }, nom: 'B' });
    expect((await lu(await lire(a, '/serveur/donnees/produits'))).corps.lignes).toMatchObject([
      { nom: 'A' },
    ]);
  });
});
