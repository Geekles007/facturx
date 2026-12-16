/**
 * L'authentification de `/v1` : `Authorization: Bearer fx_live_…` ou `fx_test_…`. La clé est cherchée
 * par son empreinte SHA-256 ; absente, mal formée, inconnue ou révoquée, elle donne la même réponse
 * (401 `CLE`, un seul message) sans dire laquelle. Le compte est celui de l'entreprise de la clé, et
 * son auteur (`cree_par`) tient lieu d'utilisateur pour la confirmation de l'adresse, comme `contexte`.
 */
import type { MiddlewareHandler } from 'hono';
import type { Dependances } from '../app.js';
import { systeme } from '../db.js';
import { empreinteDe, type ModeCle } from './cles.js';
import { erreurApi } from './erreurs.js';

export interface Appelant {
  cleId: string;
  entrepriseId: string;
  mode: ModeCle;
  /** L'auteur de la clé. */
  creePar: string;
  /** Les 12 premiers caractères de la clé : tout ce que les journaux en gardent. */
  prefixe: string;
}

export type EnvApi = { Variables: { appelant: Appelant } };

const FORME_CLE = /^fx_(live|test)_[0-9A-Za-z]{43}$/;

const MESSAGE_CLE = 'Clé d’API absente, inconnue ou révoquée.';

interface LigneCle {
  id: string;
  entreprise_id: string;
  mode: ModeCle;
  prefixe: string;
  cree_par: string;
  confirme: boolean;
  suppression: boolean;
}

export function exigerCle(deps: Pick<Dependances, 'sql'>): MiddlewareHandler<EnvApi> {
  return async (c, next) => {
    const entete = c.req.header('authorization') ?? '';
    const cle = /^Bearer (\S+)$/i.exec(entete)?.[1];
    if (!cle || !FORME_CLE.test(cle)) return erreurApi(401, 'CLE', MESSAGE_CLE);

    const [ligne] = await systeme(
      deps.sql,
      (q) => q<LigneCle[]>`
        select k.id, k.entreprise_id, k.mode, k.prefixe, k.cree_par,
               coalesce(u.email_verifie, false) as confirme,
               e.suppression_demandee_le is not null as suppression
          from public.cles_api k
          join public.entreprises e on e.id = k.entreprise_id
          left join public.utilisateurs u on u.id = k.cree_par
         where k.empreinte = ${Buffer.from(empreinteDe(cle))} and k.revoquee_le is null`,
    );
    if (!ligne) return erreurApi(401, 'CLE', MESSAGE_CLE);
    if (!ligne.confirme) {
      return erreurApi(403, 'NON_CONFIRME', 'Confirmez l’adresse du compte pour utiliser l’API.');
    }
    if (ligne.suppression) {
      return erreurApi(
        403,
        'SUPPRESSION',
        'La suppression du compte est demandée : annulez-la pour reprendre.',
      );
    }

    // Au plus une écriture par minute et par clé.
    await systeme(
      deps.sql,
      (q) => q`
        update public.cles_api set derniere_utilisation_le = now()
         where id = ${ligne.id}
           and (derniere_utilisation_le is null
                or derniere_utilisation_le < now() - interval '1 minute')`,
    );

    c.set('appelant', {
      cleId: ligne.id,
      entrepriseId: ligne.entreprise_id,
      mode: ligne.mode,
      creePar: ligne.cree_par,
      prefixe: ligne.prefixe,
    });
    await next();
  };
}
