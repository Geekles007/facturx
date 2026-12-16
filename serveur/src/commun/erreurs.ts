/**
 * Les réponses des fonctions (spec § 13) : un succès en JSON, ou une erreur `{ code, message,
 * details? }` avec le statut du tableau. Le format est celui de `app.ts`.
 *
 * Une fonction lève la `Response` d'une erreur (`throw erreur(…)`) là où elle la constate, y compris
 * au fond d'une transaction, que la levée annule. `traiter` la rend telle quelle ; toute autre
 * exception devient un 500 `INTERNE` au message générique (`erreurInterne`, le même que celui de
 * l'application), avec un identifiant de requête, et son détail ne va qu'aux journaux.
 *
 * Pas de CORS : le Studio parle au serveur depuis la même origine.
 */
import { type CodeErreur, erreurInterne } from '../app.js';

export type { CodeErreur } from '../app.js';

/**
 * Une anomalie au format des `Issue` du SDK : le Studio ouvre l'onglet Contrôle sur `path`. `details`,
 * facultatif, dit ce que le Studio peut redire dans sa langue (un logo trop grand : ses dimensions
 * et le plafond).
 */
export interface Anomalie {
  code: string;
  path: string;
  message: string;
  details?: Record<string, unknown>;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function erreur(
  status: number,
  code: CodeErreur,
  message: string,
  details?: unknown,
): Response {
  return json(details === undefined ? { code, message } : { code, message, details }, status);
}

/** 422 `ANOMALIES`, la liste dans `details`. */
export function anomalies(liste: readonly Anomalie[], message: string): Response {
  return erreur(422, 'ANOMALIES', message, liste);
}

/** Le gestionnaire d'une fonction, ses erreurs levées rendues au format du § 13. */
export function traiter(
  gestionnaire: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      return await gestionnaire(req);
    } catch (e) {
      if (e instanceof Response) return e;
      return erreurInterne(e);
    }
  };
}
