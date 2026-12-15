/**
 * Orchestration du validateur en ligne : un fichier en entrée, un rapport par juge en sortie.
 *
 * Aucune dépendance au DOM ni au réseau : l'extraction PDF et l'exécution des schematrons sont
 * injectées, ce qui rend cette logique testable en Node et remplaçable côté serveur.
 */
import {
  FacturXParseError,
  fromCiiXml,
  type Invoice,
  type Issue,
  parseUblDocument,
  parseXml,
  readCiiGuideline,
  UBL_NAMESPACES,
  validateInvoice,
  type XmlNode,
  XmlParseError,
} from 'facturx-sdk';

/** Identifiants des jeux de règles, dans l'ordre d'affichage. */
export const JUDGES = [
  { id: 'sdk', name: 'facturx-sdk', detail: 'modèle EN 16931 et règles françaises' },
  { id: 'cen', name: 'EN 16931 (CEN)', detail: 'schematron officiel CII' },
  { id: 'cen-ubl', name: 'EN 16931 (CEN) UBL', detail: 'schematron officiel UBL' },
  { id: 'facturx', name: 'Factur-X EN 16931', detail: 'schematron du profil 1.09.2' },
  { id: 'facturx-basicwl', name: 'Factur-X BASIC WL', detail: 'schematron du profil 1.09.2' },
  { id: 'facturx-extended', name: 'Factur-X EXTENDED', detail: 'schematron du profil 1.09.2' },
  {
    id: 'extended-ctc-fr',
    name: 'EXTENDED-CTC-FR',
    detail: 'schematron CII du profil étendu français',
  },
  { id: 'brfr', name: 'BR-FR (XP Z12-012)', detail: 'schematron Flux 2 V1.4.0.04' },
] as const;

export type JudgeId = (typeof JUDGES)[number]['id'];
export type SchematronId = Exclude<JudgeId, 'sdk'>;

/**
 * Profils couverts par les jeux de règles officiels de la réforme (France_RFE v1.4.0.04), reconnus
 * à leur BT-24 tel que l'acceptent les bases de codes Factur-X. Chaque profil a ses propres règles :
 * en EXTENDED-CTC-FR, BR-26 à BR-28 sont désactivées — les règles EN 16931 y verraient des erreurs
 * qui n'en sont pas. Le CEN accompagne le profil Factur-X en EN 16931 parce que l'un et l'autre ne
 * se recouvrent pas (BR-CL-23, les codes d'unité, n'est que dans le CEN).
 */
export const PROFILES = [
  {
    id: 'en16931',
    name: 'EN 16931',
    guidelines: ['urn:cen.eu:en16931:2017'],
    schematrons: ['cen', 'facturx', 'brfr'],
  },
  {
    id: 'basicwl',
    name: 'Basic WL',
    guidelines: ['urn:factur-x.eu:1p0:basicwl', 'urn:zugferd.de:2p0:basicwl'],
    schematrons: ['facturx-basicwl', 'brfr'],
  },
  {
    id: 'extended',
    name: 'Extended',
    guidelines: [
      'urn:cen.eu:en16931:2017#conformant#urn:factur-x.eu:1p0:extended',
      'urn:cen.eu:en16931:2017#conformant#urn:zugferd.de:2p0:extended',
    ],
    schematrons: ['facturx-extended', 'brfr'],
  },
  {
    id: 'extended-ctc-fr',
    name: 'EXTENDED-CTC-FR',
    guidelines: ['urn:cen.eu:en16931:2017#conformant#urn.cpro.gouv.fr:1p0:extended-ctc-fr'],
    schematrons: ['extended-ctc-fr', 'brfr'],
  },
] as const satisfies readonly {
  id: string;
  name: string;
  guidelines: readonly string[];
  schematrons: readonly SchematronId[];
}[];

export type ProfileId = (typeof PROFILES)[number]['id'];

/** Le profil dont le BT-24 est celui-ci, s'il a des jeux de règles officiels. */
export function profileOf(guidelineId: string): (typeof PROFILES)[number] | undefined {
  return PROFILES.find((p) => (p.guidelines as readonly string[]).includes(guidelineId));
}

/**
 * Avertissements tolérés, avec la raison : identiques à ceux de la CI du SDK
 * (voir packages/facturx/test/helpers/schematron.ts). Jamais appliqué à un `fatal`.
 */
