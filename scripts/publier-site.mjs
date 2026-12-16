/**
 * Les pages publiées du site : copie `site/` (bundles construits compris) dans un dossier, celui que
 * l'image sert (Dockerfile), en n'y laissant parler du compte que si le site en offre un (Ruling 66) :
 *
 *   node scripts/publier-site.mjs <dossier>
 *
 * Le compte est offert quand FACTURX_COMPTE vaut 1 : la règle est celle du Studio (`compteActif`,
 * compte/session.ts), à qui la construction la donne.
 * Les pages de `site/` sont écrites pour un site avec compte, et marquées :
 *   - `data-compte` : l'élément ne vaut que pour le compte (un bloc, une phrase, un lien vers les CGU) ;
 *     sans compte, il disparaît avec son contenu ;
 *   - `data-sans-compte` : la variante d'un élément pour un site sans compte (un intitulé, une
 *     description) ; avec un compte, elle disparaît. `site/style.css` la cache dans les pages telles
 *     que le dépôt les sert, en développement.
 * La marque qui reste est retirée des pages publiées. Sans compte, les pages `cgu/`,
 * `sous-traitance/` et `api/` (français et anglais, `api/openapi.json` compris) ne sont pas
 * publiées non plus, et la publication échoue si une page publiée y mène encore. `site/README.md`
 * n'est jamais publié. Le dossier `site/` n'est jamais modifié. Avec le compte, la commande
 * refuse de publier tant qu'un marqueur `[[…]]` reste dans `site/` (`exigerSansMarqueur`).
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const racine = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Les pages qui n'existent que pour le compte, retirées d'un site qui n'en offre pas. */
export const PAGES_DU_COMPTE = [
  'cgu',
  'sous-traitance',
  'api',
  'en/cgu',
  'en/sous-traitance',
  'en/api',
];

/** Les éléments HTML sans fermeture : la marque n'y retire que la balise. */
const VIDES = new Set(['meta', 'link', 'br', 'hr', 'img', 'input', 'source', 'wbr']);

/** Le site offre-t-il un compte ? `FACTURX_COMPTE=1`, comme le Studio. */
export function compteOffert(env = process.env) {
  return env.FACTURX_COMPTE?.trim() === '1';
}

/** La position juste après la balise fermante de l'élément `nom` ouvert avant `depuis`. */
function finDeLElement(html, nom, depuis) {
  const balise = new RegExp(`<(/?)${nom}(?=[\\s>/])[^>]*>`, 'gi');
  balise.lastIndex = depuis;
  let profondeur = 1;
  for (let m = balise.exec(html); m; m = balise.exec(html)) {
    profondeur += m[1] ? -1 : 1;
    if (profondeur === 0) return m.index + m[0].length;
  }
  throw new Error(`<${nom}> marqué sans balise fermante`);
}

/**
 * Retire de `html` chaque élément qui porte l'attribut `marque`, avec son contenu ; s'il occupe seul
 * sa ligne, la ligne part avec lui.
 */
function retirer(html, marque) {
  const ouvrante = new RegExp(`<([a-zA-Z][\\w-]*)\\b[^>]*\\s${marque}(?=[\\s/>])[^>]*>`);
  let texte = html;
  for (let m = ouvrante.exec(texte); m; m = ouvrante.exec(texte)) {
    const nom = m[1].toLowerCase();
    let debut = m.index;
    let fin = VIDES.has(nom)
      ? m.index + m[0].length
      : finDeLElement(texte, nom, m.index + m[0].length);
    // Seul sur sa ligne : la ligne entière, fin de ligne comprise (celle d'avant, en dernière ligne).
    const avant = texte.lastIndexOf('\n', debut - 1) + 1;
    const apres = texte.indexOf('\n', fin);
    if (
      /^\s*$/.test(texte.slice(avant, debut)) &&
      /^\s*$/.test(texte.slice(fin, apres === -1 ? texte.length : apres))
    ) {
      debut = apres === -1 ? Math.max(avant - 1, 0) : avant;
      fin = apres === -1 ? texte.length : apres + 1;
    }
    texte = texte.slice(0, debut) + texte.slice(fin);
  }
  return texte;
}

/** Retire la marque `marque` des balises qui la portent, en gardant l'élément. */
const sansMarque = (html, marque) => html.replace(new RegExp(`\\s${marque}(?=[\\s/>])`, 'g'), '');

/** La page publiée : sans compte, les éléments `data-compte` en moins ; avec, les `data-sans-compte`. */
export function pagePubliee(html, avecCompte) {
  const [retiree, gardee] = avecCompte
    ? ['data-sans-compte', 'data-compte']
    : ['data-compte', 'data-sans-compte'];
  return sansMarque(retirer(html, retiree), gardee);
}

