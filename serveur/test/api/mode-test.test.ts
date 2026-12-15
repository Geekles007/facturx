/**
 * `POST /v1/factures` avec une clé test (spec API § 6) : mêmes contrôles que l'émission live, PDF
 * « SPÉCIMEN — sans valeur », et rien d'écrit en base, contre la pile locale.
 */
import { randomUUID } from 'node:crypto';
import { extractInvoice } from 'facturx-sdk/pdf';
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  type PDFRef,
} from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { decaler } from '../aide.ts';
import { arreter, base, type Compte, creerCompte, demarrer } from '../routes/harnais.ts';
import { appelerApi, cleDe, profilComplet } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;

const aujourdhui = () => aujourdhuiParis(new Date());

/** Le corps d'exemple du § 6, daté d'aujourd'hui (Paris). */
const exemple = (surcharge: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'facture',
  date: aujourdhui(),
  devise: 'EUR',
  nature: 'services',
  langue: 'fr',
  client: {
    nom: 'Atelier Durand SARL',
    siren: '732829320',
    tva: 'FR44732829320',
    adresse: { ligne1: '12 rue des Lilas', code_postal: '69003', ville: 'Lyon', pays: 'FR' },
  },
  lignes: [
    {
      libelle: 'Développement site vitrine',
      quantite: '1',
      unite: 'forfait',
      prix_unitaire_ht: '1200.00',
      tva: '20',
    },
  ],
  ...surcharge,
});

async function compteEtCles(): Promise<{ compte: Compte; test: string; live: string }> {
  const compte = await creerCompte();
  await profilComplet(compte.entrepriseId);
  return { compte, test: await cleDe(compte, 'test'), live: await cleDe(compte, 'live') };
}

async function emettreTest(
  cle: string,
  corps: unknown = exemple(),
  enTetes: Record<string, string> = {},
): Promise<{ status: number; corps: Corps; retryApres: string | null }> {
  const r = await appelerApi('POST', '/v1/factures', cle, corps, enTetes);
  return {
    status: r.status,
    corps: (await r.json()) as Corps,
    retryApres: r.headers.get('retry-after'),
  };
}

/** Le nombre de lignes écrites pour l'entreprise, et la numérotation. */
async function ecritures(entrepriseId: string) {
  const [l] = await base(
    (q) => q<{ factures: string; clients: string; paiements: string; prochain: number }[]>`
      select (select count(*) from factures where entreprise_id = ${entrepriseId}) as factures,
             (select count(*) from clients where entreprise_id = ${entrepriseId}) as clients,
             (select count(*) from paiements where entreprise_id = ${entrepriseId}) as paiements,
             (select prochain from numerotation where entreprise_id = ${entrepriseId}) as prochain`,
  );
  return l;
}

/**
 * Le texte que montrent les pages d'un PDF : le rendu écrit ses chaînes en glyphes (hexadécimal) dans
 * une police embarquée ; chaque police porte sa table `ToUnicode`, qui les rend en texte. Aucun
 * extracteur de texte n'est une dépendance du dépôt : on lit donc les flux de contenu et les tables.
 */
async function texteDuPdf(octets: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(octets);
  const flux = (o: unknown): string => {
    const s = doc.context.lookup(o as PDFRef);
    return s instanceof PDFRawStream
      ? Buffer.from(decodePDFRawStream(s).decode()).toString('latin1')
      : '';
  };
  // Les tables glyphe -> Unicode de toutes les polices du document.
  const tables: Map<string, string>[] = [];
  for (const [, objet] of doc.context.enumerateIndirectObjects()) {
    if (!(objet instanceof PDFDict)) continue;
    const ref = objet.get(PDFName.of('ToUnicode'));
    if (!ref) continue;
    const table = new Map<string, string>();
    const cmap = flux(ref);
    // pdf-lib écrit des paires `<glyphe> <Unicode>` (bfchar).
    for (const [, g, u] of cmap.matchAll(/<([0-9a-f]{4})>\s*<([0-9a-f]{4})>/gi)) {
      table.set((g as string).toLowerCase(), String.fromCodePoint(parseInt(u as string, 16)));
    }
    tables.push(table);
  }
  let texte = '';
  for (const page of doc.getPages()) {
    const contenu = page.node.Contents();
    const refs = contenu instanceof PDFArray ? contenu.asArray() : contenu ? [contenu] : [];
    for (const r of refs) {
      for (const [, hex] of flux(r).matchAll(/<([0-9a-f]+)>/gi)) {
        for (const t of tables) {
          let s = '';
          for (let i = 0; i + 4 <= (hex as string).length; i += 4) {
            s += t.get((hex as string).slice(i, i + 4).toLowerCase()) ?? '';
          }
          texte += `${s}\n`;
        }
      }
    }
  }
  return texte;
}

