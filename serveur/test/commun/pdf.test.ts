// Le PDF Factur-X (`src/commun/pdf.ts`) : polices du Studio lues dans `serveur/polices/`, logo et
// police importée lus par `Stockage`, ce que l'utilisateur peut corriger rendu en 422.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extractFacturX } from 'facturx-sdk/pdf';
import { PDFDocument, PDFName } from 'pdf-lib';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { lireApparence, produirePdf } from '../../src/commun/pdf.ts';
import { apparenceDeTest, factureDeTest, nettoyerStockages, stockageDeTest } from '../aide.ts';
import { pngDe } from './images.ts';

// Les rendus PDF (pdf-lib, polices embarquées) prennent quelques secondes sur une machine chargée
// (la CI, deux cœurs, les fichiers en parallèle) : 5 s y ont déjà manqué. Ce fichier seulement.
vi.setConfig({ testTimeout: 30_000 });

const stockage = stockageDeTest();
const entreprise = randomUUID();
afterAll(nettoyerStockages);

const apparence = (surcharge: Record<string, unknown> = {}) =>
  lireApparence({ ...apparenceDeTest(), ...surcharge });

/** Le PNG 1 × 1 que pdf-lib sait décoder. */
const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);

async function refus(promesse: Promise<unknown>) {
  try {
    await promesse;
  } catch (e) {
    if (e instanceof Response) {
      return {
        status: e.status,
        corps: (await e.json()) as { code: string; details: { code: string; path: string }[] },
      };
    }
    throw e;
  }
  throw new Error('aucun refus');
}

describe('produirePdf', () => {
  it('un PDF Factur-X : page rendue, XML CII embarqué, intention de sortie sRGB', async () => {
    const facture = factureDeTest();
    const pdf = await produirePdf(facture, apparence(), entreprise, stockage);
    expect(Buffer.from(pdf.slice(0, 5)).toString()).toEqual('%PDF-');
    const lu = await PDFDocument.load(pdf);
    expect(lu.getPageCount()).toBeGreaterThan(0);
    // Le XML embarqué est celui de la facture.
    const extrait = await extractFacturX(pdf);
    expect(extrait?.xml).toContain(facture.id);
    // L'intention de sortie sRGB (PDF/A-3) est posée.
    expect(lu.catalog.has(PDFName.of('OutputIntents'))).toBe(true);
  });

  it('chaque famille du Studio se rend, et une famille inconnue retombe sur Geist', async () => {
    for (const font of [
      'geist',
      'inter',
      'plex',
      'dmsans',
      'sourceserif',
      'baskerville',
      'inconnue',
    ]) {
      const pdf = await produirePdf(factureDeTest(), apparence({ font }), entreprise, stockage);
      expect(pdf.byteLength, font).toBeGreaterThan(1000);
    }
  });

  it('un logo du bucket fichiers est embarqué ; absent, 422 ANOMALIES sans rendu', async () => {
    await stockage.deposer('fichiers', `${entreprise}/logo-1`, PNG_1X1, 'image/png', {
      remplacer: true,
    });
    const logo = { key: 'logo-1', type: 'png', position: 'left', height: 40 };
    const avec = await produirePdf(factureDeTest(), apparence({ logo }), entreprise, stockage);
    const sans = await produirePdf(factureDeTest(), apparence(), entreprise, stockage);
    expect(avec.byteLength).toBeGreaterThan(sans.byteLength);

    const absent = await refus(
      produirePdf(
        factureDeTest(),
        apparence({ logo: { ...logo, key: 'logo-absent' } }),
        entreprise,
        stockage,
      ),
    );
    expect(absent.status).toEqual(422);
    expect(absent.corps.details[0]).toMatchObject({ code: 'FICHIER', path: 'appearance.logo' });
  });

  it('un logo qui n’est pas lisible par le rendu : 422, appearance.logo', async () => {
    await stockage.deposer('fichiers', `${entreprise}/logo-casse`, pngDe(10, 10), 'image/png', {
      remplacer: true,
    });
    const r = await refus(
      produirePdf(
        factureDeTest(),
        apparence({ logo: { key: 'logo-casse', type: 'png', position: 'left', height: 40 } }),
        entreprise,
        stockage,
      ),
    );
    expect(r.status).toEqual(422);
    expect(r.corps.details[0]?.path).toEqual('appearance.logo');
  });

  it('une police importée du bucket fichiers sert au rendu, la régulière aux deux graisses', async () => {
    const ttf = await readFile(new URL('../../polices/inter-regular.ttf', import.meta.url));
    await stockage.deposer('fichiers', `${entreprise}/font-1`, new Uint8Array(ttf), 'font/ttf', {
      remplacer: true,
    });
    const pdf = await produirePdf(
      factureDeTest(),
      apparence({ font: 'custom', customFont: { regularKey: 'font-1' } }),
      entreprise,
      stockage,
    );
    expect(pdf.byteLength).toBeGreaterThan(1000);
  });
});

describe('lireApparence', () => {
  it('une apparence valide est rendue, logo et police sans valeur à undefined', () => {
    const a = lireApparence(apparenceDeTest());
    expect(a.font).toEqual('geist');
    expect(a.logo).toEqual(undefined);
    expect(a.customFont).toEqual(undefined);
  });

  it('les formes illisibles : 422 ANOMALIES, CORPS, sous appearance.<champ>', async () => {
    const cas: [unknown, string][] = [
      [null, 'appearance'],
      [{ ...apparenceDeTest(), template: 3 }, 'appearance.template'],
      [{ ...apparenceDeTest(), style: 'x' }, 'appearance.style'],
      [{ ...apparenceDeTest(), language: 'de' }, 'appearance.language'],
      [{ ...apparenceDeTest(), logo: { key: 'a', type: 'gif' } }, 'appearance.logo.type'],
      [{ ...apparenceDeTest(), customFont: { regularKey: 1 } }, 'appearance.customFont'],
      [
        { ...apparenceDeTest(), customFont: { regularKey: 'a', boldKey: 2 } },
        'appearance.customFont.boldKey',
      ],
    ];
    for (const [valeur, path] of cas) {
      const r = await refus(Promise.resolve().then(() => lireApparence(valeur)));
      expect(r.status, path).toEqual(422);
      expect(r.corps.code).toEqual('ANOMALIES');
      expect(r.corps.details[0]).toMatchObject({ code: 'CORPS', path });
    }
  });
});
