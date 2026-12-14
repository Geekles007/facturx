/**
 * Lance les tests du compte contre la pile Compose (`docker compose up -d` : Postgres avec pgTAP,
 * MinIO, Mailpit), les mêmes en local et en CI (.github/workflows/serveur.yml) :
 *
 *   pnpm compte:test
 *
 *   1. pgTAP : `pnpm serveur:test:sql` (serveur/tests/sql/, une base jetable, rôles et migrations
 *      joués comme en production) ;
 *   2. le serveur : `pnpm serveur:test` (Vitest, serveur/test/) ;
 *   3. le Studio contre le serveur : les tests de site-src/studio/compte/ avec
 *      `FACTURX_SERVEUR_TESTS=1` (le serveur démarré par `siteDeTest()`, dont
 *      serveur.integration.test.ts, les émissions, le suivi, les relances, l'import et la
 *      suppression réels). Un fichier après l'autre : emission-gel.test.ts mesure le temps d'une
 *      émission, qui ne doit pas partager la machine avec d'autres rendus de PDF. Le SDK doit être
 *      construit (`pnpm build`). Avec `VERAPDF=1` (et veraPDF dans le PATH), les PDF émis passent
 *      aussi veraPDF.
 *
 * Le code de sortie est celui de la première étape en échec. Une étape qui n'exécute aucun test (un
 * dossier absent, vide ou mal nommé, des tests tous sautés) fait sortir en 1 : un tel passage
 * n'éprouve rien, et ne doit pas paraître vert, en CI comme ici.
 *
 * La production actuelle tourne encore sur Supabase : ses tests passent par
 * `pnpm compte:test:supabase` jusqu'à la bascule.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Les couleurs ANSI, que les outils impriment même dans un tube quand l'environnement le demande. */
const COULEURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Le nombre de tests qu'une étape a exécutés, lu dans le bilan qu'elle imprime : `Tests=N` de
 * pg_prove, `N passed | M failed` de `deno test` (sans ses étapes ni les tests filtrés ; pour
 * `compte:test:supabase`), `Tests  N passed | M failed | K skipped` de Vitest (sans les sautés). Un
 * bilan introuvable compte pour zéro.
 */
export function testsExecutes(etape, sortie) {
  const texte = sortie.replace(COULEURS, '');
  const dernier = (motif) => [...texte.matchAll(motif)].at(-1);
  if (etape === 'pgtap') return Number(dernier(/\bFiles=\d+, Tests=(\d+)/g)?.[1] ?? 0);
  if (etape === 'deno') {
    const bilan = dernier(/\| (\d+) passed(?: \(\d+ steps?\))? \| (\d+) failed/g);
    return bilan ? Number(bilan[1]) + Number(bilan[2]) : 0;
  }
  const ligne = dernier(/^\s*Tests\s+(.*)$/gm)?.[1] ?? '';
  const nombre = (mot) => Number(ligne.match(new RegExp(`(\\d+) ${mot}`))?.[1] ?? 0);
  return nombre('passed') + nombre('failed');
}

/**
 * Lance une étape, relaie sa sortie, et rend son code et le nombre de tests qu'elle a exécutés
 * (`testsExecutes`). Seule la fin de la sortie est gardée : le bilan y est.
 */
function etape(nom, commande, args, env = {}) {
  return new Promise((resolve, reject) => {
    const enfant = spawn(commande, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let fin = '';
    for (const flux of ['stdout', 'stderr']) {
      enfant[flux].on('data', (morceau) => {
        process[flux].write(morceau);
        fin = (fin + morceau.toString('utf8')).slice(-65_536);
      });
    }
    enfant.once('error', reject);
    enfant.once('close', (code) => resolve({ code: code ?? 1, tests: testsExecutes(nom, fin) }));
  });
}

/**
 * Le code de sortie d'une étape finie : le sien s'il est en échec, 1 si elle n'a exécuté aucun test
 * (avec le message qui le dit), 0 sinon.
 */
function verdict(nom, { code, tests }) {
  if (code !== 0) return code;
  if (tests > 0) {
    console.log(`compte:test — ${nom} : ${tests} tests exécutés.`);
    return 0;
  }
  console.error(
    `compte:test — l'étape ${nom} n'a exécuté aucun test (dossier, fichiers ou filtre à vérifier) : échec.`,
  );
  return 1;
}

async function main() {
  const etapes = [
    ['pgtap', 'pnpm', ['--silent', 'serveur:test:sql']],
    ['vitest', 'pnpm', ['--silent', 'serveur:test']],
    [
      'vitest',
      'pnpm',
      [
        'exec',
        'vitest',
        'run',
        '--config',
        'vitest.site.config.mts',
        '--no-file-parallelism',
        'site-src/studio/compte',
      ],
      { FACTURX_SERVEUR_TESTS: '1' },
    ],
  ];
  for (const [nom, commande, args, env] of etapes) {
    console.log(`compte:test — ${commande} ${args.join(' ')}`);
    const code = verdict(nom, await etape(nom, commande, args, env));
    if (code !== 0) return code;
  }
  return 0;
}

// Lancé, pas importé (les tests importent `testsExecutes`).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
