/**
 * Les polices que le Studio propose : TTF statiques, licence SIL OFL, prises dans leurs paquets npm.
 * Une seule liste pour `pnpm site:build` (qui les copie dans `site/studio/polices/`) et pour le
 * serveur (`serveur/scripts/polices.mjs`, qui les copie dans `serveur/polices/` : le PDF émis porte
 * les polices que l'aperçu a montrées).
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Résolus depuis la racine du dépôt, où les paquets de polices sont déclarés, quel que soit le
// dossier du script qui importe ce module.
const require = createRequire(join(root, 'package.json'));
const pkg = (name) => dirname(require.resolve(`${name}/package.json`));
const geist = join(dirname(require.resolve('geist/font/sans')), 'fonts');
/** [fichier source, nom sous lequel il est copié]. */
export const FONTS = [
  [join(geist, 'geist-sans/Geist-Regular.ttf'), 'geist-regular.ttf'],
  [join(geist, 'geist-sans/Geist-SemiBold.ttf'), 'geist-semibold.ttf'],
  [join(geist, 'geist-mono/GeistMono-Regular.ttf'), 'geistmono-regular.ttf'],
  [join(geist, 'geist-mono/GeistMono-SemiBold.ttf'), 'geistmono-semibold.ttf'],
  [join(pkg('@expo-google-fonts/inter'), '400Regular/Inter_400Regular.ttf'), 'inter-regular.ttf'],
  [
    join(pkg('@expo-google-fonts/inter'), '600SemiBold/Inter_600SemiBold.ttf'),
    'inter-semibold.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/ibm-plex-sans'), '400Regular/IBMPlexSans_400Regular.ttf'),
    'plex-regular.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/ibm-plex-sans'), '600SemiBold/IBMPlexSans_600SemiBold.ttf'),
    'plex-semibold.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/dm-sans'), '400Regular/DMSans_400Regular.ttf'),
    'dmsans-regular.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/dm-sans'), '600SemiBold/DMSans_600SemiBold.ttf'),
    'dmsans-semibold.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/source-serif-4'), '400Regular/SourceSerif4_400Regular.ttf'),
    'sourceserif-regular.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/source-serif-4'), '600SemiBold/SourceSerif4_600SemiBold.ttf'),
    'sourceserif-semibold.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/libre-baskerville'), '400Regular/LibreBaskerville_400Regular.ttf'),
    'baskerville-regular.ttf',
  ],
  [
    join(pkg('@expo-google-fonts/libre-baskerville'), '700Bold/LibreBaskerville_700Bold.ttf'),
    'baskerville-bold.ttf',
  ],
];

/** [famille, fichier de licence]. */
export const LICENCES = [
  ['Geist, Geist Mono', join(root, 'site/fonts/LICENSE-Geist.txt')],
  ['Inter', join(pkg('@expo-google-fonts/inter'), 'LICENSE_FONT')],
  ['IBM Plex Sans', join(pkg('@expo-google-fonts/ibm-plex-sans'), 'LICENSE_FONT')],
  ['DM Sans', join(pkg('@expo-google-fonts/dm-sans'), 'LICENSE_FONT')],
  ['Source Serif 4', join(pkg('@expo-google-fonts/source-serif-4'), 'LICENSE_FONT')],
  ['Libre Baskerville', join(pkg('@expo-google-fonts/libre-baskerville'), 'LICENSE_FONT')],
];
