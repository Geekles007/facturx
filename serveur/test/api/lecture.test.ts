/**
 * `GET /v1/factures`, `/{id}` et `/{id}/pdf` (spec API § 6) : relecture d'une facture émise par l'API,
 * octets du PDF, liste paginée de 100, cloisonnement des entreprises et clé `test`.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { ecrireFacture } from '../routes/donnees/aide.ts';
import {
  app,
  arreter,
  base,
  type Compte,
  creerCompte,
  demarrer,
  telecharger,
} from '../routes/harnais.ts';
import { appelerApi, cleDe, profilComplet } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;

const corpsEmission = () => ({
  type: 'facture',
  date: aujourdhuiParis(new Date()),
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
});

async function compteEtCle(): Promise<{ compte: Compte; cle: string }> {
  const compte = await creerCompte();
  await profilComplet(compte.entrepriseId);
  return { compte, cle: await cleDe(compte) };
}

/** Émet une facture par l'API ; rend sa réponse. */
async function emettre(cle: string): Promise<Corps> {
  const r = await appelerApi('POST', '/v1/factures', cle, corpsEmission(), {
    'idempotency-key': randomUUID(),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as Corps;
}

const lire = async (chemin: string, cle: string | null) => {
  const r = await appelerApi('GET', chemin, cle);
  return { r, corps: (await r.json()) as Corps };
};

describe('GET /v1/factures/{id}', () => {
  it('lecture : une facture émise par l’API, relue, a les mêmes montants et est à payer', async () => {
    const { cle } = await compteEtCle();
    const emise = await emettre(cle);
    const { r, corps } = await lire(`/v1/factures/${emise.id}`, cle);
    expect(r.status).toBe(200);
    for (const champ of ['id', 'numero', 'type', 'date', 'total_ht', 'total_tva', 'total_ttc']) {
      expect(corps[champ]).toBe(emise[champ]);
    }
    expect(corps.net_a_payer).toBe(emise.net_a_payer);
    expect(corps.mode).toBe('live');
    expect(corps.paiement).toEqual({ statut: 'a_payer', reste_du: emise.net_a_payer });
    expect(corps.pdf.url).toMatch(/^https?:\/\//);
    expect(Date.parse(corps.pdf.expire_le)).toBeGreaterThan(Date.now() + 3500 * 1000);
  });

  it('autre entreprise : 404 INTROUVABLE, comme un id inexistant ou qui n’est pas un UUID', async () => {
    const a = await compteEtCle();
    const b = await compteEtCle();
    const chezB = await ecrireFacture(b.compte);
    const inconnu = await lire(`/v1/factures/${randomUUID()}`, a.cle);
    const autre = await lire(`/v1/factures/${chezB}`, a.cle);
    const illisible = await lire('/v1/factures/pas-un-uuid', a.cle);
    for (const x of [inconnu, autre, illisible]) {
      expect(x.r.status).toBe(404);
      expect(x.corps.code).toBe('INTROUVABLE');
    }
    expect(autre.corps).toEqual(inconnu.corps);
    expect(illisible.corps).toEqual(inconnu.corps);
    const pdf = await appelerApi('GET', `/v1/factures/${chezB}/pdf`, a.cle);
    expect(pdf.status).toBe(404);
  });

  it('clé test : liste vide et 404 sur une facture live', async () => {
    const { compte } = await compteEtCle();
    const id = await ecrireFacture(compte);
    const cleTest = await cleDe(compte, 'test');
    const liste = await lire('/v1/factures', cleTest);
    expect(liste.r.status).toBe(200);
    expect(liste.corps).toEqual({ factures: [], suivant: null });
    expect((await lire(`/v1/factures/${id}`, cleTest)).r.status).toBe(404);
    expect((await appelerApi('GET', `/v1/factures/${id}/pdf`, cleTest)).status).toBe(404);
  });
});

describe('GET /v1/factures/{id}/pdf', () => {
  it('PDF : 200, application/pdf, les octets du dépôt', async () => {
    const { cle } = await compteEtCle();
    const emise = await emettre(cle);
    const r = await appelerApi('GET', `/v1/factures/${emise.id}/pdf`, cle);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/pdf');
    expect(r.headers.get('content-disposition')).toBe(
      `attachment; filename="${emise.numero}.pdf"; filename*=UTF-8''${encodeURIComponent(emise.numero)}.pdf`,
    );
    const octets = new Uint8Array(await r.arrayBuffer());
    const [ligne] = await base(
      (q) => q<{ pdf_chemin: string }[]>`select pdf_chemin from factures where id = ${emise.id}`,
    );
    const depose = await telecharger('factures', ligne?.pdf_chemin ?? '');
    expect(Buffer.from(octets).equals(Buffer.from(depose))).toBe(true);
    expect(new TextDecoder().decode(octets.slice(0, 5))).toBe('%PDF-');
  });

  it('numéro hors Latin-1 (« € », « ŝ ») : 200, nom de secours ASCII et nom UTF-8', async () => {
    const { cle } = await compteEtCle();
    const emise = await emettre(cle);
    // Un numéro que l'API n'attribue pas (BR-FR-02), mais qu'une facture plus ancienne peut porter.
    const numero = 'F€-ŝ "1"\\';
    await base((q) =>
      q.begin(async (tx) => {
        await tx`select set_config('facturx.purge', 'on', true)`;
        await tx`update factures set numero = ${numero} where id = ${emise.id}`;
      }),
    );
    const r = await appelerApi('GET', `/v1/factures/${emise.id}/pdf`, cle);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toBe(
      `attachment; filename="F_-_ _1__.pdf"; filename*=UTF-8''${encodeURIComponent(numero)}.pdf`,
    );
  });
});

describe('GET /v1/factures', () => {
  it('liste paginée : 100 puis 50, suivant nul à la fin, filtres de dates, dates mal formées', async () => {
    const compte = await creerCompte();
    await profilComplet(compte.entrepriseId);
    const cle = await cleDe(compte);
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) {
      // 150 factures sur 150 jours consécutifs depuis le 2025-01-01, numéro croissant avec la date.
      const jour = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
      ids.push(
        await ecrireFacture(compte, {
          numero: `L-${String(i).padStart(3, '0')}`,
          emission: jour,
          source: i % 3 === 0 ? 'importee' : i % 3 === 1 ? 'api' : 'emise',
        }),
      );
    }
    const p1 = await lire('/v1/factures', cle);
    expect(p1.r.status).toBe(200);
    expect(p1.corps.factures).toHaveLength(100);
    expect(typeof p1.corps.suivant).toBe('string');
    expect(p1.corps.factures[0].numero).toBe('L-149');
    expect(p1.corps.factures[0].pdf).toBeUndefined();
    expect(p1.corps.factures[0].paiement.statut).toBeDefined();
    const p2 = await lire(`/v1/factures?curseur=${p1.corps.suivant}`, cle);
    expect(p2.corps.factures).toHaveLength(50);
    expect(p2.corps.suivant).toBeNull();
    const vus = [...p1.corps.factures, ...p2.corps.factures].map((f: Corps) => f.id);
    expect(new Set(vus).size).toBe(150);
    expect(p2.corps.factures.at(-1).numero).toBe('L-000');

    const filtre = await lire('/v1/factures?depuis=2025-01-11&jusqu_a=2025-01-20', cle);
    expect(filtre.corps.factures.map((f: Corps) => f.numero)).toEqual([
      'L-019',
      'L-018',
      'L-017',
      'L-016',
      'L-015',
      'L-014',
      'L-013',
      'L-012',
      'L-011',
      'L-010',
    ]);
    expect(filtre.corps.suivant).toBeNull();

    for (const [requete, champ] of [
      ['depuis=2025-13-01', 'depuis'],
      ['jusqu_a=hier', 'jusqu_a'],
      ['curseur=%%%', 'curseur'],
      [`curseur=${Buffer.from('[1]').toString('base64url')}`, 'curseur'],
    ] as const) {
      const x = await lire(`/v1/factures?${requete}`, cle);
      expect(x.r.status).toBe(400);
      expect(x.corps.code).toBe('CORPS');
      expect(x.corps.champ).toBe(champ);
    }
  });

  it('ne rend que les factures de l’entreprise de la clé', async () => {
    const a = await compteEtCle();
    const b = await compteEtCle();
    await ecrireFacture(b.compte);
    const idA = await ecrireFacture(a.compte);
    const { corps } = await lire('/v1/factures', a.cle);
    expect(corps.factures.map((f: Corps) => f.id)).toEqual([idA]);
  });
});

void app;
