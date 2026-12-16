/**
 * Les routes des brouillons : aller-retour, concurrence optimiste (409 `BROUILLON_MODIFIE`), pagination
 * et isolation de deux entreprises.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arreter, base, demarrer } from '../harnais.ts';
import { brut, deuxComptes, lire, lu, requete } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

const form = (id: string, client = 'Client') => ({ id, buyer: { name: client }, lines: [] });
const BROUILLONS = '/serveur/donnees/brouillons';

describe('brouillons', () => {
  it('aller-retour : créer, lire, mettre à jour, lister, supprimer', async () => {
    const [a] = await deuxComptes();
    const id = randomUUID();
    const cree = await lu(
      await requete(a, 'POST', `${BROUILLONS}/${id}`, {
        form: form('F-1', 'Zoé'),
        appearance: { accent: '#fff' },
      }),
    );
    expect(cree.statut).toEqual(201);
    expect(cree.corps).toEqual({
      id,
      form: form('F-1', 'Zoé'),
      appearance: { accent: '#fff' },
      version: 1,
    });
    expect((await lu(await lire(a, `${BROUILLONS}/${id}`))).corps).toEqual(cree.corps);

    const maj = await lu(
      await requete(a, 'PUT', `${BROUILLONS}/${id}`, {
        form: form('F-2', 'Zoé'),
        appearance: null,
        version: 1,
      }),
    );
    expect(maj.statut).toEqual(200);
    expect(maj.corps).toEqual({ id, form: form('F-2', 'Zoé'), appearance: null, version: 2 });

    const liste = await lu(await lire(a, BROUILLONS));
    expect(liste.corps.lignes).toEqual([
      {
        id,
        version: 2,
        modifie_le: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        numero: 'F-2',
        client: 'Zoé',
      },
    ]);
    expect(liste.corps.suivant).toBeUndefined();

    const supprime = await requete(a, 'DELETE', `${BROUILLONS}/${id}`);
    expect(supprime.status).toEqual(204);
    expect((await lu(await lire(a, `${BROUILLONS}/${id}`))).statut).toEqual(404);
    // Déjà parti : 404, le Studio le tient pour fait.
    expect((await requete(a, 'DELETE', `${BROUILLONS}/${id}`)).status).toEqual(404);
    expect((await lu(await lire(a, BROUILLONS))).corps.lignes).toEqual([]);
  });

  it('version périmée : 409 BROUILLON_MODIFIE, rien n’est écrit', async () => {
    const [a] = await deuxComptes();
    const id = randomUUID();
    await requete(a, 'POST', `${BROUILLONS}/${id}`, { form: form('F-1'), appearance: null });
    // Un autre onglet enregistre : la version passe à 2.
    const autre = await lu(
      await requete(a, 'PUT', `${BROUILLONS}/${id}`, {
        form: form('F-autre'),
        appearance: null,
        version: 1,
      }),
    );
    expect(autre.corps.version).toEqual(2);
    // Cet onglet-ci écrit encore sur la version 1.
    const perimee = await lu(
      await requete(a, 'PUT', `${BROUILLONS}/${id}`, {
        form: form('F-perime'),
        appearance: null,
        version: 1,
      }),
    );
    expect(perimee.statut).toEqual(409);
    expect(perimee.corps).toMatchObject({ code: 'BROUILLON_MODIFIE', details: { version: 2 } });
    const relu = (await lu(await lire(a, `${BROUILLONS}/${id}`))).corps;
    expect(relu).toMatchObject({ form: form('F-autre'), version: 2 });
    // Une version du futur n'est pas la bonne non plus.
    const future = await lu(
      await requete(a, 'PUT', `${BROUILLONS}/${id}`, {
        form: form('F-x'),
        appearance: null,
        version: 9,
      }),
    );
    expect([future.statut, future.corps.code]).toEqual([409, 'BROUILLON_MODIFIE']);
    // Deux écritures simultanées sur la même version : une seule passe.
    const [x, y] = await Promise.all(
      ['x', 'y'].map((n) =>
        requete(a, 'PUT', `${BROUILLONS}/${id}`, {
          form: form(`F-${n}`),
          appearance: null,
          version: 2,
        }),
      ),
    );
    expect([x?.status, y?.status].sort()).toEqual([200, 409]);
  });

  it('un brouillon supprimé : PUT en 404 ; un identifiant pris : POST en 409 DOUBLON', async () => {
    const [a] = await deuxComptes();
    const id = randomUUID();
    await requete(a, 'POST', `${BROUILLONS}/${id}`, { form: form('F-1'), appearance: null });
    const doublon = await lu(
      await requete(a, 'POST', `${BROUILLONS}/${id}`, { form: form('F-2'), appearance: null }),
    );
    expect([doublon.statut, doublon.corps.code]).toEqual([409, 'DOUBLON']);
    await requete(a, 'DELETE', `${BROUILLONS}/${id}`);
    const absent = await lu(
      await requete(a, 'PUT', `${BROUILLONS}/${id}`, {
        form: form('F-3'),
        appearance: null,
        version: 1,
      }),
    );
    expect([absent.statut, absent.corps.code]).toEqual([404, 'INTROUVABLE']);
  });

  it('corps ou identifiant mal formé : 400 CORPS', async () => {
    const [a] = await deuxComptes();
    const id = randomUUID();
    const mauvais: [string, string, unknown][] = [
      ['POST', `${BROUILLONS}/pas-un-uuid`, { form: form('F'), appearance: null }],
      ['POST', `${BROUILLONS}/${id}`, { form: 'texte', appearance: null }],
      ['POST', `${BROUILLONS}/${id}`, { form: form('F') }],
      ['POST', `${BROUILLONS}/${id}`, { form: form('F'), appearance: null, version: 5 }],
      ['PUT', `${BROUILLONS}/${id}`, { form: form('F'), appearance: null }],
      ['PUT', `${BROUILLONS}/${id}`, { form: form('F'), appearance: null, version: 0 }],
      ['PUT', `${BROUILLONS}/${id}`, { form: form('F'), appearance: null, version: '1' }],
    ];
    for (const [methode, chemin, corps] of mauvais) {
      const { statut, corps: reponse } = await lu(await requete(a, methode, chemin, corps));
      expect([statut, reponse.code], `${methode} ${chemin} ${JSON.stringify(corps)}`).toEqual([
        400,
        'CORPS',
      ]);
    }
    for (const methode of ['GET', 'DELETE']) {
      const { statut } = await lu(await requete(a, methode, `${BROUILLONS}/xyz`));
      expect(statut, methode).toEqual(400);
    }
    expect((await lu(await lire(a, `${BROUILLONS}?depuis=%%%`))).statut).toEqual(400);
    expect(
      (
        await lu(
          await lire(a, `${BROUILLONS}?depuis=${Buffer.from('["a"]').toString('base64url')}`),
        )
      ).statut,
    ).toEqual(400);
  });

  it('la liste suit l’ordre du Studio et se pagine par curseur', async () => {
    const [a] = await deuxComptes();
    // 1 005 brouillons à des instants distincts, par la base.
    await base(
      (sql) => sql`
        insert into brouillons (entreprise_id, form, modifie_le)
        select ${a.entrepriseId}, jsonb_build_object('id', 'F-' || n), now() - make_interval(secs => n)
          from generate_series(1, 1005) n`,
    );
    const premiere = await lu(await lire(a, BROUILLONS));
    expect(premiere.corps.lignes).toHaveLength(1000);
    expect(premiere.corps.lignes[0].numero).toEqual('F-1');
    expect(premiere.corps.lignes[999].numero).toEqual('F-1000');
    expect(typeof premiere.corps.suivant).toEqual('string');
    const seconde = await lu(
      await lire(a, `${BROUILLONS}?depuis=${encodeURIComponent(premiere.corps.suivant)}`),
    );
    expect(seconde.corps.lignes.map((l: { numero: string }) => l.numero)).toEqual([
      'F-1001',
      'F-1002',
      'F-1003',
      'F-1004',
      'F-1005',
    ]);
    expect(seconde.corps.suivant).toBeUndefined();
  });

  it('le curseur tient aux microsecondes : mille cinq brouillons du même instant, aucun perdu ni répété', async () => {
    const [a] = await deuxComptes();
    await base(
      (sql) => sql`
        insert into brouillons (entreprise_id, form)
        select ${a.entrepriseId}, jsonb_build_object('id', 'F-' || n) from generate_series(1, 1003) n`,
    );
    const premiere = await lu(await lire(a, BROUILLONS));
    const seconde = await lu(
      await lire(a, `${BROUILLONS}?depuis=${encodeURIComponent(premiere.corps.suivant)}`),
    );
    const ids = [...premiere.corps.lignes, ...seconde.corps.lignes].map(
      (l: { id: string }) => l.id,
    );
    expect(ids).toHaveLength(1003);
    expect(new Set(ids).size).toEqual(1003);
  });

  it('isolation : les identifiants de l’autre entreprise donnent le même 404 qu’un UUID inexistant', async () => {
    const [a, b] = await deuxComptes();
    const idA = randomUUID();
    await requete(a, 'POST', `${BROUILLONS}/${idA}`, { form: form('F-A'), appearance: null });
    const inexistant = randomUUID();
    const corps = { form: form('F-B'), appearance: null, version: 1 };

    for (const [methode, avec] of [
      ['GET', undefined],
      ['PUT', corps],
      ['DELETE', undefined],
    ] as const) {
      const autre = await brut(await requete(b, methode, `${BROUILLONS}/${idA}`, avec));
      const vide = await brut(await requete(b, methode, `${BROUILLONS}/${inexistant}`, avec));
      expect(autre.statut, methode).toEqual(404);
      expect(autre, methode).toEqual(vide);
    }
    // B ne voit pas le brouillon de A, qui n'a pas bougé.
    expect((await lu(await lire(b, BROUILLONS))).corps.lignes).toEqual([]);
    expect((await lu(await lire(a, `${BROUILLONS}/${idA}`))).corps).toMatchObject({
      form: form('F-A'),
      version: 1,
    });
    // Créer sous un identifiant de A n'écrit pas chez A (l'identifiant est global : 409).
    const vise = await lu(
      await requete(b, 'POST', `${BROUILLONS}/${idA}`, { form: form('F-B'), appearance: null }),
    );
    expect(vise.statut).toEqual(409);
    expect((await lu(await lire(a, `${BROUILLONS}/${idA}`))).corps.form).toEqual(form('F-A'));
  });
});
