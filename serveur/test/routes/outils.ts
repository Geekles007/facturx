/** Petits outils de test, sans la pile : de quoi lire une ligne ou un corps sans `undefined`. */

/** La première ligne d'un résultat ; lève s'il est vide (une requête qui devait rendre une ligne). */
export function premier<T>(lignes: readonly T[]): T {
  const [ligne] = lignes;
  if (ligne === undefined) throw new Error('aucune ligne');
  return ligne;
}

/** Une réponse dont `json()` rend un objet lu champ par champ (le corps des réponses de l'API). */
// biome-ignore lint/suspicious/noExplicitAny: corps de réponse JSON, lu champ par champ par les assertions
export type CorpsJson = Record<string, any>;

/** La première ligne et les suivantes ; lève si le résultat est vide. */
export function premierEtReste<T>(lignes: readonly T[]): [T, T[]] {
  return [premier(lignes), lignes.slice(1)];
}
