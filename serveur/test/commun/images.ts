/** Des fichiers d'essai : en-têtes PNG et JPEG lisibles par `dimensionsImage`, TTF reconnu par signature. */

const u32 = (n: number): number[] => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** Un bloc PNG : longueur, type, données, CRC (que personne ne vérifie ici). */
function bloc(type: string, donnees: number[] = []): number[] {
  return [
    ...u32(donnees.length),
    ...Array.from(type, (c) => c.charCodeAt(0)),
    ...donnees,
    0,
    0,
    0,
    0,
  ];
}

/**
 * Un PNG dont l'en-tête annonce `largeur` × `hauteur` (jamais décodé), complété par un bloc
 * ancillaire jusqu'à `taille` octets au moins.
 */
export function pngDe(largeur: number, hauteur: number, taille = 0): Uint8Array {
  const entete = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdr = bloc('IHDR', [...u32(largeur), ...u32(hauteur), 8, 6, 0, 0, 0]);
  const fin = bloc('IEND');
  const base = entete.length + ihdr.length + fin.length;
  const rempli = taille > base + 12 ? bloc('tEXt', new Array(taille - base - 12).fill(0x61)) : [];
  return Uint8Array.from([...entete, ...ihdr, ...rempli, ...fin]);
}

/** Un JPEG réduit à son segment SOF0 : les dimensions seules. */
export function jpegDe(largeur: number, hauteur: number): Uint8Array {
  return Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    hauteur >> 8,
    hauteur & 0xff,
    largeur >> 8,
    largeur & 0xff,
    0x01,
    0xff,
    0xd9,
  ]);
}

/** Des octets qui portent la signature TrueType 1.0 ; `taille` octets au moins. */
export function ttfDe(taille = 16): Uint8Array {
  const octets = new Uint8Array(taille);
  octets.set([0x00, 0x01, 0x00, 0x00]);
  return octets;
}
