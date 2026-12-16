/**
 * `node dist/purger-cli.js` : la purge de nuit (`purger.ts`), lancée chaque nuit par une tâche planifiée
 * de Coolify dans le conteneur du serveur, avec les variables d'environnement du serveur. Elle écrit une
 * seule ligne JSON de bilan sur la sortie standard (`{ comptes, orphelins, suspects, echecs }`, jamais une adresse
 * ni un secret) et sort avec le code 0, ou 1 si une étape a échoué (le détail est dans le journal,
 * sur la sortie d'erreur) : le reste est fait, la passe suivante reprend.
 *
 * `--entreprise <id>` : une passe ciblée, qui ne purge que cette entreprise si elle est échue (le compte
 * de test de la bascule, docs/compte.md, 12.4, 4) ; voir `purger.ts`. Un identifiant illisible, ou tout
 * autre argument : code 2, rien n'est fait.
 */
import { lireConfig } from './config.ts';
import { connecter } from './db.ts';
import { purger } from './purger.ts';
import { s3Stockage } from './stockage.ts';

/** Une seule ligne de bilan sur la sortie standard, quoi qu'il arrive ensuite. */
let bilanEcrit = false;
function ecrireBilan(bilan: object): void {
  if (bilanEcrit) return;
  bilanEcrit = true;
  console.log(JSON.stringify(bilan));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Rien, ou `--entreprise <uuid>` exactement. Tout autre argument (un drapeau mal tapé, un identifiant
 * illisible) : la ligne d'usage, code 2, rien n'est fait. Un `--entreprises` ignoré lancerait une
 * passe complète.
 */
function lireEntreprise(args: string[]): string | undefined {
  if (args.length === 0) return undefined;
  const [drapeau, id] = args;
  if (args.length === 2 && drapeau === '--entreprise' && id !== undefined && UUID.test(id))
    return id;
  console.error('usage : purger-cli.js [--entreprise <identifiant de l’entreprise>]');
  process.exit(2);
}
const entreprise = lireEntreprise(process.argv.slice(2));

try {
  const config = lireConfig();
  const sql = connecter(config.databaseUrl);
  try {
    const bilan = await purger(
      { sql, stockage: s3Stockage(config) },
      new Date(),
      entreprise === undefined ? {} : { entreprise },
    );
    ecrireBilan(bilan);
    if (bilan.echecs > 0) process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
} catch (e) {
  // Ni le message (il peut citer une valeur de la base ou de l'environnement) ni la pile : le nom et
  // le code de l'erreur suffisent à la retrouver.
  const err = e as { name?: unknown; code?: unknown };
  console.error(JSON.stringify({ purger: 'échec', erreur: { nom: err?.name, code: err?.code } }));
  ecrireBilan({ comptes: 0, orphelins: 0, suspects: 0, echecs: 1 });
  process.exitCode = 1;
}
