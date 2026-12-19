import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Sql } from 'postgres';
import { routesApi } from './api/index.js';
import {
  type Auth,
  CHEMIN_RELAIS,
  effacerTemoin,
  exigerSession,
  lireSession,
  TEMOIN,
  type Utilisateur,
} from './auth/index.js';
import type { Config } from './config.js';
import { operateur } from './operateur/route.js';
import { exigerOrigine } from './origine.js';
import { api } from './routes/donnees/api.js';
import { brouillons } from './routes/donnees/brouillons.js';
import { catalogue } from './routes/donnees/catalogue.js';
import { compte, entreprise } from './routes/donnees/entreprise.js';
import { exporter } from './routes/donnees/export.js';
import { factures } from './routes/donnees/factures.js';
import { fichiers } from './routes/donnees/fichiers.js';
import { suivi } from './routes/donnees/suivi.js';
import * as emettre from './routes/emettre.js';
import * as importer from './routes/importer.js';
import * as relancer from './routes/relancer.js';
import * as suppression from './routes/suppression.js';
import type { Stockage } from './stockage.js';
import type { ValidateurDeFichiers } from './validateur.js';

/** Les routes GET de Better Auth qui lisent un jeton dans l'adresse, fermées (voir `creerApp`). */
const ROUTES_A_JETON = /^\/serveur\/auth\/(verify-email|reset-password)(\/|$)/i;

/**
 * Le code d'erreur de Better Auth au retour de Google, et le code du Studio qu'il devient
 * (`#action=google-erreur&code=…`). Tout ce qui n'y figure pas est `AUTRE`.
 */
const CODES_RELAIS: Readonly<Record<string, string>> = {
  access_denied: 'ANNULE',
  signup_disabled: 'AUCUN_COMPTE',
  INSCRIPTIONS_FERMEES: 'INSCRIPTIONS_FERMEES',
  ADRESSE_NON_VERIFIEE: 'ADRESSE_NON_VERIFIEE',
  // L'état OAuth absent, périmé, illisible ou qui ne correspond pas (Better Auth 1.7.30).
  state_not_found: 'ETAT',
  state_mismatch: 'ETAT',
  state_invalid: 'ETAT',
  please_restart_the_process: 'ETAT',
};

