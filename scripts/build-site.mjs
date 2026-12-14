/**
 * Construit les fichiers générés du site (non versionnés) :
 *
 *   pnpm site:build
 *
 * - bundle du validateur : site-src/validateur/main.ts → site/validateur/app.js (+ fragments chargés à la demande)
 * - bundle du Studio : site-src/studio/main.tsx → site/studio/app.js (+ fragments), et ses polices ;
 *   FACTURX_COMPTE=1 y offre le compte (`__FACTURX_COMPTE__`) ; sans cela, le Studio reste local.
 *   Le projet Supabase (FACTURX_SUPABASE_URL et FACTURX_SUPABASE_KEY, clé publique ; une clé de
 *   service interrompt la construction) y est injecté tant que la sortie de Supabase n'est pas finie
 * - exemples cliquables dérivés des fichiers de référence du SDK
 *
 * Les jeux de règles et le runtime XSLT viennent de `pnpm validator:fetch`.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { verifierCleSupabase } from './cle-supabase.mjs';
import { buildBrokenFacturX, buildExampleFacturX } from './example-invoice.mjs';
import { FONTS, LICENCES } from './polices-studio.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'site/validateur');
const examplesDir = join(outDir, 'exemples');
const goldenDir = join(root, 'packages/facturx/test/golden');

if (!existsSync(join(root, 'packages/facturx/dist/index.js'))) {
  throw new Error('le SDK n’est pas construit : lancer `pnpm build` avant `pnpm site:build`.');
}

// Le compte est offert quand `FACTURX_COMPTE=1` : le Studio parle alors au serveur du site (`/serveur/`),
// sans aucune variable de plus. Sans cela, il reste local.
const compte = process.env.FACTURX_COMPTE?.trim() === '1';

// Le projet Supabase du compte : URL et clé publique, lues dans l'environnement (tant que les modules
// du Studio y sont encore attachés ; la fin de la sortie de Supabase retire ces variables). Il n'offre
// le compte, sans `FACTURX_COMPTE`, que s'il est renseigné en entier. Le bundle est public : une clé
// de service arrête tout avant la moindre écriture.
const supabaseUrl = process.env.FACTURX_SUPABASE_URL?.trim() ?? '';
const supabaseKey = process.env.FACTURX_SUPABASE_KEY?.trim() ?? '';
try {
  verifierCleSupabase(supabaseKey);
} catch (error) {
  console.error(`site:build — ${error.message}`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
// Les fragments portent une empreinte : on nettoie pour ne pas accumuler d’anciens fichiers.
for (const name of readdirSync(outDir)) {
  if (name === 'app.js' || /^chunk-.*\.js$/.test(name)) rmSync(join(outDir, name));
}

const result = await build({
  entryPoints: [join(root, 'site-src/validateur/main.ts')],
  outdir: outDir,
  entryNames: 'app',
  chunkNames: 'chunk-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  metafile: true,
});

for (const [file, info] of Object.entries(result.metafile.outputs)) {
  console.log(`${file.replace(/^.*site\//, 'site/')} — ${(info.bytes / 1024).toFixed(0)} Ko`);
}

// ---------- Studio ----------

const studioDir = join(root, 'site/studio');
mkdirSync(studioDir, { recursive: true });
for (const name of readdirSync(studioDir)) {
  if (name === 'app.js' || /^chunk-.*\.js$/.test(name)) rmSync(join(studioDir, name));
}
const studio = await build({
  entryPoints: [join(root, 'site-src/studio/main.tsx')],
  outdir: studioDir,
  entryNames: 'app',
  chunkNames: 'chunk-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  metafile: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  // Le profil sRGB de l'OutputIntent, embarqué tel quel dans le bundle (456 octets).
  loader: { '.icc': 'binary' },
  define: {
    __FACTURX_COMPTE__: JSON.stringify(compte),
    __FACTURX_SUPABASE_URL__: JSON.stringify(supabaseUrl),
    __FACTURX_SUPABASE_KEY__: JSON.stringify(supabaseKey),
  },
});
let studioBytes = 0;
for (const info of Object.values(studio.metafile.outputs)) studioBytes += info.bytes;
console.log(
  `site/studio/ — ${Object.keys(studio.metafile.outputs).length} fichiers JS, ${(studioBytes / 1024).toFixed(0)} Ko`,
);

// Polices proposées par le Studio : TTF statiques, licence SIL OFL, copiées depuis leurs paquets.
// Statiques et non WOFF : le SDK les embarque telles quelles dans le PDF/A.
const fontsDir = join(studioDir, 'polices');
mkdirSync(fontsDir, { recursive: true });
for (const [source, target] of FONTS) copyFileSync(source, join(fontsDir, target));
writeFileSync(
  join(fontsDir, 'LICENCES.txt'),
  LICENCES.map(
    ([name, file]) => `===== ${name} =====\n\n${readFileSync(file, 'utf8').trim()}\n`,
  ).join('\n'),
);
console.log(`site/studio/polices/ — ${FONTS.length} polices TTF statiques, licences SIL OFL`);

// Exemples : une facture de référence conforme, et la même avec un total faussé.
mkdirSync(examplesDir, { recursive: true });
writeFileSync(join(examplesDir, 'facture-conforme.xml'), readFileSync(join(goldenDir, 'full.xml')));

const broken = readFileSync(join(goldenDir, 'simple.xml'), 'utf8').replace(
  '<ram:GrandTotalAmount>240.00</ram:GrandTotalAmount>',
  '<ram:GrandTotalAmount>242.00</ram:GrandTotalAmount>',
);
if (!broken.includes('242.00'))
  throw new Error('exemple non conforme : total introuvable dans simple.xml');
writeFileSync(join(examplesDir, 'facture-non-conforme.xml'), broken);
// PDF/A-3 Factur-X complet, produit par le SDK (couverture veraPDF assurée par les tests).
const [pdf, brokenPdf] = await Promise.all([buildExampleFacturX(), buildBrokenFacturX()]);
writeFileSync(join(examplesDir, 'facture-exemple.pdf'), pdf);
writeFileSync(join(examplesDir, 'facture-exemple-non-conforme.pdf'), brokenPdf);
console.log(
  `exemples/ : 2 XML, facture-exemple.pdf (${(pdf.length / 1024).toFixed(0)} Ko), facture-exemple-non-conforme.pdf (${(brokenPdf.length / 1024).toFixed(0)} Ko)`,
);