/** Les fichiers d'un dossier, à toute profondeur, en chemins relatifs. */
function fichiers(dossier) {
  return (
    readdirSync(dossier, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      // `parentPath` depuis Node 20.12 ; `path` avant.
      .map((e) => relative(dossier, join(e.parentPath ?? e.path, e.name)))
  );
}

/** Les liens d'une page publiée vers une page du compte retirée (`href` relatif ou absolu). */
export function liensVersLeCompte(html) {
  const pages = PAGES_DU_COMPTE.map((p) => p.replace(/^en\//, ''));
  return [...html.matchAll(/href="([^"]*)"/g)]
    .map((m) => m[1])
    .filter(
      (lien) =>
        !/^[a-z]+:/i.test(lien) &&
        pages.some((p) => new RegExp(`(^|/)${p}(/.*)?$`).test(lien.replace(/[?#].*$/, ''))),
    );
}

/**
 * Un marqueur laissé pour l'éditeur (`[[HÉBERGEUR, PAYS]]`, `[[DATE]]`…) : deux capitales au moins
 * entre doubles crochets, la règle de `scripts/verifier-marqueurs.mjs`. Les bundles écrivent les
 * lettres accentuées en échappements (`[[H\xC9BERGEUR, PAYS]]`), qui comptent comme des lettres. Ne
 * sont pas des marqueurs : les tableaux imbriqués des bundles (`[[1, 2]]`, `[[Fe,"PDFFont"]]`) ni la
 * lettre seule de SaxonJS (`[[P]]`, `validateur/vendor/`).
 */
const LETTRE = String.raw`(?:[A-ZÀ-Ý]|\\x[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4})`;
const MARQUEUR = new RegExp(String.raw`\[\[${LETTRE}(?:${LETTRE}|[0-9 ,.+_'-])+\]\]`, 'u');

/** Les fichiers où un marqueur peut se lire : du texte. */
const TEXTE = /\.(html|md|ts|tsx|mjs|js|css|json|txt|xml|svg)$/;

/**
 * Refuse de publier `source` si un de ses fichiers texte (hors `README.md`, jamais publié) porte
 * encore un marqueur `[[…]]` : des pages légales « en vigueur depuis le [[DATE]] » ne doivent pas
 * partir. Appelée par la commande seule, pas par `publier` : la branche de la bascule porte des
 * marqueurs par construction, et `pnpm check` comme les tests publient `site/` tel quel (ruling R35).
 */
export function exigerSansMarqueur(source) {
  const fautifs = fichiers(source).filter(
    (chemin) =>
      chemin !== 'README.md' &&
      TEXTE.test(chemin) &&
      MARQUEUR.test(readFileSync(join(source, chemin), 'utf8')),
  );
  if (fautifs.length > 0) {
    throw new Error(
      `publication refusée : des marqueurs [[…]] restent dans ${fautifs.join(', ')}. ` +
        'Les remplacer, puis vérifier avec `pnpm verifier:marqueurs` (docs/compte.md, 12.1).',
    );
  }
}

/** Publie `source` dans `cible` (vidé d'abord) ; rend la liste des pages publiées. */
export function publier(source, cible, avecCompte) {
  if (resolve(cible) === resolve(source) || resolve(cible).startsWith(`${resolve(source)}/`)) {
    throw new Error('le dossier publié doit être hors de site/ : site/ n’est jamais modifié');
  }
  rmSync(cible, { recursive: true, force: true });
  mkdirSync(cible, { recursive: true });
  const retirees = avecCompte ? [] : PAGES_DU_COMPTE;
  const pages = [];
  for (const chemin of fichiers(source)) {
    if (chemin === 'README.md') continue;
    if (retirees.some((p) => chemin.startsWith(`${p}/`))) continue;
    const vers = join(cible, chemin);
    mkdirSync(dirname(vers), { recursive: true });
    if (!chemin.endsWith('.html')) {
      cpSync(join(source, chemin), vers);
      continue;
    }
    const html = pagePubliee(readFileSync(join(source, chemin), 'utf8'), avecCompte);
    if (!avecCompte) {
      const morts = liensVersLeCompte(html);
      if (morts.length > 0) {
        throw new Error(`${chemin} mène encore à une page du compte retirée : ${morts.join(', ')}`);
      }
    }
    writeFileSync(vers, html);
    pages.push(chemin);
  }
  return pages;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cible = process.argv[2];
  if (!cible) {
    console.error('publier-site : le dossier à publier est attendu en argument.');
    process.exit(1);
  }
  const avecCompte = compteOffert();
  const source = join(racine, 'site');
  if (!existsSync(source)) throw new Error('site/ introuvable');
  // Avec le compte seulement : c'est la publication du site de production à partir de la fusion du
  // jour J (docs/compte.md, 12.4, 6), celle qui met les pages légales en vigueur. L'image construite
  // par la CI (image.yml) est sans compte : elle se construit encore sur la branche de la bascule,
  // dont les marqueurs attendent l'éditeur.
  if (avecCompte) {
    try {
      exigerSansMarqueur(source);
    } catch (e) {
      console.error(`publier-site : ${e.message}`);
      process.exit(1);
    }
  }
  const pages = publier(source, resolve(cible), avecCompte);
  console.log(
    `publier-site — ${pages.length} pages dans ${cible}, ${avecCompte ? 'avec' : 'sans'} le compte${
      avecCompte ? '' : ` (${PAGES_DU_COMPTE.map((p) => `${p}/`).join(', ')} non publiées)`
    }.`,
  );
}
