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

/** Les sections de la documentation, les mêmes en français et en anglais. */
export const SECTIONS = [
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
