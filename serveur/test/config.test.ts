import { describe, expect, it } from 'vitest';
import { lireConfig } from '../src/config.js';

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

describe('lireConfig : opérateurs', () => {
  it('variable absente : personne', () => {
    expect(lireConfig(ENV).operateurs).toEqual([]);
  });

  it('variable vide : personne', () => {
    expect(lireConfig({ ...ENV, FACTURX_OPERATEURS: '' }).operateurs).toEqual([]);
  });

  it('espaces, virgules en trop et entrées vides sont ignorés', () => {
    expect(lireConfig({ ...ENV, FACTURX_OPERATEURS: ' a , ,b,' }).operateurs).toEqual(['a', 'b']);
  });
});

describe('lireConfig : Google', () => {
  it('les deux variables : google présent', () => {
    const config = lireConfig({ ...ENV, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    expect(config.google).toEqual({ clientId: 'id', clientSecret: 'secret' });
  });

  it('aucune des deux (ou vides) : google absent', () => {
    expect(lireConfig(ENV).google).toBeUndefined();
    expect(lireConfig({ ...ENV, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }).google).toBe(
      undefined,
    );
  });

  it('espaces seuls : google absent ; valeurs rognées', () => {
    expect(
      lireConfig({ ...ENV, GOOGLE_CLIENT_ID: '  ', GOOGLE_CLIENT_SECRET: '\n' }).google,
    ).toBeUndefined();
    expect(
      lireConfig({ ...ENV, GOOGLE_CLIENT_ID: ' id\n', GOOGLE_CLIENT_SECRET: ' secret ' }).google,
    ).toEqual({ clientId: 'id', clientSecret: 'secret' });
    expect(() => lireConfig({ ...ENV, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: ' ' })).toThrow(
      'vont ensemble',
    );
  });

  it('une seule des deux : erreur au démarrage', () => {
    expect(() => lireConfig({ ...ENV, GOOGLE_CLIENT_ID: 'id' })).toThrow(
      'GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET vont ensemble',
    );
    expect(() => lireConfig({ ...ENV, GOOGLE_CLIENT_SECRET: 'secret' })).toThrow(
      'GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET vont ensemble',
    );
  });
});
