import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Le compte est offert à la construction (`FACTURX_COMPTE=1`) ; les tests n'en ont aucun. Le projet
  // Supabase, injecté jusqu'à la fin de la sortie de Supabase, non plus.
  define: {
    __FACTURX_COMPTE__: 'false',
    __FACTURX_SUPABASE_URL__: '""',
    __FACTURX_SUPABASE_KEY__: '""',
  },
  // Le Studio est en TSX avec Preact (tsconfig.site.json) : un test qui importe un module `.tsx`
  // le compile de même, et non pour React.
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  // Le Studio importe le profil sRGB comme des octets (`loader: binary` d'esbuild à la construction) ;
  // les tests le chargent de la même façon.
  plugins: [
    {
      name: 'octets-icc',
      load(id) {
        if (!id.endsWith('.icc')) return undefined;
        return `export default new Uint8Array([${[...readFileSync(id)].join(',')}]);`;
      },
    },
  ],
  test: {
    include: ['site-src/**/*.test.ts', 'site-src/**/*.test.tsx', 'scripts/**/*.test.mjs'],
    environment: 'node',
  },
});
