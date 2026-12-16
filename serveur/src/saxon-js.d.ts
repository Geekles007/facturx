/** Déclarations minimales de `saxon-js` (le paquet n'a pas de types), limitées à ce que le serveur en fait. */
declare module 'saxon-js' {
  interface TransformOptions {
    stylesheetInternal?: unknown;
    stylesheetBaseURI?: string;
    sourceText?: string;
    destination?: 'serialized';
  }
  const SaxonJS: {
    transform(options: TransformOptions, execution: 'sync'): { principalResult: unknown };
  };
  export default SaxonJS;
}
