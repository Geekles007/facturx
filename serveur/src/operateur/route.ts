/**
 * `GET /serveur/operateur` : la page d'activité, réservée aux comptes de `FACTURX_OPERATEURS`. Tout
 * autre visiteur (sans session, hors liste, liste vide) reçoit la réponse d'une adresse inconnue.
 */
import type { Context } from 'hono';
import type { Dependances, EnvServeur } from '../app.ts';
import { session } from '../auth/index.ts';
import { lireActivite } from './activite.ts';
import { pageActivite } from './page.ts';

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function operateur(deps: Dependances) {
  return async (c: Context<EnvServeur>) => {
    const utilisateur = await session(c);
    if (!utilisateur || !deps.config.operateurs.includes(utilisateur.userId)) return c.notFound();
    const activite = await lireActivite(deps.sql, new Date());
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex');
    c.header('Content-Security-Policy', CSP);
    return c.html(pageActivite(activite));
  };
}
