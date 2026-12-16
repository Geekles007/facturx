/**
 * Les jeux de règles officiels, sans dépendance au navigateur : leurs fichiers, leur version et la
 * lecture du rapport SVRL qu'ils produisent. Le navigateur (`schematron.ts`) et le serveur
 * (`serveur/src/validateur.ts`) les exécutent chacun à sa façon.
 */
import type { FailedAssert, SchematronId } from './analyze.js';

/** Jeu de règles compilé de chaque juge (servi compressé, suffixe `.gz`). */
export const SEF_FILES: Record<SchematronId, string> = {
  cen: 'EN16931-CII-validation.sef.json',
  'cen-ubl': 'EN16931-UBL-validation.sef.json',
  facturx: 'FACTUR-X_EN16931.sef.json',
  'facturx-basicwl': 'FACTUR-X_BASIC-WL.sef.json',
  'facturx-extended': 'FACTUR-X_EXTENDED.sef.json',
  'extended-ctc-fr': 'EXTENDED-CTC-FR-CII.sef.json',
  brfr: 'BR-FR-Flux2-CII.sef.json',
};

/**
 * Version des artefacts France_RFE servis, qui nomme leur dossier. nginx garde les jeux de règles un an
 * en cache (« le nom change quand le contenu change ») : une nouvelle version doit changer d'adresse,
 * faute de quoi un visiteur déjà venu jugerait avec les anciennes règles. Égale à `FNFE_TAG`
 * (scripts/fetch-schemas.mjs), sous lequel `pnpm validator:fetch` les publie.
 */
export const RULES_VERSION = 'v1.4.0.04';

const attr = (tag: string, name: string): string | undefined =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

const unescapeXml = (value: string): string =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/** Extrait les assertions en échec d'un rapport SVRL, sans dépendre de l'ordre des attributs. */
export function parseSvrl(svrl: string): FailedAssert[] {
  const matches = svrl.matchAll(/<svrl:failed-assert\b([^>]*)>([\s\S]*?)<\/svrl:failed-assert>/g);
  return [...matches].map((match) => {
    const tag = match[1] ?? '';
    const body = match[2] ?? '';
    const text = /<svrl:text>([\s\S]*?)<\/svrl:text>/.exec(body)?.[1] ?? '';
    return {
      id: attr(tag, 'id'),
      flag: attr(tag, 'flag'),
      test: attr(tag, 'test'),
      location: attr(tag, 'location'),
      text: unescapeXml(text.replace(/\s+/g, ' ').trim()),
    };
  });
}
