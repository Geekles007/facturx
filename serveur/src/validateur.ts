/**
 * La validation de fichiers de `POST /v1/validations` : l'orchestration du validateur en ligne
 * (`site-src/validateur/analyze.ts`), avec Saxon-JS sous Node pour les schematrons officiels et
 * l'extraction Factur-X du SDK pour les PDF. Le serveur ne l'appelle pas lui-même : il tourne dans le
 * travailleur des validations (`validateur-travailleur.ts`, lancé par `validateur-isole.ts`), car
 * Saxon juge en mode synchrone.
 *
 * Les jeux de règles sont ceux du site (`pnpm validator:fetch`) : `<dossier>/<RULES_VERSION>/*.sef.json.gz`,
 * chacun lu et décompressé à sa première utilisation, puis gardé en mémoire. Les bases de codes que
 * chargent les schematrons Factur-X (`document()`) se résolvent contre le même dossier
 * (`stylesheetBaseURI`) ; rien d'autre n'est lu sur le disque.
 *
 * Le XML reçu ne peut rien charger : le SDK le lit avant tout schematron et refuse un `DOCTYPE` (ni
 * DTD, ni entité), et `runSchematron` le refuse encore, sans égard à la casse, au cas où.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  DEFAULT_LIMITS,
  type Invoice,
  type Limits,
  parseCiiDocument,
  parseUblDocument,
} from 'facturx-sdk';
import { extractFacturX } from 'facturx-sdk/pdf';
import SaxonJS from 'saxon-js';
import {
  type AnalysisReport,
  analyze,
  type FailedAssert,
  looksLikePdf,
  type SchematronId,
} from '../../site-src/validateur/analyze.ts';
import { parseSvrl, RULES_VERSION, SEF_FILES } from '../../site-src/validateur/regles.ts';
import { PLAFOND_CORPS } from './commun/corps.js';
import { PLAFOND_XML } from './validateur-commun.js';

/** Le rapport du validateur, et la facture lue quand le document en est une (pour son résumé). */
export type RapportDeValidation = AnalysisReport & { facture?: Invoice | undefined };

export interface ValidateurDeFichiers {
  /**
   * Le rapport du fichier. Le validateur isolé (`validateur-isole.ts`) rejette par `AnalyseRefusee`
   * une analyse qu'il ne mène pas à terme (file pleine, échéance dépassée).
   */
  analyser(fichier: { filename: string; bytes: Uint8Array }): Promise<RapportDeValidation>;
  /** Charge tous les jeux de règles : la première validation n'attend pas leur lecture. */
  prechauffer(): Promise<void>;
}

/** Un `DOCTYPE`, quelle que soit sa casse : une DTD ou des entités, que rien ici n'accepte. */
export const DOCTYPE = /<!doctype/i;

/**
 * Les limites de lecture d'un PDF reçu : le PDF au plus 10 Mio (`PLAFOND_CORPS`), son XML 2 Mio
 * (`PLAFOND_XML`), comme un XML envoyé seul, et non les 64 Mio que le SDK admet par défaut.
 */
export const LIMITES: Limits = {
  ...DEFAULT_LIMITS,
  xmlBytes: PLAFOND_XML,
  pdfBytes: PLAFOND_CORPS,
};

/** La facture du document, si le SDK sait la lire (tout profil CII, ou UBL) ; sinon `undefined`. */
function lireFacture(xml: string, rapport: AnalysisReport): Invoice | undefined {
  try {
    return rapport.source.kind === 'ubl'
      ? parseUblDocument(xml).invoice
      : parseCiiDocument(xml).invoice;
  } catch {
    return undefined;
  }
}

export function creerValidateur(dossier: string): ValidateurDeFichiers {
  const regles = join(dossier, RULES_VERSION);
  const base = pathToFileURL(`${regles}/`).href;
  const compiles = new Map<SchematronId, unknown>();

  const jeu = (id: SchematronId): unknown => {
    let sef = compiles.get(id);
    if (sef === undefined) {
      const texte = gunzipSync(readFileSync(join(regles, `${SEF_FILES[id]}.gz`))).toString('utf8');
      sef = JSON.parse(texte) as unknown;
      compiles.set(id, sef);
    }
    return sef;
  };

  const runSchematron = async (id: SchematronId, xml: string): Promise<FailedAssert[]> => {
    if (DOCTYPE.test(xml)) throw new Error('DOCTYPE');
    let resultat: { principalResult: unknown };
    try {
      resultat = SaxonJS.transform(
        {
          stylesheetInternal: jeu(id),
          stylesheetBaseURI: base,
          sourceText: xml,
          destination: 'serialized',
        },
        'sync',
      );
    } catch (e) {
      // Le message de Saxon peut citer le document : seul son code d'erreur remonte (note du juge,
      // puis journal d'un 500).
      const code = (e as { code?: unknown }).code;
      throw new Error(typeof code === 'string' ? code : 'SAXON');
    }
    return parseSvrl(String(resultat.principalResult));
  };

  return {
    async analyser(fichier) {
      // Le XML jugé, gardé le temps de lire la facture qu'il porte, puis oublié avec le rapport.
      let xml = looksLikePdf(fichier.bytes)
        ? undefined
        : new TextDecoder('utf-8').decode(fichier.bytes).replace(/^\uFEFF/, '');
      const rapport: RapportDeValidation = await analyze(fichier, {
        extractPdf: async (octets) => {
          const extrait = await extractFacturX(octets, { limits: LIMITES });
          if (!extrait) return undefined;
          xml = extrait.xml;
          return {
            xml: extrait.xml,
            filename: extrait.filename,
            ...(extrait.conformanceLevel === undefined
              ? {}
              : { conformanceLevel: extrait.conformanceLevel }),
          };
        },
        runSchematron,
      });
      if (!rapport.error && xml !== undefined) rapport.facture = lireFacture(xml, rapport);
      return rapport;
    },
    async prechauffer() {
      for (const id of Object.keys(SEF_FILES) as SchematronId[]) jeu(id);
    },
  };
}
