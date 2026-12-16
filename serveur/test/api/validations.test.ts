/**
 * `POST /v1/validations` (spec API § 6) : un fichier de facture jugé par les règles officielles, sans
 * rien émettre ni conserver, contre la pile locale et les jeux de règles de `pnpm validator:fetch`.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { embedFacturX } from 'facturx-sdk/pdf';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import {
  app,
  arreter,
  base,
  type Compte,
  creerCompte,
  demarrer,
  stockage,
} from '../routes/harnais.ts';
import { cleDe, profilComplet } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;

const golden = (nom: string) =>
  readFileSync(new URL(`../../../packages/facturx/test/golden/${nom}`, import.meta.url), 'utf8');

/** Envoie `corps` tel quel à `POST /v1/validations`, sous `type`. */
async function valider(
  cle: string,
  corps: string | Uint8Array | ArrayBuffer,
  type = 'application/xml',
  enTetes: Record<string, string> = {},
): Promise<{ r: Response; corps: Corps }> {
  const r = await app().request('/v1/validations', {
    method: 'POST',
    headers: { authorization: `Bearer ${cle}`, 'content-type': type, ...enTetes },
    body: corps,
  });
  return { r, corps: (await r.json()) as Corps };
}

/**
 * Un compte au profil complet, sans adresse électronique du vendeur (BT-34) : l'API pose son SIREN en
 * 0225, et le PDF émis passe BR-FR-13.
 */
/** Un PDF d'une page blanche qui porte `xml` en pièce jointe Factur-X. */
async function pdfAvecXml(xml: string): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.addPage();
  return await embedFacturX(await document.save(), { xml });
}

async function compteEtCle(): Promise<{ compte: Compte; cle: string }> {
  const compte = await creerCompte();
  await profilComplet(compte.entrepriseId);
  return { compte, cle: await cleDe(compte) };
}

/** Le PDF d'une facture émise par l'API, relu par `GET /v1/factures/{id}/pdf`. */
async function pdfEmis(cle: string): Promise<Uint8Array> {
  const emission = await app().request('/v1/factures', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cle}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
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
    }),
  });
  expect(emission.status).toBe(201);
  const { id } = (await emission.json()) as Corps;
  const pdf = await app().request(`/v1/factures/${id}/pdf`, {
    headers: { authorization: `Bearer ${cle}` },
  });
  expect(pdf.status).toBe(200);
  return new Uint8Array(await pdf.arrayBuffer());
}

