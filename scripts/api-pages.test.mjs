/**
 * Les pages de l'API (`site/api/`, `site/en/api/`) tenues au contrat réel : chaque route et chaque code
 * d'erreur du schéma `openapi.json` figurent dans la documentation, et les tarifs reprennent les quotas
 * d'`OFFRES` (serveur/src/api/offres.ts). Spec : docs/superpowers/specs/2026-12-16-api-vitrine-design.md.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const racine = join(dirname(fileURLToPath(import.meta.url)), '..');
const lire = (chemin) => readFileSync(join(racine, chemin), 'utf8');

const openapi = JSON.parse(lire('site/api/openapi.json'));
const { OFFRES } = await import('../serveur/src/api/offres.ts');

/** Les sections de la documentation, les mêmes en français et en anglais. */
const SECTIONS = [
  'demarrage',
  'authentification',
  'mode-test',
  'emettre',
  'contrat',
  'champs',
  'lire',
  'pdf',
  'compte',
  'valider',
  'quotas',
  'erreurs',
  'idempotence',
  'openapi',
];

/** Les codes d'erreur de `/v1` : l'enum du champ `code` du schéma `Erreur`. */
function codesErreur(doc) {
  const trouves = [];
  const parcourir = (n) => {
    if (Array.isArray(n)) n.forEach(parcourir);
    else if (n && typeof n === 'object') {
      if (Array.isArray(n.enum) && n.enum.includes('CLE')) trouves.push(...n.enum);
      Object.values(n).forEach(parcourir);
    }
  };
  parcourir(doc);
  if (trouves.length === 0) throw new Error('aucune liste de codes d’erreur dans openapi.json');
  return [...new Set(trouves)];
}

describe.each([
  ['fr', 'site/api/docs/index.html', ['curl', 'Node', 'Python']],
  ['en', 'site/en/api/docs/index.html', ['curl', 'Node', 'Python']],
])('documentation (%s)', (_langue, fichier, exemples) => {
  const docs = lire(fichier);

  it('couvre chaque route du schéma', () => {
    for (const chemin of Object.keys(openapi.paths)) expect(docs).toContain(`/v1${chemin}`);
  });

  it('explique chaque code d’erreur de /v1', () => {
    for (const code of codesErreur(openapi)) expect(docs).toContain(`<code>${code}</code>`);
  });

  it('a ses sections, un menu qui y mène, et des exemples curl, Node et Python', () => {
    for (const id of SECTIONS) {
      expect(docs).toContain(`id="${id}"`);
      expect(docs).toContain(`href="#${id}"`);
    }
    for (const langage of exemples) expect(docs).toContain(`<summary>${langage}</summary>`);
  });

  it('décrit chaque champ du corps de POST /v1/factures', () => {
    const nouvelle = openapi.components.schemas.NouvelleFacture;
    const champs = [];
    const parcourir = (schema, prefixe) => {
      for (const [nom, sous] of Object.entries(schema.properties ?? {})) {
        const chemin = prefixe ? `${prefixe}.${nom}` : nom;
        champs.push(chemin);
        parcourir(sous, chemin);
        if (sous.items) parcourir(sous.items, `${chemin}[]`);
      }
    };
    parcourir(nouvelle, '');
    for (const chemin of champs) expect(docs, chemin).toContain(`<code>${chemin}</code>`);
  });
});

/** Un nombre écrit comme les pages l'écrivent : `1&nbsp;000` en français, `1,000` en anglais. */
const nombre = (n, langue) =>
  langue === 'fr' ? n.toLocaleString('fr-FR').replace(/\s/g, '&nbsp;') : n.toLocaleString('en-US');

/** La carte d'une offre : `<article … id="offre-<offre>">…</article>`. */
function carteDe(html, offre) {
  const debut = html.indexOf(`id="offre-${offre}"`);
  if (debut < 0) throw new Error(`carte offre-${offre} absente`);
  return html.slice(debut, html.indexOf('</article>', debut));
}

