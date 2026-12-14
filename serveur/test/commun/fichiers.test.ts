// Les fichiers de l'entreprise que le PDF embarque (`src/commun/fichiers.ts`), lus par `Stockage`
// (MinIO local) : le type vérifié par les octets, les plafonds, la clé d'un seul segment.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { lireFichier } from '../../src/commun/fichiers.ts';
import { nettoyerStockages, stockageDeTest } from '../aide.ts';
import { jpegDe, pngDe, ttfDe } from './images.ts';

const stockage = stockageDeTest();
const entreprise = randomUUID();

afterAll(nettoyerStockages);

const deposer = (cle: string, octets: Uint8Array) =>
  stockage.deposer('fichiers', `${entreprise}/${cle}`, octets, 'application/octet-stream', {
    remplacer: true,
  });

interface CorpsRefus {
  code: string;
  details: { code: string; path: string; message: string; details?: unknown }[];
}

/** Le refus qu'une lecture lève : statut, corps. */
async function refus(promesse: Promise<unknown>) {
  try {
    await promesse;
  } catch (e) {
    if (e instanceof Response) {
      return { status: e.status, corps: (await e.json()) as CorpsRefus };
    }
    throw e;
  }
  throw new Error('aucun refus');
}

describe('lireFichier', () => {
  it('rend les octets d’un PNG, d’un JPEG et d’une police du bon type', async () => {
    const png = pngDe(10, 20);
    const jpeg = jpegDe(10, 20);
    const ttf = ttfDe();
    await deposer('logo-png', png);
    await deposer('logo-jpeg', jpeg);
    await deposer('font-regular', ttf);
    expect(await lireFichier(stockage, entreprise, 'logo-png', 'png')).toEqual(png);
    expect(await lireFichier(stockage, entreprise, 'logo-jpeg', 'jpeg')).toEqual(jpeg);
    expect(await lireFichier(stockage, entreprise, 'font-regular', 'ttf')).toEqual(ttf);
  });

  it('un fichier absent : 422 ANOMALIES, appearance.logo, « introuvable »', async () => {
    const r = await refus(lireFichier(stockage, entreprise, 'logo-absent', 'png'));
    expect(r.status).toEqual(422);
    expect(r.corps.code).toEqual('ANOMALIES');
    expect(r.corps.details[0]).toMatchObject({ code: 'FICHIER', path: 'appearance.logo' });
    expect(r.corps.details[0]?.message).toContain('introuvable');
  });

  it('le type vient des octets : un PNG annoncé JPEG, une police qui n’en est pas une', async () => {
    await deposer('faux-jpeg', pngDe(10, 20));
    await deposer('faux-ttf', pngDe(10, 20));
    const jpeg = await refus(lireFichier(stockage, entreprise, 'faux-jpeg', 'jpeg'));
    expect(jpeg.corps.details[0]?.path).toEqual('appearance.logo');
    const ttf = await refus(lireFichier(stockage, entreprise, 'faux-ttf', 'ttf'));
    expect(ttf.status).toEqual(422);
    expect(ttf.corps.details[0]?.path).toEqual('appearance.customFont');
  });

  it('un logo trop grand : les dimensions et le plafond dans details', async () => {
    await deposer('logo-grand', pngDe(3000, 100));
    const r = await refus(lireFichier(stockage, entreprise, 'logo-grand', 'png'));
    expect(r.status).toEqual(422);
    expect(r.corps.details[0]?.details).toEqual({
      largeur: 3000,
      hauteur: 100,
      plafond: { largeur: 2000, hauteur: 2000 },
    });
  });

  it('les plafonds de poids : 1 Mo pour un logo, 2 Mo pour une police', async () => {
    const gros = pngDe(10, 10, 1024 * 1024 + 1);
    await deposer('logo-gros', gros);
    expect(
      (await refus(lireFichier(stockage, entreprise, 'logo-gros', 'png'))).corps.details[0]
        ?.message,
    ).toContain('1 Mo');
    await deposer('font-grosse', ttfDe(2 * 1024 * 1024 + 1));
    expect(
      (await refus(lireFichier(stockage, entreprise, 'font-grosse', 'ttf'))).corps.details[0]
        ?.message,
    ).toContain('2 Mo');
  });

  it('une clé qui n’est pas un seul segment est refusée avant toute lecture', async () => {
    for (const cle of ['../autre/logo', 'a/b', '%2e%2e', '', 'x'.repeat(101), 'logo.png']) {
      const r = await refus(lireFichier(stockage, entreprise, cle, 'png'));
      expect(r.status, cle).toEqual(422);
      expect(r.corps.details[0]?.message, cle).toContain('Nom de fichier invalide');
    }
  });
});
