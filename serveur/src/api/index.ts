/**
 * `/v1`, l'API publique par clé. Montée hors de `/serveur` : pas de contrôle d'`Origin`, pas de
 * cookie. Les erreurs gardent le format de `/v1` (`erreurs.ts`) : un `onError` et un 404 à elle.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { type CodeErreur, type Dependances, resumer } from '../app.js';
import { systeme } from '../db.js';
import { type EnvApi, exigerCle } from './authentification.js';
import { compte } from './compte.js';
import { erreurApi, versErreurApi } from './erreurs.js';
import { compterAppel } from './limites.js';

/** Requêtes par minute et par clé, toutes routes. */
const REQUETES_PAR_MINUTE = 120;

/** Le code d'une `HTTPException` de Hono (corps trop gros, JSON illisible), selon son statut. */
function codeDuStatut(statut: number): CodeErreur {
  switch (statut) {
    case 400:
      return 'CORPS';
    case 413:
      return 'TAILLE';
    case 415:
      return 'TYPE';
    default:
      return 'REQUETE';
  }
}

export function routesApi(deps: Dependances): Hono<EnvApi> {
  const app = new Hono<EnvApi>();

  app.use('*', exigerCle(deps));
  app.use('*', async (c, next) => {
    const attente = await systeme(deps.sql, (q) =>
      compterAppel(q, c.get('appelant').cleId, 'minute', REQUETES_PAR_MINUTE, new Date()),
    );
    if (attente !== undefined) {
      return erreurApi(429, 'LIMITE', 'Trop de requêtes : réessayez dans quelques secondes.', {
        details: { retry_apres: attente },
      });
    }
    await next();
  });

  app.route('/', compte(deps));

  app.all('*', () => erreurApi(404, 'INTROUVABLE', 'Cette adresse n’existe pas.'));
  app.notFound(() => erreurApi(404, 'INTROUVABLE', 'Cette adresse n’existe pas.'));

  app.onError(async (e, c) => {
    if (e instanceof Response) return versErreurApi(e);
    if (e instanceof HTTPException && e.status < 500) {
      return erreurApi(e.status, codeDuStatut(e.status), e.message || 'Requête refusée.');
    }
    // Le journal ne garde de la clé que son préfixe, jamais un corps de requête.
    const requete = crypto.randomUUID();
    console.error(JSON.stringify({ requete, cle: c.get('appelant')?.prefixe, erreur: resumer(e) }));
    return erreurApi(
      500,
      'INTERNE',
      'Erreur interne du serveur. Réessayez ; si elle persiste, citez cet identifiant.',
      { details: { requete } },
    );
  });

  return app;
}