describe.each([
  ['fr', 'site/api/tarifs/index.html', 'Bientôt', (p) => `${p}&nbsp;€`],
  ['en', 'site/en/api/pricing/index.html', 'Coming soon', (p) => `€${p}`],
])('tarifs (%s)', (langue, fichier, bientot, euro) => {
  const tarifs = lire(fichier);

  it('affichent les quotas d’OFFRES et les prix de la spec', () => {
    for (const [offre, q] of Object.entries(OFFRES)) {
      const carte = carteDe(tarifs, offre);
      expect(carte, offre).toContain(`>${nombre(q.factures, langue)}<`);
      // Les validations n'ont pas de plafond (D82) : aucune carte n'en affiche un nombre.
      expect(carte, offre).toContain(
        langue === 'fr' ? 'Validations <b>sans plafond</b>' : '<b>Unlimited</b> validations',
      );
      expect(carte, offre).not.toMatch(/validations (par mois|per month)/);
      expect(carte, offre).toContain(`>${q.clesLive}<`);
    }
    for (const [offre, prix] of [
      ['decouverte', 0],
      ['starter', 9],
      ['pro', 29],
      ['business', 79],
    ]) {
      expect(carteDe(tarifs, offre), offre).toContain(`${euro(prix)}`);
    }
  });

  it('aucune offre payante ne se souscrit encore', () => {
    for (const offre of ['starter', 'pro', 'business']) {
      expect(carteDe(tarifs, offre)).toContain(bientot);
      expect(carteDe(tarifs, offre)).not.toMatch(/<a\s/);
    }
  });
});

describe.each([
  ['fr', 'site/api/index.html', 'tarifs/'],
  ['en', 'site/en/api/index.html', 'pricing/'],
])('entrée (%s)', (_langue, fichier, tarifs) => {
  const entree = lire(fichier);

  it('mène à la documentation et aux tarifs', () => {
    expect(entree).toContain('href="docs/"');
    expect(entree).toContain(`href="${tarifs}"`);
  });

  it('garde les anciennes ancres, qui renvoient à la documentation', () => {
    for (const [ancienne, nouvelle] of [
      ['demarrage', 'demarrage'],
      ['authentification', 'authentification'],
      ['contrat', 'contrat'],
      ['test', 'mode-test'],
      ['lectures', 'lire'],
      ['validations', 'valider'],
      ['limites', 'quotas'],
      ['erreurs', 'erreurs'],
    ]) {
      expect(entree, ancienne).toMatch(
        new RegExp(`id="${ancienne}"[^>]*>[\\s\\S]{0,400}?href="docs/#${nouvelle}"`),
      );
    }
  });
});

/** Les pages qui portent le menu principal, et le chemin de chacune vers `api/`. */
const MENUS = [
  ['fr', 'site/index.html', 'api/'],
  ['fr', 'site/validateur/index.html', '../api/'],
  ['fr', 'site/cgu/index.html', '../api/'],
  ['fr', 'site/confidentialite/index.html', '../api/'],
  ['fr', 'site/sous-traitance/index.html', '../api/'],
  ['fr', 'site/api/index.html', './'],
  ['fr', 'site/api/tarifs/index.html', '../'],
  ['fr', 'site/api/docs/index.html', '../'],
  ['en', 'site/en/index.html', 'api/'],
  ['en', 'site/en/validateur/index.html', '../api/'],
  ['en', 'site/en/cgu/index.html', '../api/'],
  ['en', 'site/en/confidentialite/index.html', '../api/'],
  ['en', 'site/en/sous-traitance/index.html', '../api/'],
  ['en', 'site/en/api/index.html', './'],
  ['en', 'site/en/api/pricing/index.html', '../'],
  ['en', 'site/en/api/docs/index.html', '../'],
];

