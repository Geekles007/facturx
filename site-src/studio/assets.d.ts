/** Profil ICC chargé tel quel par esbuild (`loader: binary`). */
declare module '*.icc' {
  const bytes: Uint8Array;
  export default bytes;
}

/**
 * Le compte est-il offert ? Injecté par esbuild à la construction (`define` de scripts/build-site.mjs) :
 * vrai quand `FACTURX_COMPTE=1`. Faux sinon : le Studio reste local.
 */
declare const __FACTURX_COMPTE__: boolean;
