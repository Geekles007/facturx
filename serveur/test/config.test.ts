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
