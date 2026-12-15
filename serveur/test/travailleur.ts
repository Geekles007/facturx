/**
 * Où les tests trouvent le travailleur des validations. Sous Vitest, le serveur est en TypeScript :
 * `scriptDuTravailleur()` désignerait `src/validateur-travailleur.js`, qui n'existe pas. Le
 * `globalSetup` (`construire-travailleur.ts`) le construit donc ici avec la config de tsup, comme
 * `dist/` ; sous `node_modules/`, le bundle résout ses dépendances externes (`saxon-js`…) comme le
 * serveur.
 */
export const DOSSIER_TRAVAILLEUR = new URL(
  '../node_modules/.cache/facturx-travailleur/',
  import.meta.url,
);

export const TRAVAILLEUR_DE_TEST = new URL('validateur-travailleur.js', DOSSIER_TRAVAILLEUR);
