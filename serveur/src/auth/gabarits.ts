/**
 * Les courriels du compte (spec § 6, D76) : confirmation de l'adresse, réinitialisation du mot de
 * passe et les deux temps du changement d'adresse, en français ou en anglais. Les textes et le cadre
 * sont ceux des modèles du compte (site-src/courriels/compte.ts, sur site-src/shared/courriel.ts), les
 * mêmes que Supabase envoie jusqu'à la bascule : seul le remplissage change, fait ici plutôt que par
 * le gabarit Go.
 *
 * Le serveur n'envoie ni lien de connexion ni code de réauthentification (`magic_link`,
 * `reauthentication` des modèles de Supabase) : Better Auth n'a ici ni l'un ni l'autre.
 */
import { courrielDuCompte, type ModeleALien } from '../../../site-src/courriels/compte.ts';
import type { Langue } from '../../../site-src/shared/courriel.ts';

export type { Langue };

export type Gabarit =
  /** L'inscription : confirmer l'adresse. */
  | 'confirmation'
  | 'reinitialisation'
  /** Le changement d'adresse, premier temps : l'ancienne adresse confirme la demande. */
  | 'changement-ancienne'
  /** Second temps : la nouvelle adresse se confirme ; l'adresse change alors. */
  | 'changement-nouvelle';

export interface Message {
  objet: string;
  html: string;
  texte: string;
}

/** Le modèle du compte de chaque courriel : les deux temps du changement disent la même chose. */
const MODELE: Record<Gabarit, ModeleALien> = {
  confirmation: 'confirmation',
  reinitialisation: 'recovery',
  'changement-ancienne': 'email_change',
  'changement-nouvelle': 'email_change',
};

/**
 * La langue des courriels d'un compte (D76) : l'anglais quand sa langue est `en`, le français sinon,
 * y compris pour un compte qui n'en a pas (`null`, repris de Supabase sans elle).
 */
export function langueDuCompte(langue: unknown): Langue {
  return langue === 'en' ? 'en' : 'fr';
}

/**
 * Le courriel `gabarit` en `langue`, avec `lien` (vers le Studio). `email` est l'adresse du compte ;
 * pour un changement d'adresse, l'ancienne, et `nouvelleAdresse` la nouvelle : les deux courriels du
 * changement les citent toutes deux.
 */
export function composer(
  gabarit: Gabarit,
  langue: Langue,
  {
    lien,
    email,
    nouvelleAdresse,
  }: { lien: string; email: string; nouvelleAdresse?: string | undefined },
): Message {
  return courrielDuCompte(MODELE[gabarit], langue, {
    lien,
    email,
    ...(nouvelleAdresse === undefined ? {} : { nouvelleAdresse }),
  });
}
