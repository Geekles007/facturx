import { defineConfig } from 'tsup';

// Quatre points d'entrée : le serveur (`dist/index.js`), les migrations (`dist/migrer-cli.js`, la
// commande de pré-déploiement de Coolify), la purge de nuit (`dist/purger-cli.js`, lancée par une
// tâche planifiée) et la migration depuis Supabase (`dist/migration-cli.js`, jouée à la bascule).
// Le code des tâches suivantes importe `site-src/shared/*.ts` par chemin relatif et le SDK par
// `facturx-sdk`, que les bundles embarquent ; les dépendances de `node_modules` restent externes.
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'migrer-cli': 'src/migrer-cli.ts',
    'purger-cli': 'src/purger-cli.ts',
    'migration-cli': 'src/migration/cli.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: false,
  clean: true,
  dts: false,
  // Le SDK du dépôt est embarqué (sa version est consignée sur les factures) ; ses dépendances npm
  // et celles du serveur restent externes.
  noExternal: ['facturx-sdk'],
});
