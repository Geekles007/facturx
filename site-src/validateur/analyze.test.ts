import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type AnalyzeDeps,
  analyze,
  type FailedAssert,
  looksLikePdf,
  type SchematronId,
  severityOf,
  simplifyLocation,
} from './analyze.js';

const golden = (name: string) =>
  readFileSync(new URL(`../../packages/facturx/test/golden/${name}.xml`, import.meta.url), 'utf8');

const bytesOf = (text: string) => new TextEncoder().encode(text);

/** Dépendances neutres : aucun PDF, aucun schematron en échec. */
const deps = (overrides: Partial<AnalyzeDeps> = {}): AnalyzeDeps => ({
  extractPdf: async () => undefined,
  runSchematron: async () => [],
  ...overrides,
});

const failures =
  (byJudge: Partial<Record<SchematronId, FailedAssert[]>>) =>
  async (id: SchematronId): Promise<FailedAssert[]> =>
    byJudge[id] ?? [];

describe('détection du type de fichier', () => {
  it('reconnaît un PDF à sa signature, pas à son extension', () => {
    expect(looksLikePdf(bytesOf('%PDF-1.7\n…'))).toBe(true);
    expect(looksLikePdf(bytesOf('<?xml version="1.0"?>'))).toBe(false);
    expect(looksLikePdf(new Uint8Array([0x25, 0x50]))).toBe(false);
  });
});

