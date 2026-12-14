import { defineConfig } from 'tsup';

// Un seul fichier : les tâches suivantes importent `site-src/shared/*.ts` par chemin relatif et le
// SDK par `facturx-sdk`, que le bundle embarque ; les dépendances de `node_modules` restent externes.
export default defineConfig({
  entry: { index: 'src/index.ts' },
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