describe('POST /v1/factures : mode test', () => {
  it('rien n’est écrit : 201, numéro TEST, PDF en base64', async () => {
    const { compte, test } = await compteEtCles();
    const avant = await ecritures(compte.entrepriseId);
    const { status, corps } = await emettreTest(
      test,
      exemple({ paiement: { date: aujourdhui(), moyen: 'virement' } }),
    );
    expect(status).toBe(201);
    expect(corps).toMatchObject({
      type: 'facture',
      mode: 'test',
      total_ht: '1200.00',
      total_tva: '240.00',
      total_ttc: '1440.00',
    });
    expect(corps.numero).toMatch(/^TEST-\d{8}-[0-9A-Z]{6}$/);
    expect(corps.numero.slice(5, 13)).toBe(aujourdhui().replaceAll('-', ''));
    expect(typeof corps.id).toBe('string');
    expect(typeof corps.pdf.base64).toBe('string');
    expect(corps.pdf.url).toBeUndefined();
    expect(await ecritures(compte.entrepriseId)).toEqual(avant);
    const octets = Buffer.from(corps.pdf.base64, 'base64');
    expect(octets.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('le PDF est marqué SPÉCIMEN et porte factur-x.xml', async () => {
    const { test } = await compteEtCles();
    const { corps } = await emettreTest(test);
    const octets = new Uint8Array(Buffer.from(corps.pdf.base64, 'base64'));
    expect(Buffer.from(octets).toString('latin1')).toContain('factur-x.xml');
    expect(await texteDuPdf(octets)).toContain('SPÉCIMEN');
    expect((await extractInvoice(octets))?.invoice.id).toBe(corps.numero);
  });

  it('mêmes contrôles : date future 409, facture invalide 422, SIREN vide 403', async () => {
    const { test, live } = await compteEtCles();
    const futur = await emettreTest(test, exemple({ date: decaler(aujourdhui(), 1) }));
    expect(futur.status).toBe(409);
    expect(futur.corps.code).toBe('DATE');

    // Une facture live fixe la borne basse : une date antérieure est refusée aussi en test.
    const r = await appelerApi('POST', '/v1/factures', live, exemple(), {
      'idempotency-key': randomUUID(),
    });
    expect(r.status).toBe(201);
    const ancien = await emettreTest(test, exemple({ date: decaler(aujourdhui(), -1) }));
    expect(ancien.status).toBe(409);
    expect(ancien.corps.details.min).toBe(aujourdhui());

    const invalide = await emettreTest(
      test,
      exemple({
        client: {
          nom: 'Kunde GmbH',
          adresse: { ligne1: 'Hauptstraße 1', code_postal: '10115', ville: 'Berlin', pays: 'DE' },
        },
        lignes: [
          {
            libelle: 'Machine',
            quantite: '1',
            prix_unitaire_ht: '100.00',
            tva: { categorie: 'K', motif: 'Livraison intracommunautaire' },
          },
        ],
      }),
    );
    expect(invalide.status).toBe(422);
    expect(invalide.corps.code).toBe('ANOMALIES');
    expect(invalide.corps.anomalies.length).toBeGreaterThan(0);

    const sansProfil = await creerCompte();
    const cle = await cleDe(sansProfil, 'test');
    const refus = await emettreTest(cle);
    expect(refus.status).toBe(403);
    expect(refus.corps.code).toBe('PROFIL');
  });

  it('avoir : 422 ORIGINE sur un numéro inconnu', async () => {
    const { test } = await compteEtCles();
    const r = await emettreTest(test, exemple({ type: 'avoir', facture_origine: 'INCONNUE-1' }));
    expect(r.status).toBe(422);
    expect(r.corps.code).toBe('ORIGINE');
  });

  it('hors quota : 11 émissions test en Découverte passent toutes', async () => {
    const { test } = await compteEtCles();
    for (let i = 0; i < 11; i++) expect((await emettreTest(test)).status).toBe(201);
  });

  it('Idempotency-Key facultative, et sans effet', async () => {
    const { compte, test } = await compteEtCles();
    const cle = randomUUID();
    const a = await emettreTest(test, exemple(), { 'idempotency-key': cle });
    const b = await emettreTest(test, exemple(), { 'idempotency-key': cle });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.corps.id).not.toBe(b.corps.id);
    const trop = await emettreTest(test, exemple(), { 'idempotency-key': 'a'.repeat(256) });
    expect(trop.status).toBe(400);
    expect(trop.corps.champ).toBe('Idempotency-Key');
    expect((await ecritures(compte.entrepriseId))?.factures).toBe('0');
  });

  it('101e émission test du jour : 429 LIMITE avec Retry-After', async () => {
    const { test } = await compteEtCles();
    expect((await emettreTest(test)).status).toBe(201);
    await base(
      (q) => q`
        update limites_api set nombre = 100
         where fenetre = 'test_jour'
           and cle_id = (select id from cles_api where prefixe = ${test.slice(0, 12)})`,
    );
    const r = await emettreTest(test);
    expect(r.status).toBe(429);
    expect(r.corps.code).toBe('LIMITE');
    expect(Number(r.retryApres)).toBeGreaterThanOrEqual(1);
  });
});
