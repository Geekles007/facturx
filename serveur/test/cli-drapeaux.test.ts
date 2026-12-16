/**
 * Les commandes de l'image (`migration-cli`, `purger-cli`) refusent un drapeau qu'elles ne
 * connaissent pas, avec le code 2 et leur ligne d'usage, avant de rien lire : un `--base-seul` mal
 * tapé ne doit pas lancer un transfert complet, ni une passe de purge complète.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const racine = fileURLToPath(new URL('..', import.meta.url));

/** Lance `script` avec `args`, sans variable du serveur : rien ne peut se connecter. */
function lancer(script: string, args: string[]) {
  return spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', script, ...args],
    { cwd: racine, encoding: 'utf8', env: { PATH: process.env.PATH } },
  );
}

describe('migration-cli', () => {
  it.each([
    ['transferer', '--base-seul'],
    ['controler', '--fichiers'],
    ['transferer', '--source'],
    ['controler', 'en-trop'],
  ])('%s %s : code 2, la ligne d’usage, rien sur la sortie standard', (commande, drapeau) => {
    const r = lancer('src/migration/cli.ts', [commande, drapeau]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^Usage : migration-cli\.js transferer\|controler/m);
    expect(r.stdout).toBe('');
  });

  it('une commande inconnue : code 2 et la ligne d’usage', () => {
    const r = lancer('src/migration/cli.ts', ['copier']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^Usage : migration-cli\.js/m);
  });

  it('les drapeaux connus passent la vérification (et échouent plus loin, faute de base)', () => {
    const r = lancer('src/migration/cli.ts', [
      'controler',
      '--base-seulement',
      '--cible',
      'postgres://x@127.0.0.1:1/x',
    ]);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout).erreur.message).toMatch(/--source ou MIGRATION_SOURCE_URL/);
  });
});

describe('purger-cli', () => {
  it.each([['--entreprises'], ['--tout'], ['en-trop']])(
    '%s : code 2, la ligne d’usage, rien sur la sortie standard',
    (drapeau) => {
      const r = lancer('src/purger-cli.ts', [drapeau]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/^usage : purger-cli\.js \[--entreprise/m);
      expect(r.stdout).toBe('');
    },
  );
});
