/**
 * `traiter` (`src/commun/erreurs.ts`), sans la pile : les erreurs levées rendues au format `{ code,
 * message, details? }`, le 500 `INTERNE` qui ne laisse rien fuir, et l'absence de CORS (le Studio
 * est sur la même origine).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { creerApp } from '../../src/app.ts';
import { anomalies, erreur, json, traiter } from '../../src/commun/erreurs.ts';

const requete = (method = 'POST', origine?: string) =>
  new Request('http://localhost/serveur/emettre', {
    method,
    headers: origine ? { origin: origine } : {},
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('traiter', () => {
  it('une erreur levée est rendue telle quelle, une réponse rendue aussi', async () => {
    const refus = await traiter(() => {
      throw erreur(401, 'SESSION', 'Session absente.');
    })(requete());
    expect(refus.status).toEqual(401);
    expect(await refus.json()).toEqual({ code: 'SESSION', message: 'Session absente.' });

    const succes = await traiter(() => Promise.resolve(json({ id: 'x' }, 201)))(requete());
    expect(succes.status).toEqual(201);
    expect(await succes.json()).toEqual({ id: 'x' });
  });

  it('anomalies : 422 ANOMALIES, la liste dans details', async () => {
    const reponse = anomalies([{ code: 'CORPS', path: 'a', message: 'm' }], 'refusé');
    expect(reponse.status).toEqual(422);
    expect(await reponse.json()).toEqual({
      code: 'ANOMALIES',
      message: 'refusé',
      details: [{ code: 'CORPS', path: 'a', message: 'm' }],
    });
  });

  it('pas de CORS : ni préflight particulier, ni en-tête d’origine, même avec une origine', async () => {
    const succes = await traiter(() => Promise.resolve(json({})))(
      requete('POST', 'http://localhost:3000'),
    );
    expect(succes.headers.get('access-control-allow-origin')).toEqual(null);
    expect(succes.headers.get('access-control-allow-methods')).toEqual(null);
    expect(succes.headers.get('vary')).toEqual(null);
    // Un OPTIONS va au gestionnaire comme les autres méthodes.
    let appele = false;
    await traiter(() => {
      appele = true;
      return Promise.resolve(json({}));
    })(requete('OPTIONS'));
    expect(appele).toEqual(true);
  });

  it('500 INTERNE : message générique, rien de l’exception dans la réponse, le détail aux journaux', async () => {
    const journal: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      journal.push(args.map(String).join(' '));
    });
    const reponse = await traiter(() => {
      throw new Error('détail interne : mot de passe hunter2');
    })(requete());
    expect(reponse.status).toEqual(500);
    const texte = await reponse.text();
    expect(texte.includes('hunter2') || texte.includes('détail interne'), texte).toBe(false);
    const corps = JSON.parse(texte);
    expect(corps.code).toEqual('INTERNE');
    expect(corps.details.requete).toMatch(/^[0-9a-f-]{36}$/);
    // Le détail va aux journaux, avec l'identifiant de la requête.
    expect(journal).toHaveLength(1);
    expect(journal[0]).toContain(corps.details.requete);
    expect(journal[0]).toContain('hunter2');
  });

  it('le 500 INTERNE de `traiter` et celui de l’application sont le même', async () => {
    const lignes: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lignes.push(args.map(String).join(' '));
    });
    const app = creerApp({} as never);
    app.get('/serveur/boum', () => {
      throw new Error('boum');
    });
    const deApp = await app.request('/serveur/boum');
    const deTraiter = await traiter(() => {
      throw new Error('boum');
    })(requete());
    expect(deApp.status).toEqual(deTraiter.status);
    const a = (await deApp.json()) as object;
    const t = (await deTraiter.json()) as object;
    expect({ ...a, details: undefined }).toEqual({ ...t, details: undefined });
    // Une seule forme de ligne de journal : { requete, erreur: { nom, code, message, pile } }.
    expect(lignes).toHaveLength(2);
    expect(Object.keys(JSON.parse(lignes[0] as string))).toEqual(
      Object.keys(JSON.parse(lignes[1] as string)),
    );
  });
});
