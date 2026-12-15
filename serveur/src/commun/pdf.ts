/**
 * Le PDF Factur-X d'une facture émise (spec § 7, étape 9), rendu par le SDK avec les options que le
 * Studio donne à son aperçu (`site-src/shared/rendu.ts`) : ce qui sort du serveur est ce que
 * l'utilisateur a vu.
 *
 * Les polices du Studio viennent de `serveur/polices/` (remplie à la construction par
 * `scripts/polices.mjs`, lue une fois par processus : elles ne changent qu'au déploiement) ; une police
 * importée et le logo, du bucket `fichiers`. Ce
 * qui dépend de l'utilisateur et fait échouer le rendu (fichier illisible, caractère absent de la
 * police, option invalide) est une anomalie de l'apparence : 422, et non 500.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fontkit from '@pdf-lib/fontkit';
import type { Invoice } from 'facturx-sdk';
import { embedFacturX, FacturXPdfError, renderInvoicePdf } from 'facturx-sdk/pdf';
import { degrees, PDFDocument, rgb } from 'pdf-lib';
import { FICHIERS_POLICES } from '../../../site-src/shared/polices.ts';
import {
  type Assets,
  type RenderAppearance,
  renderOptions,
} from '../../../site-src/shared/rendu.ts';
import type { Stockage } from '../stockage.js';
import { estObjet } from './corps.js';
import { type Anomalie, anomalies } from './erreurs.js';
import { lireFichier } from './fichiers.js';

/** L'`Appearance` du Studio, telle que l'émission la reçoit et la lit. */
export interface ApparenceEmise extends Omit<RenderAppearance, 'logo'> {
  /** Famille de `FICHIERS_POLICES`, ou `custom` pour une police importée. */
  font: string;
  logo?:
    | { key: string; type: 'png' | 'jpeg'; position: 'left' | 'right'; height: number }
    | undefined;
  customFont?: { regularKey: string; boldKey?: string | undefined } | undefined;
}

const MESSAGE = 'L’apparence de la facture est refusée : aucun numéro n’a été consommé.';

/**
 * Vérifie la forme de l'apparence reçue, ce que le rendu lit sans le contrôler lui-même ; les valeurs
 * (modèle, couleur, format de page) sont contrôlées par le SDK au rendu. Lève 422 `ANOMALIES`.
 */
export function lireApparence(valeur: unknown): ApparenceEmise {
  const refus = (champ: string, attendu: string) =>
    anomalies(
      [{ code: 'CORPS', path: `appearance.${champ}`, message: `${champ} : ${attendu} attendu.` }],
      MESSAGE,
    );
  if (!estObjet(valeur)) {
    throw anomalies(
      [{ code: 'CORPS', path: 'appearance', message: 'Apparence absente ou illisible.' }],
      MESSAGE,
    );
  }
  for (const champ of ['template', 'accent', 'font', 'footer', 'pageSize']) {
    if (typeof valeur[champ] !== 'string') throw refus(champ, 'une chaîne');
  }
  for (const champ of ['style', 'labels', 'display']) {
    if (!estObjet(valeur[champ])) throw refus(champ, 'un objet');
  }
  if (valeur.language !== 'fr' && valeur.language !== 'en') throw refus('language', 'fr ou en');

  const logo = valeur.logo ?? undefined;
  if (logo !== undefined) {
    if (!estObjet(logo) || typeof logo.key !== 'string') throw refus('logo', 'une clé de fichier');
    if (logo.type !== 'png' && logo.type !== 'jpeg') throw refus('logo.type', 'png ou jpeg');
  }
  const police = valeur.customFont ?? undefined;
  if (police !== undefined) {
    if (!estObjet(police) || typeof police.regularKey !== 'string') {
      throw refus('customFont', 'une clé de fichier');
    }
    if (police.boldKey != null && typeof police.boldKey !== 'string') {
      throw refus('customFont.boldKey', 'une clé de fichier');
    }
  }
  return { ...valeur, logo, customFont: police } as ApparenceEmise;
}

/**
 * `serveur/polices/` : de `src/commun/` (tests, `pnpm serveur:dev`) ou de `dist/` (le bundle), le
 * premier dossier ancêtre qui le porte.
 */
function dossierPolices(): string {
  let dossier = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++, dossier = dirname(dossier)) {
    if (existsSync(join(dossier, 'polices', 'sRGB.icc'))) return join(dossier, 'polices');
  }
  throw new Error('serveur/polices/ est absent : lancer `pnpm --filter facturx-serveur polices`.');
}

const lectures = new Map<string, Promise<Uint8Array>>();

/** Un fichier de `serveur/polices/`, lu une fois par processus. */
function lireUneFois(nom: string): Promise<Uint8Array> {
  let lecture = lectures.get(nom);
  if (!lecture) {
    lecture = readFile(join(dossierPolices(), nom)).then((octets) => new Uint8Array(octets));
    lecture.catch(() => lectures.delete(nom));
    lectures.set(nom, lecture);
  }
  return lecture;
}