describe('POST /v1/validations', () => {
  it('PDF Factur-X conforme : le PDF d’une facture émise par l’API', async () => {
    const { cle } = await compteEtCle();
    const { r, corps } = await valider(cle, await pdfEmis(cle), 'application/pdf');
    expect(r.status).toBe(200);
    expect(corps.format).toBe('facturx-pdf');
    expect(corps.profil).toBe('EN 16931');
    const juges = corps.controles.map((c: Corps) => c.juge);
    expect(juges).toEqual(
      expect.arrayContaining(['sdk', 'schematron-en16931', 'schematron-facturx']),
    );
    expect(
      corps.controles
        .flatMap((c: Corps) => c.anomalies)
        .filter((a: Corps) => a.gravite === 'erreur'),
    ).toEqual([]);
    expect(corps.valide).toBe(true);
    expect(corps.facture).toMatchObject({
      vendeur: 'Atelier Exemple SAS',
      acheteur: 'Atelier Durand SARL',
      total_ttc: '1440.00',
      devise: 'EUR',
    });
  });

  it('XML CII avec une erreur : BR-CO-15, gravité erreur, dans sa langue d’origine', async () => {
    const { cle } = await compteEtCle();
    const faux = golden('simple.xml').replace(
      '<ram:GrandTotalAmount>240.00</ram:GrandTotalAmount>',
      '<ram:GrandTotalAmount>242.00</ram:GrandTotalAmount>',
    );
    const { r, corps } = await valider(cle, faux, 'text/xml; charset=utf-8');
    expect(r.status).toBe(200);
    expect(corps.format).toBe('cii');
    expect(corps.valide).toBe(false);
    const cen = corps.controles.find((c: Corps) => c.juge === 'schematron-en16931');
    expect(cen.valide).toBe(false);
    expect(cen.anomalies).toContainEqual(
      expect.objectContaining({ regle: 'BR-CO-15', gravite: 'erreur' }),
    );
    const anomalie = cen.anomalies.find((a: Corps) => a.regle === 'BR-CO-15');
    expect(typeof anomalie.chemin).toBe('string');
    expect(anomalie.message).toMatch(/[A-Za-z]/);
    expect(corps.facture).toMatchObject({ numero: expect.any(String), total_ttc: '242.00' });
  });

  it('UBL : jugé par le SDK et le schematron EN 16931 UBL', async () => {
    const { cle } = await compteEtCle();
    const { r, corps } = await valider(cle, golden('ubl/simple.xml'));
    expect(r.status).toBe(200);
    expect(corps.format).toBe('ubl');
    expect(corps.profil).toBe('EN 16931');
    expect(corps.valide).toBe(true);
    expect(corps.controles.map((c: Corps) => c.juge)).toEqual(['sdk', 'schematron-en16931']);
    expect(corps.facture).toMatchObject({ numero: 'F-2026-0001', date: '2026-09-11' });
  });

  it('profil sans jeu de règles (MINIMUM) : 200, non valide, un contrôle « profil » l’explique', async () => {
    const { cle } = await compteEtCle();
    const minimum = golden('simple.xml').replace(
      '<ram:ID>urn:cen.eu:en16931:2017</ram:ID>',
      '<ram:ID>urn:factur-x.eu:1p0:minimum</ram:ID>',
    );
    expect(minimum).not.toBe(golden('simple.xml'));
    const { r, corps } = await valider(cle, minimum);
    expect(r.status).toBe(200);
    expect(corps).toMatchObject({ valide: false, format: 'cii', profil: 'MINIMUM' });
    expect(corps.controles).toEqual([
      {
        juge: 'profil',
        valide: false,
        anomalies: [
          {
            regle: 'PROFIL',
            gravite: 'erreur',
            chemin: null,
            message: expect.stringMatching(/^Profil MINIMUM non pris en charge : seuls EN 16931/),
          },
        ],
      },
    ]);
  });

  it('UBL hors EN 16931 : le contrôle « profil » cite son identifiant', async () => {
    const { cle } = await compteEtCle();
    const autre = golden('ubl/simple.xml').replace(
      '<cbc:CustomizationID>urn:cen.eu:en16931:2017</cbc:CustomizationID>',
      '<cbc:CustomizationID>urn:exemple:autre</cbc:CustomizationID>',
    );
    const { r, corps } = await valider(cle, autre);
    expect(r.status).toBe(200);
    expect(corps).toMatchObject({ valide: false, format: 'ubl', profil: null });
    expect(corps.controles[0].anomalies[0].message).toMatch(/^Profil urn:exemple:autre non pris/);
  });

  describe('fichiers piégés', () => {
    it('PDF dont le XML embarqué dépasse 2 Mio : 422 AUCUN_XML (TOO_LARGE à l’extraction)', async () => {
      const { cle } = await compteEtCle();
      const gros = golden('simple.xml').replace(
        '</rsm:CrossIndustryInvoice>',
        `<!--${' '.repeat(2 * 1024 * 1024)}--></rsm:CrossIndustryInvoice>`,
      );
      const pdf = await pdfAvecXml(gros);
      expect(pdf.length).toBeLessThan(1024 * 1024);
      const debut = Date.now();
      const { r, corps } = await valider(cle, pdf, 'application/pdf');
      expect(Date.now() - debut).toBeLessThan(2000);
      expect(r.status).toBe(422);
      expect(corps.code).toBe('AUCUN_XML');
      expect(corps.details.motif).toMatch(/xmlBytes/);
    });

    it('PDF dont le XML embarqué porte un DOCTYPE : 422 XML_ILLISIBLE', async () => {
      const { cle } = await compteEtCle();
      const piege = golden('simple.xml').replace(
        '<rsm:CrossIndustryInvoice',
        '<!DOCTYPE r [<!ENTITY e SYSTEM "file:///etc/passwd">]><rsm:CrossIndustryInvoice',
      );
      const { r, corps } = await valider(cle, await pdfAvecXml(piege), 'application/pdf');
      expect(r.status).toBe(422);
      expect(corps.code).toBe('XML_ILLISIBLE');
    });

    it('XML avec DOCTYPE et entité : 422 XML_ILLISIBLE en moins de 2 s', async () => {
      const { cle } = await compteEtCle();
      const piege =
        '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY e SYSTEM "file:///etc/passwd">' +
        '<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><r>&e;&b;</r>';
      for (const texte of [piege, piege.replace('DOCTYPE', 'DocType')]) {
        const debut = Date.now();
        const { r, corps } = await valider(cle, texte);
        expect(Date.now() - debut).toBeLessThan(2000);
        expect(r.status).toBe(422);
        expect(corps.code).toBe('XML_ILLISIBLE');
      }
    });

    it('XML mal formé : 422 XML_ILLISIBLE', async () => {
      const { cle } = await compteEtCle();
      const { r, corps } = await valider(cle, '<rsm:CrossIndustryInvoice');
      expect(r.status).toBe(422);
      expect(corps.code).toBe('XML_ILLISIBLE');
    });

    it('PDF tronqué : 422 AUCUN_XML', async () => {
      const { cle } = await compteEtCle();
      const pdf = await pdfEmis(cle);
      const { r, corps } = await valider(cle, pdf.slice(0, 600), 'application/pdf');
      expect(r.status).toBe(422);
      expect(corps.code).toBe('AUCUN_XML');
    });

    it('PDF sans pièce jointe : 422 AUCUN_XML', async () => {
      const { cle } = await compteEtCle();
      const document = await PDFDocument.create();
      document.addPage();
      const { r, corps } = await valider(cle, await document.save(), 'application/pdf');
      expect(r.status).toBe(422);
      expect(corps.code).toBe('AUCUN_XML');
    });

    it('<foo/> : 422 FORMAT_INCONNU', async () => {
      const { cle } = await compteEtCle();
      const { r, corps } = await valider(cle, '<?xml version="1.0"?><foo/>');
      expect(r.status).toBe(422);
      expect(corps.code).toBe('FORMAT_INCONNU');
    });
  });

  it('Content-Type: text/plain : 415 TYPE', async () => {
    const { cle } = await compteEtCle();
    const { r, corps } = await valider(cle, golden('simple.xml'), 'text/plain');
    expect(r.status).toBe(415);
    expect(corps.code).toBe('TYPE');
  });

  it('PDF de 10 Mio + 1 octet : 413 TAILLE, annoncé ou envoyé par morceaux', async () => {
    const { cle } = await compteEtCle();
    const octets = new Uint8Array(10 * 1024 * 1024 + 1).fill(0x20);
    const annonce = await valider(cle, octets, 'application/pdf');
    expect(annonce.r.status).toBe(413);
    expect(annonce.corps.code).toBe('TAILLE');

    const flux = new ReadableStream<Uint8Array>({
      start(controleur) {
        for (let i = 0; i < 11; i++) controleur.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
        controleur.close();
      },
    });
    const r = await app().request('/v1/validations', {
      method: 'POST',
      headers: { authorization: `Bearer ${cle}`, 'content-type': 'application/pdf' },
      body: flux,
      duplex: 'half',
    } as RequestInit);
    expect(r.status).toBe(413);
    expect(((await r.json()) as Corps).code).toBe('TAILLE');
  });

  it('quota : la 100ᵉ passe, la 101ᵉ est refusée ; une clé test décompte le même quota', async () => {
    const { compte, cle } = await compteEtCle();
    const test = await cleDe(compte, 'test');
    const mois = `${aujourdhuiParis(new Date()).slice(0, 7)}-01`;
    await base(
      (q) => q`
        insert into compteurs_validations (entreprise_id, periode_debut, nombre)
        values (${compte.entrepriseId}, ${mois}, 98)`,
    );
    const xml = golden('simple.xml');
    expect((await valider(cle, xml)).r.status).toBe(200);
    // La 100ᵉ, par la clé test : le même compteur.
    expect((await valider(test, xml)).r.status).toBe(200);
    const refus = await valider(cle, xml);
    expect(refus.r.status).toBe(402);
    expect(refus.corps).toMatchObject({
      code: 'QUOTA_VALIDATIONS',
      details: { quota: 100, consommees: 100 },
    });
    const refusTest = await valider(test, xml);
    expect(refusTest.r.status).toBe(402);
    const [ligne] = await base(
      (q) => q`
        select nombre from compteurs_validations
         where entreprise_id = ${compte.entrepriseId} and periode_debut = ${mois}`,
    );
    expect(ligne?.nombre).toBe(100);
  });

  it('un fichier illisible consomme une validation', async () => {
    const { compte, cle } = await compteEtCle();
    expect((await valider(cle, '<foo/>')).r.status).toBe(422);
    const [ligne] = await base(
      (q) =>
        q`select nombre from compteurs_validations where entreprise_id = ${compte.entrepriseId}`,
    );
    expect(ligne?.nombre).toBe(1);
  });

  it('rien n’est conservé : ni ligne hors compteurs, ni objet stocké, ni contenu journalisé', async () => {
    const { cle } = await compteEtCle();
    const pdf = await pdfEmis(cle);
    const compter = () =>
      base(
        (q) => q<{ table: string; n: number }[]>`
          select table_schema || '.' || table_name as table,
                 (xpath('/row/n/text()', query_to_xml(
                   format('select count(*) as n from %I.%I', table_schema, table_name),
                   false, true, '')))[1]::text::int as n
            from information_schema.tables
           where table_type = 'BASE TABLE'
             and table_schema not in ('pg_catalog', 'information_schema')
             and table_name not in ('compteurs_validations', 'limites_api')
           order by 1`,
      );
    const objets = async () => {
      const chemins: string[] = [];
      for (const bucket of ['factures', 'fichiers'] as const) {
        for await (const o of stockage().lister(bucket, '')) chemins.push(`${bucket}/${o.chemin}`);
      }
      return chemins.sort();
    };
    const avant = { lignes: await compter(), objets: await objets() };
    const journal = vi.spyOn(console, 'log');
    try {
      const { r, corps } = await valider(cle, pdf, 'application/pdf', {
        'x-nom-de-fichier': 'secret.pdf',
      });
      expect(r.status).toBe(200);
      expect(corps.valide).toBe(true);
      const lignes = journal.mock.calls.map((appel) => String(appel[0]));
      const ligne = lignes.find((l) => l.includes('"validation"'));
      expect(JSON.parse(ligne as string)).toEqual({
        validation: {
          taille: pdf.length,
          format: 'facturx-pdf',
          valide: true,
          duree_ms: expect.any(Number),
        },
      });
      expect(lignes.join('\n')).not.toMatch(/Atelier|secret|1440/);
    } finally {
      journal.mockRestore();
    }
    expect(await compter()).toEqual(avant.lignes);
    expect(await objets()).toEqual(avant.objets);
  });
});
