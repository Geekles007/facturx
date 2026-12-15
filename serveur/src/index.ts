import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { creerApp, resumer } from './app.js';
import { brevoEnvoyeur } from './auth/courriels.js';
import { creerAuth, fermerAuth } from './auth/index.js';
import { lireConfig } from './config.js';
import { connecter } from './db.js';
import { s3Stockage } from './stockage.js';
import { creerValidateur } from './validateur.js';

const config = lireConfig();
const sql = connecter(config.databaseUrl);
const auth = creerAuth(config, sql, brevoEnvoyeur(config));
// Les jeux de règles de `POST /v1/validations` : `/app/regles` dans l'image, ceux du site en local.
const validateur = creerValidateur(
  process.env.FACTURX_REGLES ??
    fileURLToPath(new URL('../../site/validateur/schemas', import.meta.url)),
);
// En production (ou quand le dossier est imposé), des règles absentes arrêtent le démarrage : sinon le
// conteneur passerait son contrôle de santé et chaque validation, décomptée, finirait en 500.
try {
  await validateur.prechauffer();
} catch (e) {
  console.error(JSON.stringify({ regles: 'indisponibles', erreur: resumer(e) }));
  if (process.env.NODE_ENV === 'production' || process.env.FACTURX_REGLES !== undefined) {
    process.exit(1);
  }
}
const app = creerApp({ config, sql, stockage: s3Stockage(config), auth, validateur });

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