export const TOLERATED: Record<string, string> = {
  'PEPPOL-EN16931-R008':
    'règle PEPPOL : ram:ApplicableHeaderTradeDelivery est obligatoire dans le XSD Factur-X même sans information de livraison',
  'CII-SR-450':
    'la norme française porte le SIRET en GlobalID 0009 et le code de routage en ID 0224 : les deux coexistent (BR-FR-09/24)',
  'CII-SR-475':
    'BR-FR-17 qualifie chaque pièce jointe par sa description, ce qui suppose une description par pièce',
};

export type Severity = 'fatal' | 'warning' | 'tolerated';

export interface Finding {
  code: string;
  message: string;
  /** Chemin du champ (`totals.taxInclusiveAmount`) ou expression du schematron. */
  path?: string | undefined;
  severity: Severity;
  /** Raison de la tolérance, quand la sévérité vaut `tolerated`. */
  reason?: string | undefined;
}

export interface JudgeReport {
  id: JudgeId;
  name: string;
  detail: string;
  /**
   * `skipped` : le juge aurait dû se prononcer et n'a pas pu — le verdict reste incomplet.
   * `na` : le juge ne couvre pas ce profil (le SDK hors EN 16931) — il ne compte pas.
   */
  status: 'ok' | 'failed' | 'skipped' | 'na';
  /** Pourquoi ce juge n'a pas pu se prononcer. */
  note?: string | undefined;
  findings: Finding[];
}

export interface DocumentInfo {
  /** BT-24 — identifiant de guideline lu dans le XML. */
  guidelineId?: string | undefined;
  /** BT-23 — cadre de facturation, s'il est présent. */
  businessProcessId?: string | undefined;
  /** Nom de la pièce jointe XML dans le PDF. */
  attachmentName?: string | undefined;
  /** `fx:ConformanceLevel` lu dans le XMP du PDF. */
  conformanceLevel?: string | undefined;
}

export interface AnalysisReport {
  /** `xml` : un XML CII ; `ubl` : un XML UBL 2.1 ; `pdf` : un PDF Factur-X (CII embarqué). */
  source: { kind: 'pdf' | 'xml' | 'ubl'; filename: string; bytes: number };
  document: DocumentInfo;
  /** Profil reconnu à son BT-24, qui fixe les jeux de règles appliqués. */
  profile?: { id: ProfileId; name: string } | undefined;
  /** Le BT-24 ne désigne aucun profil couvert par un jeu de règles officiel : rien n'est jugé. */
  unsupportedProfile?: boolean | undefined;
  judges: JudgeReport[];
  /** Vrai seulement si chaque juge applicable s'est prononcé sans relever d'anomalie bloquante. */
  ok: boolean;
  /** Échec avant toute analyse (PDF illisible, XML absent, ni CII ni UBL). */
  error?: { code: string; message: string; path?: string | undefined };
}

/** Assertion en échec renvoyée par un schematron (rapport SVRL). */
export interface FailedAssert {
  id?: string | undefined;
  flag?: string | undefined;
  test?: string | undefined;
  location?: string | undefined;
  text: string;
}

