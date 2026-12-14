/**
 * Qui appelle, pour quelle entreprise, et quel jour il est.
 *
 * La session est celle de Better Auth, lue dans le cookie de la requête (`lireSession`) : une session
 * révoquée, expirée ou d'un compte supprimé n'y passe pas. L'entreprise est celle du compte dans
 * `membres`, jamais une entreprise lue dans le corps de la requête (spec § 11). Sans session, c'est
 * ici que se répond le 401 `SESSION` du § 13.
 */
import type { Dependances } from '../app.js';
import { lireSession } from '../auth/index.js';
import type { Config } from '../config.js';
import { systeme } from '../db.js';
import { aujourdhuiParis } from './dates.js';
import { erreur } from './erreurs.js';

export interface Contexte {
  userId: string;
  email: string;
  /** L'adresse du compte est confirmée (`email_verifie`). */
  confirme: boolean;
  entrepriseId: string;
  /** La suppression du compte a été demandée (spec § 12) : émettre, importer et relancer sont refusés. */
  suppressionDemandee: boolean;
}

/** Le contexte de la requête ; lève une `Response` 401 `SESSION` ou 403 `DROITS`. */
export async function contexte(
  req: Request,
  deps: Pick<Dependances, 'auth' | 'sql'>,
): Promise<Contexte> {
  const { utilisateur } = await lireSession(deps.auth, req.headers);
  if (!utilisateur) throw erreur(401, 'SESSION', 'Session absente ou expirée : reconnectez-vous.');

  // Une entreprise par compte en v1 ; l'ordre ne fait que rendre le choix déterministe.
  const [membre] = await systeme(
    deps.sql,
    (q) => q<{ entreprise_id: string; suppression: boolean }[]>`
      select m.entreprise_id, e.suppression_demandee_le is not null as suppression
        from public.membres m
        join public.entreprises e on e.id = m.entreprise_id
       where m.user_id = ${utilisateur.userId}
       order by m.cgu_acceptees_le, m.entreprise_id
       limit 1`,
  );
  if (!membre) throw erreur(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');

  return {
    userId: utilisateur.userId,
    email: utilisateur.email,
    confirme: utilisateur.confirme,
    entrepriseId: membre.entreprise_id,
    suppressionDemandee: membre.suppression,
  };
}

/**
 * Lève 403 `SUPPRESSION` pendant le délai de grâce de la suppression du compte (spec § 12) : `emettre`,
 * `importer` et `relancer` écrivent des données qui vont disparaître, et le Studio n'offre plus que
 * l'export et l'annulation. `annuler` (fonction `supprimer-compte`) lève le refus. `sans` dit ce que le
 * refus laisse intact, comme les autres refus de chaque fonction.
 */
export function exigerCompteActif(ctx: Contexte, sans: string): void {
  if (ctx.suppressionDemandee) {
    throw erreur(
      403,
      'SUPPRESSION',
      `La suppression du compte est demandée : annulez-la pour reprendre. ${sans}.`,
    );
  }
}

/**
 * « Aujourd'hui » pour la fonction : la date de Paris. L'en-tête `x-facturx-aujourdhui` la remplace,
 * s'il porte une date ISO, à deux conditions : `FACTURX_TESTS` vaut `1` exactement (fichier .env local
 * et CI, jamais en production), et `NODE_ENV` n'est pas `production` — une garde de plus, au cas où
 * la variable y serait envoyée par erreur. Les tests y placent un 31 décembre ou un 2 janvier.
 */
export function aujourdhui(req: Request, config: Pick<Config, 'facturxTests'>): string {
  return aujourdhuiImpose(req, config) ?? aujourdhuiParis(new Date());
}

/**
 * Le jour que l'en-tête de test impose (voir `aujourdhui`), ou `undefined` : l'horloge est la vraie.
 * Une fonction qui fixe le jour sous un verrou (`relancer`) le lit dans la base à ce moment-là et ne
 * se sert de ceci que pour la substitution des tests.
 */
export function aujourdhuiImpose(
  req: Request,
  config: Pick<Config, 'facturxTests'>,
): string | undefined {
  if (!config.facturxTests || process.env.NODE_ENV === 'production') return undefined;
  const date = req.headers.get('x-facturx-aujourdhui');
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}
