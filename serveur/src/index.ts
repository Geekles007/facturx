import { serve } from '@hono/node-server';
import { creerApp } from './app.js';
import { brevoEnvoyeur } from './auth/courriels.js';
import { creerAuth, fermerAuth } from './auth/index.js';
import { lireConfig } from './config.js';
import { connecter } from './db.js';
import { s3Stockage } from './stockage.js';

const config = lireConfig();
const sql = connecter(config.databaseUrl);
const auth = creerAuth(config, sql, brevoEnvoyeur(config));
const app = creerApp({ config, sql, stockage: s3Stockage(config), auth });

const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, port }, () => {
  console.log(JSON.stringify({ serveur: 'demarre', port }));
});

// Coolify arrête le conteneur par SIGTERM : on ferme les pools avant de sortir.
process.on('SIGTERM', () => {
  void Promise.allSettled([sql.end({ timeout: 5 }), fermerAuth(auth)]).finally(() =>
    process.exit(0),
  );
});