describe('l’API dans le menu et sur l’accueil', () => {
  it.each(MENUS)(
    '%s %s : lien « API » marqué compte dans le menu principal',
    (_l, fichier, chemin) => {
      const menu =
        /<nav aria-label="(?:Navigation principale|Main navigation)">([\s\S]*?)<\/nav>/.exec(
          lire(fichier),
        )?.[1];
      expect(menu).toMatch(
        new RegExp(`<a data-compte href="${chemin.replace(/\./g, '\\.')}"[^>]*>API</a>`),
      );
    },
  );

  it.each([
    ['site/index.html', 'docs/', 'tarifs/'],
    ['site/en/index.html', 'docs/', 'pricing/'],
  ])('%s : un encart API, marqué compte, mène à la doc et aux tarifs', (fichier, docs, tarifs) => {
    const html = lire(fichier);
    const debut = html.indexOf('<section id="api"');
    expect(debut).toBeGreaterThan(0);
    const encart = html.slice(debut, html.indexOf('</section>', debut));
    expect(encart).toMatch(/^<section id="api"[^>]*data-compte/);
    expect(encart).toContain(`href="api/${docs}"`);
    expect(encart).toContain(`href="api/${tarifs}"`);
  });
});

describe('français et anglais', () => {
  const ids = (fichier) =>
    [...lire(fichier).matchAll(/<(?:section|article|li) id="([^"]+)"/g)].map((m) => m[1]);
  it.each([
    ['site/api/index.html', 'site/en/api/index.html'],
    ['site/api/tarifs/index.html', 'site/en/api/pricing/index.html'],
    ['site/api/docs/index.html', 'site/en/api/docs/index.html'],
  ])('%s et %s ont les mêmes sections', (fr, en) => {
    expect(ids(en)).toEqual(ids(fr));
  });

  it.each([
    ['site/api/index.html', 'https://facturx.ibird.dev/en/api/'],
    ['site/api/tarifs/index.html', 'https://facturx.ibird.dev/en/api/pricing/'],
    ['site/api/docs/index.html', 'https://facturx.ibird.dev/en/api/docs/'],
    ['site/en/api/index.html', 'https://facturx.ibird.dev/api/'],
    ['site/en/api/pricing/index.html', 'https://facturx.ibird.dev/api/tarifs/'],
    ['site/en/api/docs/index.html', 'https://facturx.ibird.dev/api/docs/'],
  ])('%s désigne sa jumelle (%s)', (fichier, jumelle) => {
    expect(lire(fichier)).toContain(`href="${jumelle}"`);
  });
});

describe('ce que les pages promettent, le serveur le fait', () => {
  const pages = [
    'site/api/index.html',
    'site/api/tarifs/index.html',
    'site/api/docs/index.html',
    'site/en/api/index.html',
    'site/en/api/pricing/index.html',
    'site/en/api/docs/index.html',
  ];

  it.each(pages)(
    '%s : aucun prix négatif annoncé (le serveur le refuse en 400 CORPS)',
    (fichier) => {
      expect(lire(fichier)).not.toMatch(/négatif pour une ligne|negative for a deduction/i);
    },
  );

  it.each(pages)(
    '%s : le mode test n’est pas dit « sans limite » (100 émissions par jour et par clé)',
    (fichier) => {
      expect(lire(fichier)).not.toMatch(/sans limite de volume|no volume limit/i);
    },
  );
});

describe.each([
  ['fr', 'site/api/docs/index.html', /sans effet\.<\/li>/, /mêmes octets/, /30 jours par exemple/],
  [
    'en',
    'site/en/api/docs/index.html',
    /has no effect\.<\/li>/,
    /same bytes/,
    /30 days, for example/,
  ],
])('documentation exacte (%s)', (_langue, fichier, sansEffet, octets, echeance) => {
  const docs = lire(fichier);

  it('en mode test, Idempotency-Key reste contrôlée (255 caractères au plus)', () => {
    expect(docs).not.toMatch(sansEffet);
    expect(docs).toMatch(/255/);
  });

  it('le rejeu compare les octets du corps, pas son sens', () => {
    expect(docs).toMatch(octets);
  });

  it('l’échéance par défaut donne un exemple', () => {
    expect(docs).toMatch(echeance);
  });

  it('les exemples de validation lisent le statut avant le verdict', () => {
    const debut = docs.indexOf('<section id="valider">');
    const section = docs.slice(debut, docs.indexOf('</section>', debut));
    expect(section).toMatch(/if \(!reponse\.ok\)|if \(!response\.ok\)/);
    expect(section).toMatch(/if not (reponse|response)\.ok:/);
  });
});