describe('analyse d’un XML CII', () => {
  it('rend un verdict conforme quand les quatre juges se taisent', async () => {
    const report = await analyze(
      { filename: 'simple.xml', bytes: bytesOf(golden('simple')) },
      deps(),
    );
    expect(report.error).toBeUndefined();
    expect(report.source).toMatchObject({ kind: 'xml', filename: 'simple.xml' });
    expect(report.document.guidelineId).toBe('urn:cen.eu:en16931:2017');
    expect(report.document.businessProcessId).toBe('S1');
    expect(report.judges.map((j) => j.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(report.ok).toBe(true);
  });

  it('signale les anomalies du SDK avec leur code et le chemin du champ', async () => {
    const broken = golden('simple').replace(
      '<ram:GrandTotalAmount>240.00</ram:GrandTotalAmount>',
      '<ram:GrandTotalAmount>242.00</ram:GrandTotalAmount>',
    );
    const report = await analyze({ filename: 'faux.xml', bytes: bytesOf(broken) }, deps());
    const sdk = report.judges[0];
    expect(sdk?.status).toBe('failed');
    expect(sdk?.findings).toContainEqual(
      expect.objectContaining({ code: 'BR-CO-15', path: 'totals.taxInclusiveAmount' }),
    );
    expect(report.ok).toBe(false);
  });

  it('refuse un document ni CII ni UBL, sans lancer les juges', async () => {
    const report = await analyze(
      { filename: 'autre.xml', bytes: bytesOf('<?xml version="1.0"?><foo/>') },
      deps(),
    );
    expect(report.error?.code).toBe('UNKNOWN_FORMAT');
    expect(report.judges).toHaveLength(0);
    expect(report.ok).toBe(false);
  });
});

describe('analyse d’un XML UBL', () => {
  const ubl = readFileSync(
    new URL('../../packages/facturx/test/golden/ubl/simple.xml', import.meta.url),
    'utf8',
  );

  it('reconnaît l’UBL : le SDK et le schematron CEN UBL, les juges Factur-X hors de propos', async () => {
    const ran: SchematronId[] = [];
    const report = await analyze(
      { filename: 'facture.xml', bytes: bytesOf(ubl) },
      deps({
        runSchematron: async (id) => {
          ran.push(id);
          return [];
        },
      }),
    );
    expect(report.error).toBeUndefined();
    expect(report.source.kind).toBe('ubl');
    expect(report.document.guidelineId).toBe('urn:cen.eu:en16931:2017');
    expect(report.profile?.id).toBe('en16931');
    expect(ran).toEqual(['cen-ubl']);
    const statut = Object.fromEntries(report.judges.map((j) => [j.id, j.status]));
    expect(statut).toMatchObject({ sdk: 'ok', 'cen-ubl': 'ok', facturx: 'na' });
    expect(report.ok).toBe(true);
  });

  it('le SDK juge l’UBL : un total faux est une anomalie', async () => {
    const faux = ubl.replace(
      /<cbc:TaxInclusiveAmount currencyID="EUR">([\d.]+)<\/cbc:TaxInclusiveAmount>/,
      '<cbc:TaxInclusiveAmount currencyID="EUR">1.00</cbc:TaxInclusiveAmount>',
    );
    expect(faux).not.toBe(ubl);
    const report = await analyze({ filename: 'faux.xml', bytes: bytesOf(faux) }, deps());
    const sdk = report.judges.find((j) => j.id === 'sdk');
    expect(sdk?.status).toBe('failed');
    expect(sdk?.findings.map((f) => f.code)).toContain('BR-CO-15');
    expect(report.ok).toBe(false);
  });

  it('une spécification UBL hors EN 16931 n’est pas jugée', async () => {
    const autre = ubl.replace(
      '<cbc:CustomizationID>urn:cen.eu:en16931:2017</cbc:CustomizationID>',
      '<cbc:CustomizationID>urn:exemple:autre</cbc:CustomizationID>',
    );
    const report = await analyze({ filename: 'autre.xml', bytes: bytesOf(autre) }, deps());
    expect(report.unsupportedProfile).toBe(true);
    expect(report.judges).toHaveLength(0);
  });
});

describe('analyse d’un PDF', () => {
  it('lit le XML embarqué et retient le nom de la pièce jointe', async () => {
    const report = await analyze(
      { filename: 'facture.pdf', bytes: bytesOf('%PDF-1.7 …') },
      deps({
        extractPdf: async () => ({
          xml: golden('simple'),
          filename: 'factur-x.xml',
          conformanceLevel: 'EN 16931',
        }),
      }),
    );
    expect(report.source.kind).toBe('pdf');
    expect(report.document.attachmentName).toBe('factur-x.xml');
    expect(report.document.conformanceLevel).toBe('EN 16931');
    expect(report.ok).toBe(true);
  });

  it('explique qu’un PDF ordinaire ne contient pas de facture', async () => {
    const report = await analyze({ filename: 'scan.pdf', bytes: bytesOf('%PDF-1.4 …') }, deps());
    expect(report.error?.code).toBe('NO_FACTURX');
  });

  it('remonte une erreur typée du moteur PDF', async () => {
    const report = await analyze(
      { filename: 'casse.pdf', bytes: bytesOf('%PDF-1.4 …') },
      deps({
        extractPdf: async () => {
          throw Object.assign(new Error('Structure PDF inattendue'), { code: 'INVALID_PDF' });
        },
      }),
    );
    expect(report.error).toMatchObject({ code: 'INVALID_PDF' });
  });
});

describe('sévérité et tolérances', () => {
  const assert450 = (flag: string): FailedAssert => ({
    id: 'CII-SR-450',
    flag,
    text: 'Only one buyer identifier should be present',
  });

  it('tolère les trois avertissements documentés, jamais un fatal', () => {
    expect(severityOf(assert450('warning'))).toBe('tolerated');
    expect(severityOf(assert450('fatal'))).toBe('fatal');
    expect(severityOf({ id: 'BR-CO-15', flag: 'fatal', text: '' })).toBe('fatal');
    expect(severityOf({ id: 'BR-FR-12', flag: 'warning', text: '' })).toBe('warning');
  });

  it('laisse un juge conforme quand il ne reste que des tolérances, avec leur raison', async () => {
    const report = await analyze(
      { filename: 'simple.xml', bytes: bytesOf(golden('simple')) },
      deps({ runSchematron: failures({ cen: [assert450('warning')] }) }),
    );
    const cen = report.judges.find((j) => j.id === 'cen');
    expect(cen?.status).toBe('ok');
    expect(cen?.findings[0]).toMatchObject({ severity: 'tolerated' });
    expect(cen?.findings[0]?.reason).toMatch(/SIRET/);
    expect(report.ok).toBe(true);
  });

  it('bloque sur un avertissement non toléré', async () => {
    const report = await analyze(
      { filename: 'simple.xml', bytes: bytesOf(golden('simple')) },
      deps({
        runSchematron: failures({
          brfr: [{ id: 'BR-FR-12_BT-49', flag: 'warning', text: 'adresse électronique absente' }],
        }),
      }),
    );
    expect(report.judges.find((j) => j.id === 'brfr')?.status).toBe('failed');
    expect(report.ok).toBe(false);
  });
});

describe('jeux de règles choisis d’après le profil (BT-24)', () => {
  /** La facture de référence, déclarée sous un autre profil : seul le BT-24 change. */
  const declaredAs = (guidelineId: string) =>
    bytesOf(
      golden('simple').replace(
        '<ram:ID>urn:cen.eu:en16931:2017</ram:ID>',
        `<ram:ID>${guidelineId}</ram:ID>`,
      ),
    );

  /** Exécute l'analyse en notant les schematrons appelés, dans l'ordre. */
  const run = async (
    bytes: Uint8Array,
    byJudge: Partial<Record<SchematronId, FailedAssert[]>> = {},
  ) => {
    const called: SchematronId[] = [];
    const report = await analyze(
      { filename: 'facture.xml', bytes },
      deps({
        runSchematron: async (id) => {
          called.push(id);
          return byJudge[id] ?? [];
        },
      }),
    );
    return { report, called };
  };

  it('EN 16931 : le SDK, le CEN, le profil Factur-X et BR-FR', async () => {
    const { report, called } = await run(bytesOf(golden('simple')));
    expect(called).toEqual(['cen', 'facturx', 'brfr']);
    expect(report.profile).toEqual({ id: 'en16931', name: 'EN 16931' });
    expect(report.judges.map((j) => [j.id, j.status])).toEqual([
      ['sdk', 'ok'],
      ['cen', 'ok'],
      ['facturx', 'ok'],
      ['brfr', 'ok'],
    ]);
    expect(report.ok).toBe(true);
  });

  it('EXTENDED-CTC-FR : son propre schematron et BR-FR, jamais les règles EN 16931', async () => {
    const { report, called } = await run(
      declaredAs('urn:cen.eu:en16931:2017#conformant#urn.cpro.gouv.fr:1p0:extended-ctc-fr'),
    );
    expect(called).toEqual(['extended-ctc-fr', 'brfr']);
    expect(report.profile).toEqual({ id: 'extended-ctc-fr', name: 'EXTENDED-CTC-FR' });
    expect(report.ok).toBe(true);
  });

  it.each([
    ['urn:factur-x.eu:1p0:basicwl', 'basicwl', 'facturx-basicwl'],
    ['urn:zugferd.de:2p0:basicwl', 'basicwl', 'facturx-basicwl'],
    [
      'urn:cen.eu:en16931:2017#conformant#urn:factur-x.eu:1p0:extended',
      'extended',
      'facturx-extended',
    ],
    [
      'urn:cen.eu:en16931:2017#conformant#urn:zugferd.de:2p0:extended',
      'extended',
      'facturx-extended',
    ],
  ] as const)(
    '%s : le schematron Factur-X du profil et BR-FR',
    async (guideline, profile, judge) => {
      const { report, called } = await run(declaredAs(guideline));
      expect(called).toEqual([judge, 'brfr']);
      expect(report.profile?.id).toBe(profile);
    },
  );

  it('hors EN 16931, le SDK ne se prononce pas et ne compte pas dans le verdict', async () => {
    const { report } = await run(
      declaredAs('urn:cen.eu:en16931:2017#conformant#urn:factur-x.eu:1p0:extended'),
    );
    const sdk = report.judges.find((j) => j.id === 'sdk');
    expect(sdk?.status).toBe('na');
    expect(sdk?.findings).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('hors EN 16931, une anomalie du schematron du profil reste bloquante', async () => {
    const { report } = await run(
      declaredAs('urn:cen.eu:en16931:2017#conformant#urn.cpro.gouv.fr:1p0:extended-ctc-fr'),
      { 'extended-ctc-fr': [{ id: 'BR-FREXT-BR-26', flag: 'fatal', text: 'prix net absent' }] },
    );
    expect(report.judges.find((j) => j.id === 'extended-ctc-fr')?.status).toBe('failed');
    expect(report.ok).toBe(false);
  });

  it('un profil sans jeu de règles officiel n’est pas jugé, et le rapport le dit', async () => {
    const { report, called } = await run(declaredAs('urn:factur-x.eu:1p0:minimum'));
    expect(called).toEqual([]);
    expect(report.judges).toEqual([]);
    expect(report.profile).toBeUndefined();
    expect(report.unsupportedProfile).toBe(true);
    expect(report.document.guidelineId).toBe('urn:factur-x.eu:1p0:minimum');
    expect(report.ok).toBe(false);
  });
});

describe('juge indisponible', () => {
  it('n’annonce pas la conformité quand un jeu de règles n’a pas pu s’exécuter', async () => {
    const report = await analyze(
      { filename: 'simple.xml', bytes: bytesOf(golden('simple')) },
      deps({
        runSchematron: async (id) => {
          if (id === 'facturx') throw new Error('moteur XSLT introuvable');
          return [];
        },
      }),
    );
    const judge = report.judges.find((j) => j.id === 'facturx');
    expect(judge?.status).toBe('skipped');
    expect(judge?.note).toBe('moteur XSLT introuvable');
    expect(report.ok).toBe(false);
  });
});

describe('simplifyLocation', () => {
  it('réduit le XPath des schematrons à sa forme lisible', () => {
    const raw =
      "/*:CrossIndustryInvoice[namespace-uri()='urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100'][1]/*:ExchangedDocument[namespace-uri()='urn:x'][1]";
    expect(simplifyLocation(raw)).toBe('/CrossIndustryInvoice[1]/ExchangedDocument[1]');
  });
});
