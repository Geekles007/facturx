import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  compteOffert,
  exigerSansMarqueur,
  liensVersLeCompte,
  PAGES_DU_COMPTE,
  pagePubliee,
  publier,
} from './publier-site.mjs';

/**
 * Ruling 66 : les pages publiques ne parlent du compte que sur un site construit avec un projet
 * Supabase. Les pages de `site/` sont écrites pour un site avec compte, et marquées (`data-compte`,
 * `data-sans-compte`) ; la publication garde la variante qui convient. Sans compte, ni texte du
 * compte, ni CGU, ni accord de sous-traitance, ni lien vers eux ; avec, tout est là.
 */

const racine = join(dirname(fileURLToPath(import.meta.url)), '..');
const site = join(racine, 'site');

/** Les pages HTML d'un dossier, en chemins relatifs. */
const pagesDe = (dossier) =>
  readdirSync(dossier, { recursive: true }).filter((chemin) => chemin.endsWith('.html'));

/** Ce qui ne se dit que d'un site avec compte, en français et en anglais. */
const TEXTES_DU_COMPTE = [
  /supabase/i,
  // Le prestataire des fichiers du compte, mais pas Cloudflare Workers, que l'accueil cite.
  /cloudflare(?! workers)/i,
  /brevo/i,
  /avec ou sans compte/i,
  /avec un compte/i,
  /créer un compte/i,
  /sans compte/i,
  /with or without an account/i,
  /with an account/i,
  /without an account/i,
  /account-less/i,
  /create a free account/i,
  /sous-traitant/i,
  /\bprocessor\b/i,
  /data-(sans-)?compte/,
];

describe('pagePubliee', () => {
  const page = [
    '<head>',
    '<meta data-compte name="description" content="Avec ou sans compte.">',
    '<meta data-sans-compte name="description" content="Gratuit.">',
    '</head>',
    '<p class="label">Studio · gratuit<span data-compte>, avec ou sans compte</span></p>',
    '<div data-compte class="bloc"><div>dedans</div><p>encore</p></div>',
    '<ul>',
    '  <li><a data-compte href="cgu/">CGU</a></li>',
    '  <li><a href="confidentialite/">Confidentialité</a></li>',
    '</ul>',
    '<h2 data-sans-compte>2. Sans compte</h2>',
  ].join('\n');

  it('sans compte : les éléments marqués data-compte partent, avec leur contenu ; la variante reste', () => {
    expect(pagePubliee(page, false)).toBe(
      [
        '<head>',
        '<meta name="description" content="Gratuit.">',
        '</head>',
        '<p class="label">Studio · gratuit</p>',
        '<ul>',
        '  <li></li>',
        '  <li><a href="confidentialite/">Confidentialité</a></li>',
        '</ul>',
        '<h2>2. Sans compte</h2>',
      ].join('\n'),
    );
  });

  it('avec un compte : la variante sans compte part, les marques s’effacent', () => {
    expect(pagePubliee(page, true)).toBe(
      [
        '<head>',
        '<meta name="description" content="Avec ou sans compte.">',
        '</head>',
        '<p class="label">Studio · gratuit<span>, avec ou sans compte</span></p>',
        '<div class="bloc"><div>dedans</div><p>encore</p></div>',
        '<ul>',
        '  <li><a href="cgu/">CGU</a></li>',
        '  <li><a href="confidentialite/">Confidentialité</a></li>',
        '</ul>',
      ].join('\n'),
    );
  });

  it('un élément marqué sans fermeture arrête la publication', () => {
    expect(() => pagePubliee('<div data-compte><p>x</p>', false)).toThrow('<div>');
  });

  it('les liens vers les pages du compte, relatifs ou absolus, sont reconnus', () => {
    const html =
      '<a href="cgu/">a</a><a href="../sous-traitance/#x">b</a><a href="/en/cgu">c</a>' +
      '<a href="../confidentialite/#conservation">d</a><a href="https://exemple.test/cgu/">e</a>';
    expect(liensVersLeCompte(html)).toEqual(['cgu/', '../sous-traitance/#x', '/en/cgu']);
  });

  it('les pages sous une page du compte en sont aussi (api/docs/, api/tarifs/)', () => {
    const html =
      '<a href="api/docs/">a</a><a href="../api/tarifs/#offre-pro">b</a><a href="/en/api/pricing/">c</a>' +
      '<a href="https://exemple.test/api/docs/">d</a><a href="apiculture/">e</a>';
    expect(liensVersLeCompte(html)).toEqual([
      'api/docs/',
      '../api/tarifs/#offre-pro',
      '/en/api/pricing/',
    ]);
  });

  it('le compte est offert avec FACTURX_COMPTE=1, sans aucune variable de Supabase', () => {
    expect(compteOffert({ FACTURX_COMPTE: '1' })).toBe(true);
    expect(compteOffert({ FACTURX_COMPTE: ' 1 ' })).toBe(true);
    expect(compteOffert({ FACTURX_COMPTE: '0' })).toBe(false);
    expect(compteOffert({ FACTURX_COMPTE: '' })).toBe(false);
    expect(compteOffert({ FACTURX_COMPTE: 'oui' })).toBe(false);
  });

  it('les variables de l’ancien projet Supabase n’offrent plus le compte', () => {
    expect(compteOffert({})).toBe(false);
    expect(
      compteOffert({ FACTURX_SUPABASE_URL: 'https://x.supabase.co', FACTURX_SUPABASE_KEY: 'cle' }),
    ).toBe(false);
  });
});

