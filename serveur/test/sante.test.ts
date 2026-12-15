import { HTTPException } from 'hono/http-exception';
import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { creerApp } from '../src/app.js';
import type { Auth } from '../src/auth/index.js';
import { lireConfig } from '../src/config.js';
import type { Stockage } from '../src/stockage.js';
import type { ValidateurDeFichiers } from '../src/validateur.js';

const ENV = {
  DATABASE_URL: 'postgres://x',
  FACTURX_ORIGINE: 'http://localhost:3000',
  FACTURX_SECRET_AUTH: 'a'.repeat(32),
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'auto',
  S3_CLE: 'c',
  S3_SECRET: 's',
  S3_BUCKET_FACTURES: 'facturx-factures',
  S3_BUCKET_FICHIERS: 'facturx-fichiers',
  BREVO_API_KEY: 'k',
  COMPTE_EXPEDITEUR: 'compte@ibird.dev',
  RELANCES_EXPEDITEUR: 'relances@ibird.dev',
};

const config = lireConfig(ENV);
const stockage = {} as Stockage;
const auth = {} as Auth;
const validateur = {} as ValidateurDeFichiers;

describe('GET /serveur/sante', () => {
  it('200 { base: ok } quand la base répond', async () => {
    const sql = vi.fn().mockResolvedValue([{ '?column?': 1 }]) as unknown as Sql;
    const rep = await creerApp({ config, sql, stockage, auth, validateur }).request(
      '/serveur/sante',
    );
    expect(rep.status).toBe(200);
    expect(await rep.json()).toEqual({ base: 'ok' });
  });

  it('503 { base: indisponible } quand la base lève', async () => {
    const sql = vi.fn().mockRejectedValue(new Error('connexion refusée')) as unknown as Sql;
    const erreurs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rep = await creerApp({ config, sql, stockage, auth, validateur }).request(
      '/serveur/sante',
    );
    expect(rep.status).toBe(503);
    expect(await rep.json()).toEqual({ base: 'indisponible' });
    erreurs.mockRestore();
  });
});

describe('erreurs imprévues', () => {
  it('500 INTERNE avec un identifiant de requête, journalisé sur une ligne JSON sans le corps', async () => {
    const sql = vi.fn() as unknown as Sql;
    const app = creerApp({ config, sql, stockage, auth, validateur });
    app.get('/serveur/boum', () => {
      throw new Error('secret-dans-le-message');
    });
    const erreurs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rep = await app.request('/serveur/boum');
    expect(rep.status).toBe(500);
    const corps = (await rep.json()) as {
      code: string;
      message: string;
      details: { requete: string };
    };
    expect(corps.code).toBe('INTERNE');
    expect(corps.message).not.toContain('secret');
    expect(erreurs).toHaveBeenCalledOnce();
    const ligne = JSON.parse(erreurs.mock.calls[0]?.[0] as string);
    expect(ligne.requete).toBe(corps.details.requete);
    erreurs.mockRestore();
  });
});

describe('erreurs de Hono', () => {
  it('une route inconnue : 404 INTROUVABLE', async () => {
    const app = creerApp({ config, sql: vi.fn() as unknown as Sql, stockage, auth, validateur });
    const rep = await app.request('/serveur/nulle-part');
    expect(rep.status).toBe(404);
    const corps = (await rep.json()) as { code: string; message: string };
    expect(corps.code).toBe('INTROUVABLE');
    expect(corps.message).not.toBe('');
  });

  it('une HTTPException garde son statut, au format { code, message }', async () => {
    const app = creerApp({ config, sql: vi.fn() as unknown as Sql, stockage, auth, validateur });
    app.get('/serveur/trop-gros', () => {
      throw new HTTPException(413, { message: 'Corps trop gros.' });
    });
    const erreurs = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rep = await app.request('/serveur/trop-gros');
    expect(rep.status).toBe(413);
    expect(await rep.json()).toEqual({ code: 'CORPS', message: 'Corps trop gros.' });
    expect(erreurs).not.toHaveBeenCalled();
    erreurs.mockRestore();
  });
});

describe('lireConfig', () => {
  it('nomme la première variable manquante', () => {
    const { S3_CLE: _, BREVO_API_KEY: __, ...reste } = ENV;
    expect(() => lireConfig(reste)).toThrow('S3_CLE');
  });

  it('FACTURX_INSCRIPTIONS : les inscriptions ne sont ouvertes qu’avec 1 exactement', () => {
    expect(lireConfig(ENV).facturxInscriptions).toBe(false);
    expect(lireConfig({ ...ENV, FACTURX_INSCRIPTIONS: '0' }).facturxInscriptions).toBe(false);
    expect(lireConfig({ ...ENV, FACTURX_INSCRIPTIONS: 'oui' }).facturxInscriptions).toBe(false);
    expect(lireConfig({ ...ENV, FACTURX_INSCRIPTIONS: '1' }).facturxInscriptions).toBe(true);
  });

  it('refuse un secret de moins de 32 octets', () => {
    expect(() => lireConfig({ ...ENV, FACTURX_SECRET_AUTH: 'court' })).toThrow('32 octets');
  });
});
