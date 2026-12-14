/**
 * Remplit `serveur/polices/` (non versionné) : les polices TTF du Studio, sous les noms de
 * `site-src/shared/polices.ts`, et le profil sRGB de la sortie PDF/A-3. `pdf.ts` les lit à
 * l'exécution : le PDF émis porte les polices que l'aperçu du Studio a montrées.
 *
 * La liste et les paquets sont ceux de `pnpm site:build` (`scripts/polices-studio.mjs`). Lancé par
 * `pnpm serveur:build` et avant `pnpm serveur:test`.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FONTS } from '../../scripts/polices-studio.mjs';

const serveur = join(dirname(fileURLToPath(import.meta.url)), '..');
const dossier = join(serveur, 'polices');

mkdirSync(dossier, { recursive: true });
for (const [source, cible] of FONTS) copyFileSync(source, join(dossier, cible));
// Le profil que les tests veraPDF du SDK et le Studio emploient déjà (CC0, 456 octets).
copyFileSync(
  join(serveur, '../packages/facturx/test/fixtures/sRGB.icc'),
  join(dossier, 'sRGB.icc'),
);
console.log(`serveur/polices/ — ${FONTS.length} polices TTF et le profil sRGB`);
