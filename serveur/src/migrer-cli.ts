/**
 * `pnpm serveur:migrer` (et `node dist/migrer-cli.js` dans l'image) : applique `serveur/migrations/`
 * avec le rôle `facturx_proprietaire` (`DATABASE_URL_PROPRIETAIRE`). En production, c'est le service
 * `migrer` de `serveur/coolify.compose.yml`, seul à recevoir cette URL, avant le démarrage du
 * serveur. Elle n'entre pas dans la `Config` du serveur, qui ne se connecte jamais en propriétaire.
 */
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { migrer } from './migrer.ts';

const url = process.env.DATABASE_URL_PROPRIETAIRE;
if (!url) {
  console.error("Variable d'environnement manquante : DATABASE_URL_PROPRIETAIRE");
  process.exit(1);
}

const sql = postgres(url, { onnotice: () => {}, max: 2 });
try {
  const appliquees = await migrer(sql, fileURLToPath(new URL('../migrations/', import.meta.url)));
  for (const nom of appliquees) console.log(`migration appliquée : ${nom}`);
  if (appliquees.length === 0) console.log('aucune migration à appliquer');
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
