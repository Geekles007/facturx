/**
 * Lance les tests pgTAP du serveur contre le Postgres de la pile locale (`docker compose up -d`) :
 *
 *   pnpm serveur:test:sql
 *
 *   1. recrée la base jetable `facturx_test_sql` dans le conteneur `postgres` ;
 *   2. y joue serveur/sql/roles.sql en superutilisateur (les rôles sont ceux de la grappe : le fichier
 *      se rejoue sans dommage), avec le mot de passe local `facturx`, celui de serveur/.env.example ;
 *   3. applique serveur/migrations/ en `facturx_proprietaire`, par `pnpm serveur:migrer` ;
 *   4. charge serveur/tests/sql/00-aide.sql (pgTAP, `tests.creer_utilisateur`, `tests.agir_comme`) ;
 *   5. copie les fichiers `*.test.sql` dans le conteneur et les passe à `pg_prove`.
 *
 * Le code de sortie est celui de la première étape en échec. Un passage qui n'exécute aucun test sort
 * en 1 : il n'éprouve rien, et ne doit pas paraître vert.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = join(root, 'serveur/tests/sql');
const BASE = 'facturx_test_sql';
// Mot de passe de développement local seulement, comme ceux de docker-compose.yml.
const MOT_DE_PASSE_LOCAL = 'facturx';
const DOSSIER_CONTENEUR = '/tmp/facturx-tests-sql';

/** Lance une commande depuis la racine, sortie relayée ; lève une erreur si elle échoue. */
function lancer(commande, args, { entree, env } = {}) {
  const resultat = spawnSync(commande, args, {
    cwd: root,
    input: entree,
    stdio: [entree === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    env: { ...process.env, ...env },
  });
  if (resultat.error) throw resultat.error;
  if (resultat.status !== 0) {
    throw new Error(`${commande} ${args.slice(0, 4).join(' ')}… : code ${resultat.status}`);
  }
}

/** `psql` en superutilisateur dans le conteneur, le script SQL sur l'entrée standard. */
function psql(base, sql, variables = {}) {
  const options = Object.entries(variables).flatMap(([nom, valeur]) => ['-v', `${nom}=${valeur}`]);
  lancer(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-X',
      '-q',
      '-U',
      'postgres',
      '-d',
      base,
      '-v',
      'ON_ERROR_STOP=1',
      ...options,
      '-f',
      '-',
    ],
    { entree: sql },
  );
}

function main() {
  const fichiers = readdirSync(testsDir)
    .filter((nom) => nom.endsWith('.test.sql'))
    .sort();
  if (fichiers.length === 0) {
    console.error(`serveur:test:sql — aucun fichier .test.sql dans ${testsDir} : échec.`);
    return 1;
  }

  lancer('docker', ['compose', 'exec', '-T', 'postgres', 'pg_isready', '-U', 'postgres', '-q']);

  psql('postgres', `drop database if exists ${BASE} with (force);\ncreate database ${BASE};\n`);
  psql(BASE, readFileSync(join(root, 'serveur/sql/roles.sql'), 'utf8'), {
    mot_de_passe_proprietaire: MOT_DE_PASSE_LOCAL,
    mot_de_passe_serveur: MOT_DE_PASSE_LOCAL,
  });
  lancer('pnpm', ['--silent', 'serveur:migrer'], {
    env: {
      DATABASE_URL_PROPRIETAIRE: `postgres://facturx_proprietaire:${MOT_DE_PASSE_LOCAL}@localhost:54329/${BASE}`,
    },
  });
  psql(BASE, readFileSync(join(testsDir, '00-aide.sql'), 'utf8'));

  lancer('docker', [
    'compose',
    'exec',
    '-T',
    'postgres',
    'sh',
    '-c',
    `rm -rf ${DOSSIER_CONTENEUR} && mkdir -p ${DOSSIER_CONTENEUR}`,
  ]);
  for (const nom of fichiers) {
    lancer('docker', [
      'compose',
      'cp',
      join(testsDir, nom),
      `postgres:${DOSSIER_CONTENEUR}/${nom}`,
    ]);
  }

  const prove = spawnSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'pg_prove',
      '-U',
      'postgres',
      '-d',
      BASE,
      ...fichiers.map((nom) => `${DOSSIER_CONTENEUR}/${nom}`),
    ],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  process.stdout.write(prove.stdout ?? '');
  if (prove.error) throw prove.error;
  if (prove.status !== 0) return prove.status ?? 1;
  const tests = Number(prove.stdout.match(/\bFiles=\d+, Tests=(\d+)/)?.[1] ?? 0);
  if (tests === 0) {
    console.error("serveur:test:sql — pg_prove n'a exécuté aucun test : échec.");
    return 1;
  }
  return 0;
}

try {
  process.exit(main());
} catch (erreur) {
  console.error(erreur.message);
  process.exit(1);
}
