import { serve } from '@hono/node-server';
import { creerApp } from './app.js';
import { lireConfig } from './config.js';
import { connecter } from './db.js';
import { s3Stockage } from './stockage.js';

const config = lireConfig();
const sql = connecter(config.databaseUrl);
const app = creerApp({ config, sql, stockage: s3Stockage(config) });

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () => {
  console.log(JSON.stringify({ serveur: 'demarre', port }));
});

// Coolify arrête le conteneur par SIGTERM : on ferme le pool avant de sortir.
process.on('SIGTERM', () => {
  void sql.end({ timeout: 5 }).finally(() => process.exit(0));
});
