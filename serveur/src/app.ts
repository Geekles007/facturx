import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Sql } from 'postgres';
import type { Auth, Utilisateur } from './auth/index.js';
import type { Config } from './config.js';
import { exigerOrigine } from './origine.js';
import type { Stockage } from './stockage.js';

/** Ce que les routes reçoivent ; les champs s'ajoutent tâche après tâche. */
export interface Dependances {
  config: Config;
  sql: Sql;
  stockage: Stockage;
  auth: Auth;
}

/** Ce que les middlewares posent sur le contexte : Better Auth, puis l'utilisateur de la session. */
export interface EnvServeur {
  Variables: { auth: Auth; utilisateur: Utilisateur };
}

/** Le format d'erreur du Studio : `{ code, message, details? }`. */
export type CodeErreur =
  | 'SESSION'
  | 'ORIGINE'
  | 'INTROUVABLE'
  | 'CORPS'
  | 'DROITS'
  | 'METHODE'
  | 'LIMITE'
  | 'REQUETE'
  | 'INTERNE'
  // Les codes des fonctions (`commun/erreurs.ts`), repris de la spec des comptes (§ 13).
  | 'NON_CONFIRME'
  | 'SUPPRESSION'
  | 'BROUILLON_MODIFIE'
  | 'DATE'
  | 'DOUBLON'
  | 'PDF_DEJA_DEPOSE'
  | 'ANOMALIES'
  | 'ENVOI';

/** Le code d'une `HTTPException` de Hono (un corps trop gros, par exemple), selon son statut. */
function codeDuStatut(statut: number): CodeErreur {
  switch (statut) {
    case 400:
    case 413:
    case 415:
      return 'CORPS';
    case 401:
      return 'SESSION';
    case 403:
      return 'DROITS';
    case 404:
      return 'INTROUVABLE';
    case 405:
      return 'METHODE';
    case 429:
      return 'LIMITE';
    default:
      return statut >= 500 ? 'INTERNE' : 'REQUETE';
  }
}

/**
 * Ce qu'une exception imprévue laisse dans les journaux : son nom, son code (SQLSTATE d'une erreur
 * Postgres), son message et sa pile. Ni la requête, ni ses en-têtes, ni son corps, ni le détail
 * d'une erreur Postgres, qui peut citer des valeurs.
 */
export function resumer(e: unknown): Record<string, unknown> {
  if (!(e instanceof Error)) return { type: typeof e };
  return { nom: e.name, code: (e as { code?: unknown }).code, message: e.message, pile: e.stack };
}

/**
 * La réponse à une exception imprévue : un 500 `INTERNE` au message générique, avec un identifiant
 * de requête, dont le détail ne va qu'aux journaux, en une ligne JSON. Seul endroit qui l'écrit :
 * `onError` et `traiter` (`commun/erreurs.ts`) s'en servent.
 */
export function erreurInterne(e: unknown): Response {
  const requete = crypto.randomUUID();
  console.error(JSON.stringify({ requete, erreur: resumer(e) }));
  return Response.json(
    {
      code: 'INTERNE' satisfies CodeErreur,
      message: 'Erreur interne du serveur. Réessayez ; si elle persiste, citez cet identifiant.',
      details: { requete },
    },
    { status: 500 },
  );
}

export function creerApp(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.use('/serveur/*', exigerOrigine(deps.config));
  app.use('/serveur/*', async (c, next) => {
    c.set('auth', deps.auth);
    await next();
  });

  // Better Auth répond lui-même, à son format d'erreur (`{ code, message }`, ses codes).
  app.on(['GET', 'POST'], '/serveur/auth/*', (c) => deps.auth.handler(c.req.raw));

  app.get('/serveur/sante', async (c) => {
    try {
      await deps.sql`select 1`;
      return c.json({ base: 'ok' });
    } catch (e) {
      console.error(JSON.stringify({ sante: 'base', erreur: resumer(e) }));
      return c.json({ base: 'indisponible' }, 503);
    }
  });

  app.notFound((c) =>
    c.json(
      { code: 'INTROUVABLE' satisfies CodeErreur, message: 'Cette adresse n’existe pas.' },
      404,
    ),
  );

  // Une exception imprévue devient un 500 `INTERNE` (voir `erreurInterne`).
  app.onError((e, c) => {
    // Une erreur que Hono a levée exprès (corps trop gros, JSON illisible) garde son statut.
    if (e instanceof HTTPException && e.status < 500) {
      return c.json(
        { code: codeDuStatut(e.status), message: e.message || 'Requête refusée.' },
        e.status as ContentfulStatusCode,
      );
    }
    return erreurInterne(e);
  });

  return app;
}
