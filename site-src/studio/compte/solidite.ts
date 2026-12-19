/**
 * La solidité d'un mot de passe, de 0 à 4, calculée dans le navigateur, sans bibliothèque : elle
 * informe la personne qui le choisit, elle ne bloque rien. Seule la longueur minimale
 * (`MOT_DE_PASSE_MIN`) est une règle, vérifiée à l'envoi.
 *
 * 0 : vide ou trop court ; ensuite 1 point de départ, un de plus à 12 et à 16 caractères, un de plus
 * à 2 et à 3 familles (minuscules, majuscules, chiffres, autres), sans dépasser 4. Un même caractère
 * sur plus de la moitié de la saisie (« aaaaaaaaaaaa ») plafonne à 1.
 */

import { MOT_DE_PASSE_MIN } from './index.js';

export type Solidite = 0 | 1 | 2 | 3 | 4;

const FAMILLES = [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{Ll}\p{Lu}\p{Nd}]/u];

export function solidite(motDePasse: string): Solidite {
  const caracteres = [...motDePasse];
  if (caracteres.length < MOT_DE_PASSE_MIN) return 0;
  const occurrences = new Map<string, number>();
  for (const c of caracteres) occurrences.set(c, (occurrences.get(c) ?? 0) + 1);
  if (Math.max(...occurrences.values()) * 2 > caracteres.length) return 1;
  const familles = FAMILLES.filter((famille) => famille.test(motDePasse)).length;
  const points =
    1 +
    Number(caracteres.length >= 12) +
    Number(caracteres.length >= 16) +
    Number(familles >= 2) +
    Number(familles >= 3);
  return Math.min(points, 4) as Solidite;
}
