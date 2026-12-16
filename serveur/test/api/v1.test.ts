/** `/v1` : authentification par clé, format d'erreur, limites de débit, `GET /v1/compte`. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { erreurApi, versErreurApi } from '../../src/api/erreurs.ts';
import { routesApi } from '../../src/api/index.ts';
import * as offres from '../../src/api/offres.ts';
import { anomalies, erreur } from '../../src/commun/erreurs.ts';
import { validateurDeTest } from '../aide.ts';
import {
  app,
  arreter,
  base,
  config,
  creerCompte,
  demarrer,
  sql,
  stockage,
} from '../routes/harnais.ts';
import { appelerApi, cleDe, demanderSuppression } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;
const lire = async (r: Response): Promise<Corps> => (await r.json()) as Corps;

describe('/v1 : la clé', () => {
  it('sans clé, clé inconnue, clé mal formée : 401 CLE, même message', async () => {
    const compte = await creerCompte();
    const bonne = await cleDe(compte);
    const inconnue = `fx_live_${'a'.repeat(43)}`;
    const mal = bonne.slice(0, -1);
    const reponses = [
      await appelerApi('GET', '/v1/compte', null),
      await appelerApi('GET', '/v1/compte', inconnue),
      await appelerApi('GET', '/v1/compte', mal),
    ];
    const corps: Corps[] = [];
    for (const r of reponses) {
      expect(r.status).toBe(401);
      expect(r.headers.get('content-type')).toBe('application/json; charset=utf-8');
      corps.push(await lire(r));
    }
    for (const c of corps) expect(c.code).toBe('CLE');
    expect(new Set(corps.map((c) => c.message)).size).toBe(1);
  });

  it('clé révoquée : un appel réussit, la révocation, puis 401 CLE', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    expect((await appelerApi('GET', '/v1/compte', cle)).status).toBe(200);
    const liste = await app().request('/serveur/donnees/cles-api', {
      headers: { cookie: compte.cookie, origin: config().facturxOrigine },
    });
    const [ligne] = (await liste.json()) as Corps[];
    const rev = await app().request(`/serveur/donnees/cles-api/${ligne?.id}/revocation`, {
      method: 'POST',
      headers: { cookie: compte.cookie, origin: config().facturxOrigine },
    });
    expect(rev.status).toBe(200);
    const apres = await appelerApi('GET', '/v1/compte', cle);
    expect(apres.status).toBe(401);
    expect((await lire(apres)).code).toBe('CLE');
  });

  it('compte en suppression : 403 SUPPRESSION', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    await demanderSuppression(compte.entrepriseId);
    const r = await appelerApi('GET', '/v1/compte', cle);
    expect(r.status).toBe(403);
    expect((await lire(r)).code).toBe('SUPPRESSION');
  });

  it('adresse du compte non confirmée : 403 NON_CONFIRME, sur toute route', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    await base((q) => q`update utilisateurs set email_verifie = false where id = ${compte.userId}`);
    for (const [methode, chemin] of [
      ['GET', '/v1/compte'],
      ['GET', '/v1/factures'],
      ['POST', '/v1/validations'],
    ] as const) {
      const r = await appelerApi(methode, chemin, cle);
      expect(r.status).toBe(403);
      expect(await lire(r)).toEqual({
        code: 'NON_CONFIRME',
        message: 'Confirmez l’adresse du compte pour utiliser l’API.',
      });
    }
  });
});

describe('/v1 : routes', () => {
  it('GET /v1/compte : Découverte, quota de 1 000 factures, validations sans plafond, mode live', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    const r = await appelerApi('GET', '/v1/compte', cle);
    expect(r.status).toBe(200);
    const c = await lire(r);
    expect(c.offre).toBe('decouverte');
    expect(c.mode).toBe('live');
    expect(c.factures).toEqual({ quota: 1000, consommees: 0 });
    expect(c.validations).toEqual({ quota: null, consommees: 0 });
    expect(c.periode.debut).toMatch(/^\d{4}-\d{2}-01$/);
    expect(c.entreprise).toHaveProperty('siren');
  });

  it('pas besoin d’Origin sur un POST /v1/…, et /v1/inconnu : 404 INTROUVABLE au format /v1', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    const r = await appelerApi('POST', '/v1/inconnu', cle, {});
    expect(r.status).toBe(404);
    expect((await lire(r)).code).toBe('INTROUVABLE');
    // Hors de /v1, l'Origin reste exigée.
    const hors = await app().request('/serveur/emettre', { method: 'POST', body: '{}' });
    expect(hors.status).toBe(403);
  });
});

describe('/v1 : limites', () => {
  it('121e requête de la minute : 429 LIMITE, Retry-After entre 1 et 60', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    // Une minute entamée juste avant sa fin romprait le décompte : on attend le début d'une minute.
    if (new Date().getUTCSeconds() >= 55) await new Promise((r) => setTimeout(r, 6000));
    for (let i = 0; i < 120; i++) {
      expect((await appelerApi('GET', '/v1/compte', cle)).status).toBe(200);
    }
    const r = await appelerApi('GET', '/v1/compte', cle);
    expect(r.status).toBe(429);
    expect((await lire(r)).code).toBe('LIMITE');
    const attente = Number(r.headers.get('retry-after'));
    expect(attente).toBeGreaterThanOrEqual(1);
    expect(attente).toBeLessThanOrEqual(60);
  });
});

describe('/v1 : journaux', () => {
  it('la clé n’apparaît pas dans les journaux : son préfixe, oui', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    const espion = vi.spyOn(console, 'error').mockImplementation(() => {});
    const faux = vi.spyOn(offres, 'offreActive').mockRejectedValue(new Error('panne'));
    try {
      const r = await appelerApi('GET', '/v1/compte', cle);
      expect(r.status).toBe(500);
      expect((await lire(r)).code).toBe('INTERNE');
      const journal = espion.mock.calls.map((a) => a.join(' ')).join('\n');
      expect(journal).toContain(cle.slice(0, 12));
      expect(journal).not.toContain(cle);
    } finally {
      faux.mockRestore();
      espion.mockRestore();
    }
  });
});

describe('/v1 : erreurs levées par le cœur', () => {
  it('une Response levée garde le format /v1 : anomalies, Retry-After, champ', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    const sousApp = routesApi(
      {
        config: config(),
        sql: sql(),
        stockage: stockage(),
        auth: undefined as never,
        validateur: validateurDeTest,
      },
      (a) => {
        a.get('/leve-anomalies', () => {
          throw anomalies([{ code: 'BR-1', path: 'lignes.0', message: 'm' }], 'Facture refusée.');
        });
        a.get('/leve-limite', () => {
          throw erreur(429, 'LIMITE', 'Trop vite.', {
            reessayerApres: new Date(Date.now() + 30_000).toISOString(),
          });
        });
        a.get('/leve-passee', () => {
          throw erreur(429, 'LIMITE', 'Trop vite.', {
            reessayerApres: new Date(Date.now() - 5_000).toISOString(),
          });
        });
        a.get('/leve-illisible', () => {
          throw erreur(429, 'LIMITE', 'Trop vite.', { reessayerApres: 'bientôt' });
        });
        a.get('/leve-champ', () => {
          throw erreur(400, 'CORPS', 'Champ invalide.', { champ: 'x' });
        });
      },
    );
    const appeler = (chemin: string) =>
      Promise.resolve(sousApp.request(chemin, { headers: { authorization: `Bearer ${cle}` } }));

    const a = await appeler('/leve-anomalies');
    expect(a.status).toBe(422);
    expect(await lire(a)).toEqual({
      code: 'ANOMALIES',
      message: 'Facture refusée.',
      anomalies: [{ code: 'BR-1', path: 'lignes.0', message: 'm' }],
    });

    const l = await appeler('/leve-limite');
    expect(l.status).toBe(429);
    const attente = Number(l.headers.get('retry-after'));
    expect(attente).toBeGreaterThanOrEqual(29);
    expect(attente).toBeLessThanOrEqual(31);
    expect((await appeler('/leve-passee')).headers.get('retry-after')).toBe('1');
    expect((await appeler('/leve-illisible')).headers.get('retry-after')).toBe('60');
    expect((await lire(l)).code).toBe('LIMITE');

    const c = await appeler('/leve-champ');
    expect(c.status).toBe(400);
    expect(await lire(c)).toEqual({ code: 'CORPS', message: 'Champ invalide.', champ: 'x' });
  });
});

describe('versErreurApi', () => {
  it('une erreur déjà au format de /v1 garde son champ et ses anomalies', async () => {
    const champ = await versErreurApi(
      erreurApi(400, 'CORPS', 'Hors contrat.', { champ: 'lignes.0.tva' }),
    );
    expect(champ.status).toBe(400);
    expect(await lire(champ)).toEqual({
      code: 'CORPS',
      message: 'Hors contrat.',
      champ: 'lignes.0.tva',
    });
    const liste = [{ code: 'ORIGINE', path: 'facture_origine', message: 'Inconnue.' }];
    const origine = await versErreurApi(
      erreurApi(422, 'ORIGINE', 'Facture inconnue.', { anomalies: liste }),
    );
    expect(await lire(origine)).toEqual({
      code: 'ORIGINE',
      message: 'Facture inconnue.',
      anomalies: liste,
    });
  });
});
