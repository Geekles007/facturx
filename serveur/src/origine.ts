/**
 * La protection des requêtes qui modifient quelque chose (spec § 5), en plus de `SameSite=Strict` :
 * toute méthode autre que GET ou HEAD doit porter l'en-tête `Origin` du site (`FACTURX_ORIGINE`),
 * sinon 403 `ORIGINE`. Monté sur `/serveur/*`, routes de Better Auth comprises.
 */
import type { MiddlewareHandler } from 'hono';
import type { CodeErreur } from './app.js';
import type { Config } from './config.js';

export function exigerOrigine(config: Config): MiddlewareHandler {
  return async (c, next) => {
    const methode = c.req.method;
    if (
      methode !== 'GET' &&
      methode !== 'HEAD' &&
      c.req.header('origin') !== config.facturxOrigine
    ) {
      return c.json(
        {
          code: 'ORIGINE' satisfies CodeErreur,
          message: 'Requête refusée : elle ne vient pas du site facturx.',
        },
        403,
      );
    }
    await next();
  };
}