describe('les pages du site, publiées', () => {
  let dossier;
  let sans;
  let avec;
  const avant = Object.fromEntries(
    pagesDe(site).map((page) => [page, readFileSync(join(site, page), 'utf8')]),
  );

  beforeAll(() => {
    dossier = mkdtempSync(join(tmpdir(), 'publier-site-'));
    sans = join(dossier, 'sans');
    avec = join(dossier, 'avec');
    publier(site, sans, false);
    publier(site, avec, true);
  });

  afterAll(() => {
    rmSync(dossier, { recursive: true, force: true });
  });

  it('sans compte : ni CGU, ni sous-traitance, ni README', () => {
    for (const page of PAGES_DU_COMPTE) expect(existsSync(join(sans, page))).toBe(false);
    expect(existsSync(join(sans, 'README.md'))).toBe(false);
    expect(existsSync(join(sans, 'confidentialite/index.html'))).toBe(true);
    expect(existsSync(join(sans, 'en/confidentialite/index.html'))).toBe(true);
  });

  it('sans compte : aucune page ne parle du compte, ni ne mène à une page retirée', () => {
    const pages = pagesDe(sans);
    expect(pages.length).toBeGreaterThanOrEqual(8);
    for (const page of pages) {
      const html = readFileSync(join(sans, page), 'utf8');
      for (const texte of TEXTES_DU_COMPTE) expect(html, `${page} : ${texte}`).not.toMatch(texte);
      expect(liensVersLeCompte(html), page).toEqual([]);
    }
    // Ce qui reste se lit : les sections renumérotées, le décompte et ses journaux.
    const confidentialite = readFileSync(join(sans, 'confidentialite/index.html'), 'utf8');
    expect(confidentialite).toContain("<h2>7. Traceurs et mesure d'audience</h2>");
    expect(confidentialite).toContain("journal d'exploitation");
    expect(readFileSync(join(sans, 'index.html'), 'utf8')).toContain(
      'Rien de ce que vous saisissez ne quitte votre navigateur.',
    );
  });

  it('avec un compte : tout est là, sans les variantes', () => {
    for (const page of PAGES_DU_COMPTE) {
      expect(existsSync(join(avec, page, 'index.html')), page).toBe(true);
    }
    const accueil = readFileSync(join(avec, 'index.html'), 'utf8');
    expect(accueil).toContain('href="studio/?compte=creer">Créer un compte gratuit</a>');
    expect(accueil).toContain('Studio · gratuit<span>, avec ou sans compte</span>');
    expect(readFileSync(join(avec, 'en/index.html'), 'utf8')).toContain('Create a free account');
    const confidentialite = readFileSync(join(avec, 'confidentialite/index.html'), 'utf8');
    expect(confidentialite).toContain(
      "<b>Des données hébergées dans l'Union européenne, dont une partie par une société américaine.</b>",
    );
    expect(confidentialite).toContain("<h2>8. Traceurs et mesure d'audience</h2>");
    for (const page of pagesDe(avec)) {
      expect(readFileSync(join(avec, page), 'utf8'), page).not.toMatch(/data-(sans-)?compte/);
    }
  });

  it('la page API est publiée avec le compte, retirée sans', () => {
    for (const page of ['api', 'en/api']) {
      expect(PAGES_DU_COMPTE).toContain(page);
      expect(existsSync(join(sans, page)), `${page} sans compte`).toBe(false);
      expect(existsSync(join(avec, page, 'index.html')), `${page} avec compte`).toBe(true);
    }
    expect(existsSync(join(sans, 'api/openapi.json'))).toBe(false);
    expect(existsSync(join(avec, 'api/openapi.json'))).toBe(true);
    // Le schéma publié est du JSON lisible, en OpenAPI 3.1.
    expect(JSON.parse(readFileSync(join(avec, 'api/openapi.json'), 'utf8')).openapi).toBe('3.1.0');
    // Le lien « API » des pages publiques part avec la page, et les pages du compte le gardent.
    for (const page of ['index.html', 'en/index.html', 'confidentialite/index.html']) {
      expect(readFileSync(join(sans, page), 'utf8'), page).not.toMatch(/href="(\.\.\/)?api\/"/);
      expect(readFileSync(join(avec, page), 'utf8'), page).toMatch(/href="(\.\.\/)?api\/"/);
    }
  });

  it('les pages de site/ ne changent pas', () => {
    for (const [page, html] of Object.entries(avant)) {
      expect(readFileSync(join(site, page), 'utf8'), page).toBe(html);
    }
    expect(() => publier(site, join(site, 'publie'), false)).toThrow('hors de site/');
  });
});

