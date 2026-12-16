/**
 * Les fichiers de l'entreprise que le PDF embarque (bucket privé `fichiers`, sous
 * `{entreprise_id}/<clé>`, lu par `Stockage`) : le logo et la police importée.
 *
 * Le type se vérifie par la signature des octets, jamais d'après l'extension ni d'après le type
 * annoncé à l'envoi, le seul que le stockage retient ; la taille, par les plafonds de la spec
 * (§ 11 : logo de 1 Mo, police de 2 Mo, en Mio comme la limite du bucket). Les dimensions d'un logo
 * se lisent dans ses en-têtes, sans le décoder, et sont plafonnées (`PLAFOND_LOGO`, Ruling 62) : la
 * mémoire du rendu suit le nombre de pixels, pas le poids du fichier, et un logo trop grand ferait
 * faire tomber le serveur de mémoire. Un fichier refusé est une anomalie de
 * l'apparence (422), pas une erreur du serveur, et rien n'est rendu.
 */
import { dimensionsImage, logoTropGrand, PLAFOND_LOGO } from '../../../site-src/shared/image.ts';
import type { Stockage } from '../stockage.js';
import { anomalies } from './erreurs.js';

export type Attendu = 'png' | 'jpeg' | 'ttf';

export const SIGNATURES: Record<Attendu, number[][]> = {
  png: [[0x89, 0x50, 0x4e, 0x47]],
  jpeg: [[0xff, 0xd8, 0xff]],
  // TrueType : la version 1.0 de la table, ou la balise `true` des polices Apple.
  ttf: [
    [0x00, 0x01, 0x00, 0x00],
    [0x74, 0x72, 0x75, 0x65],
  ],
};

export const MIO = 1024 * 1024;
export const PLAFONDS: Record<Attendu, number> = { png: MIO, jpeg: MIO, ttf: 2 * MIO };
const NOMS: Record<Attendu, string> = {
  png: 'une image PNG',
  jpeg: 'une image JPEG',
  ttf: 'une police TTF',
};

/** Le type que disent les premiers octets (signature), ou `undefined` : jamais l'extension. */
export function typeDesOctets(octets: Uint8Array): Attendu | undefined {
  return (Object.keys(SIGNATURES) as Attendu[]).find((type) =>
    SIGNATURES[type].some((signature) => signature.every((octet, i) => octets[i] === octet)),
  );
}

/**
 * Les clés que le Studio donne aux fichiers (`logo-…`, `font-…`) : un seul segment. Le serveur
 * lit sans RLS : une clé `../<autre entreprise>/logo`, que le chemin normaliserait, lirait le fichier
 * d'une autre entreprise.
 */
const CLE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Les octets du fichier `cle` de l'entreprise, s'il est bien du type `attendu` et sous ses plafonds
 * (poids ; pour un logo, dimensions lisibles et sous `PLAFOND_LOGO`) ; sinon lève 422 `ANOMALIES`
 * avec `[{ code: 'FICHIER', path: 'appearance.logo' }]` (ou `appearance.customFont` pour une
 * police), et, pour un logo trop grand, `details: { largeur, hauteur, plafond }`.
 */
export async function lireFichier(
  stockage: Stockage,
  entrepriseId: string,
  cle: string,
  attendu: Attendu,
): Promise<Uint8Array> {
  const path = attendu === 'ttf' ? 'appearance.customFont' : 'appearance.logo';
  const refus = (message: string, details?: Record<string, unknown>) =>
    anomalies(
      [{ code: 'FICHIER', path, message, ...(details ? { details } : {}) }],
      'Un fichier de l’apparence est refusé : aucun numéro n’a été consommé.',
    );

  if (!CLE.test(cle)) throw refus(`Nom de fichier invalide : ${JSON.stringify(cle)}.`);
  const octets = await stockage.lire('fichiers', `${entrepriseId}/${cle}`);
  if (!octets) throw refus(`Fichier introuvable : ${cle}. Importez-le de nouveau.`);
  if (octets.byteLength > PLAFONDS[attendu]) {
    throw refus(`Le fichier ${cle} dépasse ${PLAFONDS[attendu] / MIO} Mo.`);
  }
  const reconnu = SIGNATURES[attendu].some((signature) =>
    signature.every((octet, i) => octets[i] === octet),
  );
  if (!reconnu) throw refus(`Le fichier ${cle} n’est pas ${NOMS[attendu]}.`);
  if (attendu !== 'ttf') {
    const dimensions = dimensionsImage(octets);
    if (!dimensions) throw refus(`Le fichier ${cle} n’est pas ${NOMS[attendu]} lisible.`);
    if (logoTropGrand(dimensions)) {
      const { largeur, hauteur } = dimensions;
      throw refus(
        `Le logo ${cle} mesure ${largeur} × ${hauteur} pixels : ${PLAFOND_LOGO.largeur} × ${PLAFOND_LOGO.hauteur} au plus.`,
        { largeur, hauteur, plafond: { ...PLAFOND_LOGO } },
      );
    }
  }
  return octets;
}