/**
 * Les polices du rendu, comme le Studio les choisit (`app.tsx`, `loadFamily`) : la police importée
 * (sans gras, la régulière sert aux deux), sinon la famille, et Geist pour une famille inconnue.
 */
async function polices(
  stockage: Stockage,
  a: ApparenceEmise,
  entrepriseId: string,
): Promise<Assets['fonts']> {
  if (a.font === 'custom' && a.customFont) {
    const regular = await lireFichier(stockage, entrepriseId, a.customFont.regularKey, 'ttf');
    const bold = a.customFont.boldKey
      ? await lireFichier(stockage, entrepriseId, a.customFont.boldKey, 'ttf')
      : regular;
    return { regular, bold };
  }
  const fichiers = Object.hasOwn(FICHIERS_POLICES, a.font)
    ? FICHIERS_POLICES[a.font]
    : FICHIERS_POLICES.geist;
  if (!fichiers) throw new Error('FICHIERS_POLICES sans Geist.');
  const [regular, bold] = await Promise.all([
    lireUneFois(fichiers.regular),
    lireUneFois(fichiers.bold),
  ]);
  return { regular, bold };
}

/** Ce que l'utilisateur peut corriger dans une erreur du rendu ; `undefined` pour une panne. */
function anomalieDuRendu(e: FacturXPdfError, a: ApparenceEmise): Anomalie | undefined {
  switch (e.code) {
    case 'INVALID_IMAGE':
      return { code: 'FICHIER', path: 'appearance.logo', message: e.message };
    case 'FONT_INVALID':
    case 'FONT_VARIABLE':
      // Une police du Studio refusée est une panne du déploiement, pas une erreur de l'utilisateur.
      return a.font === 'custom' && a.customFont
        ? { code: 'FICHIER', path: 'appearance.customFont', message: e.message }
        : undefined;
    case 'GLYPH_MISSING':
      return { code: e.code, path: 'appearance.font', message: e.message };
    case 'INVALID_OPTION':
      return { code: e.code, path: 'appearance', message: e.message };
    default:
      return undefined;
  }
}

/** La mention des PDF du mode test. */
export const MENTION_SPECIMEN = 'SPÉCIMEN — sans valeur';

/**
 * Pose `MENTION_SPECIMEN` en diagonale au centre de chaque page, dans la police du rendu : ses octets
 * sont embarqués de nouveau (sous-ensemble), jamais une police standard non embarquée, que le PDF/A
 * refuse. Appelée avant `embedFacturX`, qui rend le fichier PDF/A.
 */
async function estamper(page: Uint8Array, police: Uint8Array): Promise<Uint8Array> {
  const doc = await PDFDocument.load(page);
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(police, { subset: true });
  for (const p of doc.getPages()) {
    const { width, height } = p.getSize();
    const taille = width / 11;
    const longueur = font.widthOfTextAtSize(MENTION_SPECIMEN, taille);
    // Centrée sur la page, le long de la diagonale : le point d'ancrage est le début du texte.
    const angle = Math.atan2(height, width);
    p.drawText(MENTION_SPECIMEN, {
      x: width / 2 - (longueur / 2) * Math.cos(angle) + (taille / 3) * Math.sin(angle),
      y: height / 2 - (longueur / 2) * Math.sin(angle) - (taille / 3) * Math.cos(angle),
      size: taille,
      font,
      rotate: degrees((angle * 180) / Math.PI),
      color: rgb(0.75, 0.1, 0.1),
      opacity: 0.35,
    });
  }
  return doc.save();
}

/**
 * Le PDF/A-3 Factur-X de `invoice` : page rendue, XML CII embarqué, intention de sortie sRGB. Avec
 * `options.specimen` (mode test de l'API), chaque page porte « SPÉCIMEN — sans valeur ».
 */
export async function produirePdf(
  invoice: Invoice,
  appearance: ApparenceEmise,
  entrepriseId: string,
  stockage: Stockage,
  options: { specimen?: boolean } = {},
): Promise<Uint8Array> {
  const assets: Assets = { fonts: await polices(stockage, appearance, entrepriseId) };
  if (appearance.logo) {
    assets.logo = {
      bytes: await lireFichier(stockage, entrepriseId, appearance.logo.key, appearance.logo.type),
      type: appearance.logo.type,
    };
  }
  try {
    // `renderOptions` passe les libellés par `labelsFor`, qui ne garde que ceux que le Studio laisse
    // renommer (`LIBELLES_RENOMMABLES`) : une apparence reçue ne remplace ni une mention légale ni
    // la pagination, et l'aperçu applique la même règle.
    let page = await renderInvoicePdf(invoice, renderOptions(appearance, assets));
    if (options.specimen) page = await estamper(page, assets.fonts.regular);
    return await embedFacturX(
      page,
      { invoice },
      { creator: 'facturx', outputIntent: { iccProfile: await lireUneFois('sRGB.icc') } },
    );
  } catch (e) {
    const anomalie = e instanceof FacturXPdfError ? anomalieDuRendu(e, appearance) : undefined;
    if (anomalie) throw anomalies([anomalie], MESSAGE);
    throw e;
  }
}
