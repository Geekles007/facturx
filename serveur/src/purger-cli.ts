/**
 * `node dist/purger-cli.js` : la purge de nuit (`purger.ts`), lancée chaque nuit par une tâche planifiée
 * de Coolify dans le conteneur du serveur, avec les variables d'environnement du serveur. Elle écrit une
 * seule ligne JSON de bilan sur la sortie standard (`{ comptes, orphelins, suspects, echecs }`, jamais une adresse
 * ni un secret) et sort avec le code 0, ou 1 si une étape a échoué (le détail est dans le journal,
 * sur la sortie d'erreur) : le reste est fait, la passe suivante reprend.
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

try {
  const config = lireConfig();
  const sql = connecter(config.databaseUrl);
  try {
    const bilan = await purger({ sql, stockage: s3Stockage(config) });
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
