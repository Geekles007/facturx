/**
 * Avant de publier les textes d'une nouvelle version (docs/compte.md, 12.1 et 12.4) :
 *
 *   pnpm verifier:marqueurs
 *
 * Échoue (code 1) si un fichier texte suivi de `site/` ou de `site-src/` contient encore un marqueur
 * `[[…]]` en capitales (`[[HÉBERGEUR, PAYS]]`, `[[VERSION]]`, `[[DATE]]`, `[[DATE+30]]`… ; les tableaux
 * imbriqués du code, `[['a', 1]]`, n'en sont pas), ou si la version d'une page légale (la pastille
 * « Version … » des CGU, de la politique de confidentialité et de l'accord de sous-traitance, en
 * français et en anglais) n'est pas `CGU_VERSION` (`site-src/studio/compte/index.ts`), la version que
 * le Studio enregistre avec chaque compte. Les lignes fautives sont listées, chemin et numéro.
 *
 * Il n'est pas dans `pnpm check` : tant que les marqueurs attendent l'éditeur, il échoue par
 * construction.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const racine = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Un marqueur laissé pour l'éditeur : des capitales entre doubles crochets. */
const MARQUEUR = /\[\[[A-ZÀ-Ý][A-ZÀ-Ý0-9 ,.+_'-]*\]\]/gu;

/** Les fichiers lus : du texte. Les polices, images et archives ne portent pas de marqueur. */
const TEXTE = /\.(html|md|ts|tsx|mjs|js|css|json|txt|xml|svg)$/;

const PAGES_LEGALES = [
  'site/cgu/index.html',
  'site/confidentialite/index.html',
  'site/sous-traitance/index.html',
  'site/en/cgu/index.html',
  'site/en/confidentialite/index.html',
  'site/en/sous-traitance/index.html',
];

function main() {
  const fautes = [];

  const fichiers = execFileSync('git', ['ls-files', '-z', 'site', 'site-src'], {
    cwd: racine,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((fichier) => TEXTE.test(fichier));
  for (const fichier of fichiers) {
    let texte;
    try {
      texte = readFileSync(join(racine, fichier), 'utf8');
    } catch {
      continue; // un fichier suivi mais effacé de la copie de travail
    }
    if (!texte.includes('[[')) continue;
    texte.split('\n').forEach((ligne, i) => {
      for (const marqueur of ligne.match(MARQUEUR) ?? []) {
        fautes.push(`${fichier}:${i + 1} : marqueur ${marqueur}`);
      }
    });
  }

  const source = readFileSync(join(racine, 'site-src/studio/compte/index.ts'), 'utf8');
  const cgu = source.match(/export const CGU_VERSION = '([^']+)'/)?.[1];
  if (!cgu) {
    fautes.push('site-src/studio/compte/index.ts : CGU_VERSION introuvable');
  } else {
    for (const page of PAGES_LEGALES) {
      const version = readFileSync(join(racine, page), 'utf8').match(
        /<span class="dot"><\/span>Version ([^<]+)<\/p>/,
      )?.[1];
      if (version !== cgu) {
        fautes.push(`${page} : version ${version ?? 'introuvable'}, CGU_VERSION ${cgu}`);
      }
    }
  }

  if (fautes.length > 0) {
    console.error(`verifier:marqueurs — ${fautes.length} écart(s) :`);
    for (const faute of fautes) console.error(`  ${faute}`);
    return 1;
  }
  console.log(`verifier:marqueurs — aucun marqueur ; les pages légales sont à la version ${cgu}.`);
  return 0;
}

process.exit(main());
