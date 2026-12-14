import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { Config } from './config.js';
import type { Stockage } from './stockage.js';

/** Ce que les routes reçoivent ; les champs s'ajoutent tâche après tâche. */
export interface Dependances {
  config: Config;
  sql: Sql;
  stockage: Stockage;
}

/** Le format d'erreur du Studio : `{ code, message, details? }`. */
export type CodeErreur = 'INTERNE';

/**
 * Ce qu'une exception imprévue laisse dans les journaux : son nom, son code (SQLSTATE d'une erreur
 * Postgres), son message et sa pile. Ni la requête, ni ses en-têtes, ni son corps, ni le détail
 * d'une erreur Postgres, qui peut citer des valeurs.
 */
export function resumer(e: unknown): Record<string, unknown> {
  if (!(e instanceof Error)) return { type: typeof e };
  return { nom: e.name, code: (e as { code?: unknown }).code, message: e.message, pile: e.stack };
}

export function creerApp(deps: Dependances): Hono {
  const app = new Hono();

  app.get('/serveur/sante', async (c) => {
    try {
      await deps.sql`select 1`;
      return c.json({ base: 'ok' });
    } catch (e) {
      console.error(JSON.stringify({ sante: 'base', erreur: resumer(e) }));
      return c.json({ base: 'indisponible' }, 503);
    }
  });

  // Une exception imprévue devient un 500 `INTERNE` au message générique, avec un identifiant de
  // requête ; son détail ne va qu'aux journaux, en une ligne JSON.
  app.onError((e, c) => {
    const requete = crypto.randomUUID();
    console.error(JSON.stringify({ requete, erreur: resumer(e) }));
    return c.json(
      {
        code: 'INTERNE' satisfies CodeErreur,
        message: 'Erreur interne du serveur. Réessayez ; si elle persiste, citez cet identifiant.',
        details: { requete },
      },
      500,
    );
  });

  return app;
}