describe('la garde des marqueurs, avant de publier', () => {
  let dossier;
  beforeAll(() => {
    dossier = mkdtempSync(join(tmpdir(), 'publier-site-marqueurs-'));
  });
  afterAll(() => rmSync(dossier, { recursive: true, force: true }));

  /** Un faux `site/` : `fichiers` (chemin → contenu) dans un dossier neuf. */
  const fauxSite = (nom, fichiers) => {
    const racineFausse = join(dossier, nom);
    for (const [chemin, contenu] of Object.entries(fichiers)) {
      mkdirSync(dirname(join(racineFausse, chemin)), { recursive: true });
      writeFileSync(join(racineFausse, chemin), contenu);
    }
    return racineFausse;
  };

  it('refuse un site dont une page ou un bundle porte un marqueur, en citant pnpm verifier:marqueurs', () => {
    const source = fauxSite('avec', {
      'index.html': '<p>ok</p>',
      'cgu/index.html': '<p>Hébergé par [[HÉBERGEUR, PAYS]].</p>',
      'studio/chunk.js': 'const t = "depuis le [[DATE]]";',
      // Un bundle écrit les lettres accentuées en échappements : `[[HÉBERGEUR, PAYS]]` devient ceci.
      'studio/accents.js': 'const p = "chez [[H\\xC9BERGEUR, PAYS]]";',
    });
    expect(() => exigerSansMarqueur(source)).toThrow(/verifier:marqueurs/);
    expect(() => exigerSansMarqueur(source)).toThrow(/cgu\/index\.html/);
    expect(() => exigerSansMarqueur(source)).toThrow(/studio\/chunk\.js/);
    expect(() => exigerSansMarqueur(source)).toThrow(/studio\/accents\.js/);
  });

  it('laisse passer un site sans marqueur, les tableaux imbriqués du code et le README', () => {
    const source = fauxSite('sans', {
      'index.html': '<p>ok</p>',
      'studio/chunk.js': 'const a = [[1, 2], [3]]; const b = [["x"]]; const c = [[Fe,"PDFFont"]];',
      // SaxonJS (validateur/vendor) porte `[[P]]` : une lettre seule n'est pas un marqueur.
      'validateur/vendor/saxon.js': 'x[[P]]=1',
      'README.md': 'Le [[DATE]] reste ici : le README n’est jamais publié.',
    });
    expect(() => exigerSansMarqueur(source)).not.toThrow();
  });
});