/** Ce que les routes reçoivent ; les champs s'ajoutent tâche après tâche. */
export interface Dependances {
  config: Config;
  sql: Sql;
  stockage: Stockage;
  auth: Auth;
  /** Les jeux de règles officiels de `POST /v1/validations`. */
  validateur: ValidateurDeFichiers;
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
  | 'ENVOI'
  // Une règle de la base refuse l'écriture (routes de données : paiement excessif, recul de la numérotation…).
  | 'REGLE'
  // Les fichiers de l'entreprise : un chemin refusé, un fichier refusé (type, taille, dimensions).
  | 'CHEMIN'
  | 'FICHIER'
  // L'API par clé (`/v1`) : clé, offre et quotas, idempotence, profil, fichiers à valider.
  | 'CLE'
  | 'ABONNEMENT'
  | 'QUOTA'
  | 'IDEMPOTENCE'
  | 'PROFIL'
  | 'TAILLE'
  | 'TYPE'
  | 'AUCUN_XML'
  | 'XML_ILLISIBLE'
  | 'FORMAT_INCONNU'
  | 'DELAI';

/** Les codes d'erreur d'une surface (Studio, `/v1`) par statut HTTP, et celui de tout autre statut. */
export interface CodesParStatut {
  codes: Readonly<Partial<Record<number, CodeErreur>>>;
  /** Le code d'un statut absent de `codes`. */
  sinon: (statut: number) => CodeErreur;
}

/** Ceux du Studio (`/serveur`) : un corps refusé, quel que soit son motif, est `CORPS`. */
export const CODES_DU_STUDIO: CodesParStatut = {
  codes: {
    400: 'CORPS',
    413: 'CORPS',
    415: 'CORPS',
    401: 'SESSION',
    403: 'DROITS',
    404: 'INTROUVABLE',
    405: 'METHODE',
    429: 'LIMITE',
  },
  sinon: (statut) => (statut >= 500 ? 'INTERNE' : 'REQUETE'),
};

/**
 * Le code d'une `HTTPException` de Hono (un corps trop gros, un JSON illisible…), selon son statut :
 * la règle est la même partout, chaque surface a sa table (`CODES_DU_STUDIO`, celle de `/v1`).
 */
export function codeDuStatut(statut: number, table: CodesParStatut = CODES_DU_STUDIO): CodeErreur {
  return table.codes[statut] ?? table.sinon(statut);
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

/**
 * Monte un gestionnaire `(req) => Response` des routes de comptes. Le gestionnaire lit lui-même la
 * session (`contexte`) et ne peut rien poser sur sa réponse : c'est ici, une fois pour toutes, que les
 * `Set-Cookie` de Better Auth (session prolongée) sont recopiés sur elle, et que le cookie témoin est
 * effacé quand il n'y a plus de session, comme le fait `session(c)` pour les routes de données.
 */
function monter(deps: Dependances, gestionnaire: (req: Request) => Promise<Response>) {
  return async (c: Context<EnvServeur>): Promise<Response> => {
    const { utilisateur, cookies } = await lireSession(deps.auth, c.req.raw.headers);
    const reponse = await gestionnaire(c.req.raw);
    // Une copie : les en-têtes d'une `Response` rendue par un gestionnaire ne sont pas toujours modifiables.
    const sortie = new Response(reponse.body, reponse);
    for (const v of cookies) sortie.headers.append('set-cookie', v);
    if (!utilisateur && getCookie(c, TEMOIN)) sortie.headers.append('set-cookie', effacerTemoin());
    return sortie;
  };
}

export function creerApp(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.use('/serveur/*', exigerOrigine(deps.config));
  app.use('/serveur/*', async (c, next) => {
    c.set('auth', deps.auth);
    await next();
  });

  // Le retour d'une erreur OAuth : Better Auth y redirige (`errorCallbackURL` du Studio, ou
  // `onAPIError.errorURL`) avec `?error=…`. Elle rend le Studio, jamais une page d'erreur ; seuls un code
  // de la table et la langue (`en` ou, sinon, le français) en sortent, pas la description de Google.
  app.get(CHEMIN_RELAIS, (c) => {
    const code =
      (Object.hasOwn(CODES_RELAIS, c.req.query('error') ?? '') &&
        CODES_RELAIS[c.req.query('error') as string]) ||
      'AUTRE';
    const chemin = c.req.query('langue') === 'en' ? '/en/studio/' : '/studio/';
    return c.redirect(`${deps.config.facturxOrigine}${chemin}#action=google-erreur&code=${code}`);
  });

  // Les fournisseurs de connexion disponibles : le Studio n'affiche le bouton Google que s'il l'est.
  app.get('/serveur/connexion/fournisseurs', (c) =>
    c.json({ google: Boolean(deps.config.google) }),
  );

  // Les liens des courriels portent leur jeton dans le fragment du Studio : il ne doit pas non plus
  // figurer dans l'adresse d'une requête (journaux d'accès du site). Le Studio le poste ici ; la
  // vérification est celle de Better Auth (`verify-email`), rejouée en interne, avec ses réponses,
  // ses codes, le courriel du second temps d'un changement d'adresse et aucune connexion automatique.
  app.post('/serveur/auth/verifier', async (c) => {
    // Un `langue` du corps (Studio d'avant D76) est ignoré : la langue est celle du compte.
    const corps = (await c.req.json().catch(() => undefined)) as { jeton?: unknown } | undefined;
    const jeton = corps?.jeton;
    if (typeof jeton !== 'string' || jeton === '' || jeton.length > 4096) {
      return c.json({ code: 'CORPS', message: 'Jeton manquant.' }, 400);
    }
    const url = new URL('/serveur/auth/verify-email', c.req.url);
    url.searchParams.set('token', jeton);
    const entetes = new Headers(c.req.raw.headers);
    entetes.delete('content-type');
    entetes.delete('content-length');
    return deps.auth.handler(new Request(url, { method: 'GET', headers: entetes }));
  });

  // Les routes GET de Better Auth qui prennent un jeton dans l'adresse : aucun lien ne les vise plus
  // (le jeton est dans le fragment, posté à `/verifier` ou à `reset-password`), et une adresse qui
  // en porte un finirait dans les journaux d'accès du proxy. Elles répondent comme une adresse
  // inconnue, et le jeton n'est pas consommé.
  // Tout chemin qui commence par l'une d'elles (barre finale, sous-chemin, casse) : le routeur de
  // Better Auth ne les distingue pas toutes.
  app.on(['GET', 'HEAD'], '/serveur/auth/*', async (c, next) => {
    if (ROUTES_A_JETON.test(c.req.path)) return c.notFound();
    await next();
  });

  // Better Auth répond lui-même, à son format d'erreur (`{ code, message }`, ses codes).
  app.on(['GET', 'POST'], '/serveur/auth/*', (c) => deps.auth.handler(c.req.raw));

  // Les routes de comptes (spec § 7, § 9, § 12), reprises des Edge Functions.
  app.post('/serveur/emettre', monter(deps, emettre.gestionnaire(deps)));
  app.post('/serveur/importer', monter(deps, importer.gestionnaire(deps)));
  app.post('/serveur/relancer', monter(deps, relancer.gestionnaire(deps)));
  app.post('/serveur/compte/suppression', monter(deps, suppression.gestionnaire(deps)));

  // Les routes de données : la session exigée, puis chaque requête sous la RLS (`enTantQue`).
  app.get('/serveur/compte', exigerSession, compte(deps));
  app.use('/serveur/donnees/*', exigerSession);
  for (const routes of [
    entreprise,
    brouillons,
    catalogue,
    factures,
    suivi,
    exporter,
    fichiers,
    api,
  ]) {
    app.route('/serveur/donnees', routes(deps));
  }

  // La page d'activité de l'éditeur : 404 pour tout autre visiteur, donc sans `exigerSession`.
  app.get('/serveur/operateur', operateur(deps));

  app.get('/serveur/sante', async (c) => {
    try {
      await deps.sql`select 1`;
      return c.json({ base: 'ok' });
    } catch (e) {
      console.error(JSON.stringify({ sante: 'base', erreur: resumer(e) }));
      return c.json({ base: 'indisponible' }, 503);
    }
  });

  // L'API publique par clé, hors de `/serveur` : pas d'`Origin`, ses erreurs à son format.
  app.route('/v1', routesApi(deps));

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
