/**
 * `GET /serveur/compte`, `entreprise` et `numerotation` : l'aller-retour de chaque route, ses refus, et
 * l'isolation de deux entreprises (le compte B n'écrit jamais chez A).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arreter, base, demarrer } from '../harnais.ts';
import { deuxComptes, lire, lu, requete, requeteBrute } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

describe('compte', () => {
  it('rend le compte, son entreprise et l’état de la suppression', async () => {
    const [a] = await deuxComptes();
    const { statut, corps } = await lu(await lire(a, '/serveur/compte'));
    expect(statut).toEqual(200);
    expect(corps).toEqual({
      userId: a.userId,
      email: a.email,
      confirme: true,
      langue: null,
      motDePasse: true,
      entrepriseId: a.entrepriseId,
      suppressionDemandeeLe: null,
    });
  });

  it('rend la langue du compte, une fois posée (D76)', async () => {
    const [a] = await deuxComptes();
    await base((q) => q`update utilisateurs set langue = 'en' where id = ${a.userId}`);
    const { corps } = await lu(await lire(a, '/serveur/compte'));
    expect(corps.langue).toBe('en');
  });

  it('sans session : 401 SESSION, ici comme sur toute route de données', async () => {
    for (const chemin of [
      '/serveur/compte',
      '/serveur/donnees/entreprise',
      '/serveur/donnees/suivi',
    ]) {
      const { statut, corps } = await lu(await lire(undefined, chemin));
      expect([statut, corps.code], chemin).toEqual([401, 'SESSION']);
    }
  });
});

describe('entreprise', () => {
  it('aller-retour : le profil et l’apparence écrits sont ceux que l’on relit', async () => {
    const [a] = await deuxComptes();
    const avant = await lu(await lire(a, '/serveur/donnees/entreprise'));
    expect(avant.statut).toEqual(200);
    expect(Object.keys(avant.corps).sort()).toEqual(['apparence_defaut', 'profil']);
    expect(avant.corps.apparence_defaut).toBeNull();

    const profil = {
      ...avant.corps.profil,
      seller: { ...avant.corps.profil.seller, name: 'Atelier Ana' },
    };
    const maj = await lu(
      await requete(a, 'PATCH', '/serveur/donnees/entreprise', {
        profil,
        apparence_defaut: { accent: '#123456' },
      }),
    );
    expect(maj.statut).toEqual(200);
    expect(maj.corps).toEqual({ profil, apparence_defaut: { accent: '#123456' } });
    expect((await lu(await lire(a, '/serveur/donnees/entreprise'))).corps).toEqual(maj.corps);

    // Une seule colonne : l'autre reste ; `null` remet l'apparence à zéro.
    const seule = await lu(
      await requete(a, 'PATCH', '/serveur/donnees/entreprise', { apparence_defaut: null }),
    );
    expect(seule.corps).toEqual({ profil, apparence_defaut: null });
  });

  it('une colonne non admise, ou un corps illisible : 400 CORPS, rien n’est écrit', async () => {
    const [a] = await deuxComptes();
    const avant = (await lu(await lire(a, '/serveur/donnees/entreprise'))).corps;
    const refus: unknown[] = [
      { suppression_demandee_le: '2026-01-01T00:00:00Z' },
      { id: '00000000-0000-0000-0000-000000000000' },
      { cree_le: '2020-01-01T00:00:00Z' },
      { profil: { seller: {} }, extra: 1 },
      { profil: null },
      { profil: 'texte' },
      { apparence_defaut: [] },
      {},
    ];
    for (const corps of refus) {
      const { statut, corps: reponse } = await lu(
        await requete(a, 'PATCH', '/serveur/donnees/entreprise', corps),
      );
      expect([statut, reponse.code], JSON.stringify(corps)).toEqual([400, 'CORPS']);
    }
    const illisible = await lu(
      await requeteBrute(a, 'PATCH', '/serveur/donnees/entreprise', '{nope'),
    );
    expect([illisible.statut, illisible.corps.code]).toEqual([400, 'CORPS']);
    const tableau = await lu(await requeteBrute(a, 'PATCH', '/serveur/donnees/entreprise', '[1]'));
    expect([tableau.statut, tableau.corps.code]).toEqual([400, 'CORPS']);
    expect((await lu(await lire(a, '/serveur/donnees/entreprise'))).corps).toEqual(avant);
    const suppression = await lu(await lire(a, '/serveur/compte'));
    expect(suppression.corps.suppressionDemandeeLe).toBeNull();
  });

  it('isolation : la modification de A ne touche pas B', async () => {
    const [a, b] = await deuxComptes();
    const avantB = (await lu(await lire(b, '/serveur/donnees/entreprise'))).corps;
    await requete(a, 'PATCH', '/serveur/donnees/entreprise', {
      profil: { seller: { name: 'Chez A' } },
    });
    expect((await lu(await lire(b, '/serveur/donnees/entreprise'))).corps).toEqual(avantB);
    // Rien dans le corps ne désigne l'entreprise : un `entreprise_id` est une clé non admise.
    const visee = await lu(
      await requete(b, 'PATCH', '/serveur/donnees/entreprise', {
        id: a.entrepriseId,
        profil: { seller: { name: 'Chez B' } },
      }),
    );
    expect(visee.statut).toEqual(400);
    expect(
      (await lu(await lire(a, '/serveur/donnees/entreprise'))).corps.profil.seller.name,
    ).toEqual('Chez A');
  });
});

describe('numerotation', () => {
  it('aller-retour : gabarit, prochain et annuelle', async () => {
    const [a] = await deuxComptes();
    const avant = await lu(await lire(a, '/serveur/donnees/numerotation'));
    expect(avant.corps).toEqual({
      gabarit: 'F-{AAAA}-{NNNN}',
      prochain: 1,
      annuelle: true,
      annee: expect.any(Number),
    });
    const maj = await lu(
      await requete(a, 'PATCH', '/serveur/donnees/numerotation', {
        gabarit: 'FA-{NNN}',
        prochain: 12,
        annuelle: false,
      }),
    );
    expect(maj.statut).toEqual(200);
    expect(maj.corps).toEqual({
      gabarit: 'FA-{NNN}',
      prochain: 12,
      annuelle: false,
      annee: avant.corps.annee,
    });
    expect((await lu(await lire(a, '/serveur/donnees/numerotation'))).corps).toEqual(maj.corps);
    // Une colonne seule laisse les autres.
    const seule = await lu(
      await requete(a, 'PATCH', '/serveur/donnees/numerotation', { prochain: 20 }),
    );
    expect(seule.corps).toEqual({ ...maj.corps, prochain: 20 });
  });

  it('la base refuse un recul : 409 REGLE, la suite reste où elle est', async () => {
    const [a] = await deuxComptes();
    await requete(a, 'PATCH', '/serveur/donnees/numerotation', { prochain: 30 });
    const recul = await lu(
      await requete(a, 'PATCH', '/serveur/donnees/numerotation', { prochain: 29 }),
    );
    expect(recul.statut).toEqual(409);
    expect(recul.corps).toMatchObject({
      code: 'REGLE',
      details: { message: 'NUMEROTATION_RECUL', sqlstate: 'P0001' },
    });
    expect((await lu(await lire(a, '/serveur/donnees/numerotation'))).corps.prochain).toEqual(30);
  });

  it('l’année, une colonne inconnue, une valeur hors plage : 400 CORPS', async () => {
    const [a] = await deuxComptes();
    for (const corps of [
      { annee: 2030 },
      { entreprise_id: a.entrepriseId },
      { prochain: 0 },
      { prochain: 1.5 },
      { prochain: 3_000_000_000 },
      { gabarit: '' },
      { annuelle: 'oui' },
      {},
    ]) {
      const { statut, corps: reponse } = await lu(
        await requete(a, 'PATCH', '/serveur/donnees/numerotation', corps),
      );
      expect([statut, reponse.code], JSON.stringify(corps)).toEqual([400, 'CORPS']);
    }
  });

  it('isolation : la numérotation de A ne bouge pas quand B écrit', async () => {
    const [a, b] = await deuxComptes();
    await requete(b, 'PATCH', '/serveur/donnees/numerotation', { prochain: 99, gabarit: 'B-{NN}' });
    const lueA = await lu(await lire(a, '/serveur/donnees/numerotation'));
    expect(lueA.corps).toMatchObject({ gabarit: 'F-{AAAA}-{NNNN}', prochain: 1 });
  });
});