export interface AnalyzeDeps {
  /** Extrait le XML Factur-X d'un PDF ; `undefined` si le PDF n'en contient pas. */
  extractPdf: (
    bytes: Uint8Array,
  ) => Promise<{ xml: string; filename: string; conformanceLevel?: string } | undefined>;
  /** Exécute un schematron compilé sur le XML et renvoie les assertions en échec. */
  runSchematron: (id: SchematronId, xml: string) => Promise<FailedAssert[]>;
  /** Appelé entre chaque étape pour informer l'interface. */
  onProgress?: (step: string) => void;
  /** Libellés des étapes ; français par défaut pour ne rien changer aux appelants existants. */
  steps?: { pdf: string; sdk: string };
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF

export function looksLikePdf(bytes: Uint8Array): boolean {
  return PDF_MAGIC.every((b, i) => bytes[i] === b);
}

function judgeMeta(id: JudgeId) {
  const meta = JUDGES.find((j) => j.id === id);
  if (!meta) throw new Error(`juge inconnu : ${id}`);
  return meta;
}

function issueToFinding(issue: Issue): Finding {
  return { code: issue.code, message: issue.message, path: issue.path, severity: 'fatal' };
}

/** Sévérité d'une assertion : une tolérance ne s'applique jamais à un `fatal`. */
export function severityOf(failure: FailedAssert): Severity {
  const reason = failure.id ? TOLERATED[failure.id] : undefined;
  if (reason && failure.flag !== 'fatal') return 'tolerated';
  return failure.flag === 'fatal' ? 'fatal' : 'warning';
}

function failureToFinding(failure: FailedAssert): Finding {
  const severity = severityOf(failure);
  return {
    code: failure.id ?? '(sans identifiant)',
    message: failure.text,
    path: failure.location ? simplifyLocation(failure.location) : failure.test,
    severity,
    reason: severity === 'tolerated' ? TOLERATED[failure.id as string] : undefined,
  };
}

/**
 * Les schematrons localisent l'erreur par un XPath verbeux, chaque étape portant son espace de noms.
 * On le réduit à sa forme lisible : `/CrossIndustryInvoice/SupplyChainTradeTransaction/…`.
 */
export function simplifyLocation(location: string): string {
  return location.replace(/\*:([\w.-]+)\[namespace-uri\(\)='[^']*'\]/g, '$1');
}

const blocking = (findings: Finding[]) => findings.some((f) => f.severity !== 'tolerated');

/** La syntaxe d'un XML, reconnue à sa racine. */
type Syntax = 'cii' | 'ubl' | undefined;

const RSM = 'urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100';
const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';

function syntaxOf(root: XmlNode): Syntax {
  if (root.ns === RSM && root.local === 'CrossIndustryInvoice') return 'cii';
  if (root.ns === UBL_NAMESPACES.invoice && root.local === 'Invoice') return 'ubl';
  if (root.ns === UBL_NAMESPACES.creditNote && root.local === 'CreditNote') return 'ubl';
  return undefined;
}

const ublText = (root: XmlNode, local: string): string | undefined =>
  root.children.find((c) => c.ns === CBC && c.local === local)?.text.trim() || undefined;

/**
 * Le profil d'un UBL d'après sa spécification (BT-24) : l'EN 16931 lui-même ou l'une de ses
 * restrictions (`#compliant#`, Peppol BIS par exemple), que le schematron CEN UBL juge entièrement.
 * Une extension (`#conformant#`) ou une autre spécification n'a pas de jeu de règles ici.
 */
function ublProfile(guidelineId: string): (typeof PROFILES)[number] | undefined {
  const en16931 = PROFILES[0];
  const base = en16931.guidelines[0];
  return guidelineId === base || guidelineId.startsWith(`${base}#compliant#`) ? en16931 : undefined;
}

/** Le juge SDK : la facture lue (`read`) puis validée ; une lecture impossible est un échec. */
function sdkJudge(read: () => Invoice): JudgeReport {
  const sdk: JudgeReport = { ...judgeMeta('sdk'), status: 'ok', findings: [] };
  try {
    const result = validateInvoice(read());
    sdk.findings = result.issues.map(issueToFinding);
    sdk.status = result.ok ? 'ok' : 'failed';
  } catch (error) {
    if (!(error instanceof FacturXParseError)) throw error;
    sdk.status = 'failed';
    sdk.note = "Le SDK n'a pas pu construire une facture typée à partir de ce document.";
    sdk.findings = [
      { code: error.code, message: error.message, path: error.path, severity: 'fatal' },
    ];
  }
  return sdk;
}

/** Exécute un schematron et en fait un rapport de juge ; un moteur en échec laisse le juge `skipped`. */
async function schematronJudge(id: SchematronId, xml: string, deps: AnalyzeDeps) {
  const judge: JudgeReport = { ...judgeMeta(id), status: 'ok', findings: [] };
  deps.onProgress?.(`Schematron ${judge.name}`);
  try {
    const failures = await deps.runSchematron(id, xml);
    judge.findings = failures.map(failureToFinding);
    judge.status = blocking(judge.findings) ? 'failed' : 'ok';
  } catch (error) {
    judge.status = 'skipped';
    judge.note = (error as Error).message;
  }
  return judge;
}

const UNKNOWN_FORMAT_MESSAGE =
  'Ce XML n’est ni une facture CII (rsm:CrossIndustryInvoice) ni une facture UBL 2.1 (Invoice ou CreditNote).';

/** Analyse un fichier Factur-X (PDF ou XML) et renvoie le verdict de chaque juge. */
export async function analyze(
  file: { filename: string; bytes: Uint8Array },
  deps: AnalyzeDeps,
): Promise<AnalysisReport> {
  const kind = looksLikePdf(file.bytes) ? 'pdf' : 'xml';
  const report: AnalysisReport = {
    source: { kind, filename: file.filename, bytes: file.bytes.length },
    document: {},
    judges: [],
    ok: false,
  };
  const fail = (code: string, message: string, path?: string): AnalysisReport => {
    report.error = { code, message, path };
    return report;
  };

  let xml: string;
  if (kind === 'pdf') {
    deps.onProgress?.(deps.steps?.pdf ?? 'Lecture du PDF');
    let extracted: Awaited<ReturnType<AnalyzeDeps['extractPdf']>>;
    try {
      extracted = await deps.extractPdf(file.bytes);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'INVALID_PDF';
      return fail(code, (error as Error).message);
    }
    if (!extracted) {
      return fail(
        'NO_FACTURX',
        "Ce PDF ne contient aucune pièce jointe Factur-X : c'est un PDF ordinaire, pas une facture électronique.",
      );
    }
    xml = extracted.xml;
    report.document.attachmentName = extracted.filename;
    report.document.conformanceLevel = extracted.conformanceLevel;
  } else {
    xml = new TextDecoder('utf-8').decode(file.bytes).replace(/^﻿/, '');
  }

  // La syntaxe se lit à la racine : CII (seule admise dans un PDF Factur-X) ou UBL.
  let root: XmlNode;
  try {
    root = parseXml(xml);
  } catch (error) {
    if (error instanceof XmlParseError) return fail('MALFORMED', error.message);
    throw error;
  }
  const syntax = syntaxOf(root);
  if (syntax === undefined || (syntax === 'ubl' && kind === 'pdf')) {
    return fail('UNKNOWN_FORMAT', UNKNOWN_FORMAT_MESSAGE, root.name);
  }
  if (syntax === 'ubl') return analyzeUbl(report, root, xml, deps);

  let profile: (typeof PROFILES)[number] | undefined;
  try {
    const { guidelineId, businessProcessId } = readCiiGuideline(xml);
    report.document.guidelineId = guidelineId;
    report.document.businessProcessId = businessProcessId;
    profile = profileOf(guidelineId);
  } catch (error) {
    if (error instanceof FacturXParseError) return fail(error.code, error.message, error.path);
    throw error;
  }

  // Un profil sans jeu de règles officiel : juger avec ceux d'un autre profil produirait un faux verdict.
  if (!profile) {
    report.unsupportedProfile = true;
    return report;
  }
  report.profile = { id: profile.id, name: profile.name };

  // Juge 1 — le SDK : lecture en objet typé puis validation complète. Il ne couvre que l'EN 16931.
  if (profile.id !== 'en16931') {
    report.judges.push({
      ...judgeMeta('sdk'),
      status: 'na',
      note: `Le SDK ne couvre que le profil EN 16931 : il ne se prononce pas sur un fichier ${profile.name}.`,
      findings: [],
    });
  } else {
    deps.onProgress?.(deps.steps?.sdk ?? 'Lecture et validation par le SDK');
    report.judges.push(sdkJudge(() => fromCiiXml(xml, { validate: false })));
  }

  // Les schematrons officiels du profil, sur le XML tel quel, même si le SDK a échoué.
  for (const id of profile.schematrons) {
    report.judges.push(await schematronJudge(id, xml, deps));
  }

  // Un juge qui n'a pas pu s'exécuter n'est pas un juge satisfait : le verdict reste incomplet.
  report.ok = report.judges.every((j) => j.status === 'ok' || j.status === 'na');
  return report;
}

/**
 * Un XML UBL 2.1 : le SDK (la lecture UBL donne le même `Invoice` que le CII) et le schematron CEN
 * UBL. Les schematrons Factur-X et BR-FR, écrits pour le CII, ne s'y appliquent pas.
 */
async function analyzeUbl(
  report: AnalysisReport,
  root: XmlNode,
  xml: string,
  deps: AnalyzeDeps,
): Promise<AnalysisReport> {
  report.source.kind = 'ubl';
  const guidelineId = ublText(root, 'CustomizationID');
  if (guidelineId === undefined) {
    report.error = {
      code: 'MISSING',
      message: 'Identifiant de spécification absent (BT-24)',
      path: `${root.local}/cbc:CustomizationID`,
    };
    return report;
  }
  report.document.guidelineId = guidelineId;
  report.document.businessProcessId = ublText(root, 'ProfileID');
  const profile = ublProfile(guidelineId);
  if (!profile) {
    report.unsupportedProfile = true;
    return report;
  }
  report.profile = { id: profile.id, name: profile.name };

  deps.onProgress?.(deps.steps?.sdk ?? 'Lecture et validation par le SDK');
  report.judges.push(sdkJudge(() => parseUblDocument(xml).invoice));
  report.judges.push(await schematronJudge('cen-ubl', xml, deps));
  report.judges.push({
    ...judgeMeta('facturx'),
    status: 'na',
    note: 'Les schematrons Factur-X et BR-FR sont écrits pour le CII : ils ne jugent pas un UBL.',
    findings: [],
  });

  report.ok = report.judges.every((j) => j.status === 'ok' || j.status === 'na');
  return report;
}
