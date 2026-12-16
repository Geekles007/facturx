/**
 * Le format d'erreur de `/v1` : `{ code, message, champ?, anomalies?, details? }`. Le cœur d'émission
 * lève des `Response` au format du Studio (`{ code, message, details? }`) ; `versErreurApi` les met
 * au format de l'API : `champ` (chemin pointé) accompagne `CORPS`, `anomalies` remplace le `details`
 * d'`ANOMALIES`, `details` garde le reste.
 */
import type { CodeErreur } from '../app.js';

interface Extra {
  champ?: string;
  anomalies?: unknown;
  details?: unknown;
}

const JSON_UTF8 = 'application/json; charset=utf-8';

/** Les secondes d'attente que disent les `details` d'un 429 ; 60 si rien d'exploitable. */
function secondesAvantReprise(d: { retry_apres?: unknown; reessayerApres?: unknown } | undefined) {
  if (typeof d?.retry_apres === 'number') return d.retry_apres;
  if (typeof d?.reessayerApres === 'string') {
    const t = Date.parse(d.reessayerApres);
    if (!Number.isNaN(t)) return Math.max(1, Math.ceil((t - Date.now()) / 1000));
  }
  return 60;
}

/**
 * Une erreur de l'API. Un 429 porte `Retry-After` : les secondes de `details.retry_apres` (le limiteur de l'API), sinon celles qui restent jusqu'à la
 * date ISO `details.reessayerApres` (celle du cœur), au moins 1 ; 60 à défaut.
 */
export function erreurApi(
  statut: number,
  code: CodeErreur,
  message: string,
  extra: Extra = {},
): Response {
  const corps: Record<string, unknown> = { code, message };
  if (extra.champ !== undefined) corps.champ = extra.champ;
  if (extra.anomalies !== undefined) corps.anomalies = extra.anomalies;
  if (extra.details !== undefined) corps.details = extra.details;
  const entetes = new Headers({ 'content-type': JSON_UTF8 });
  if (statut === 429) {
    const d = extra.details as { retry_apres?: unknown; reessayerApres?: unknown } | undefined;
    entetes.set('retry-after', String(secondesAvantReprise(d)));
  }
  return new Response(JSON.stringify(corps), { status: statut, headers: entetes });
}

/**
 * Une `Response` levée par le cœur, au format de `/v1` ; une réponse illisible est rendue telle
 * quelle, et une erreur que l'API a déjà mise au format (`champ` ou `anomalies`) les garde.
 */
export async function versErreurApi(r: Response): Promise<Response> {
  let corps: {
    code?: unknown;
    message?: unknown;
    champ?: unknown;
    anomalies?: unknown;
    details?: unknown;
  };
  try {
    corps = (await r.clone().json()) as typeof corps;
  } catch {
    return r;
  }
  if (typeof corps.code !== 'string' || typeof corps.message !== 'string') return r;
  const code = corps.code as CodeErreur;
  const extra: Extra = {};
  const details = corps.details;
  // Une erreur déjà au format de `/v1` (levée par une route de l'API) passe telle quelle.
  if (typeof corps.champ === 'string' || corps.anomalies !== undefined) {
    if (typeof corps.champ === 'string') extra.champ = corps.champ;
    if (corps.anomalies !== undefined) extra.anomalies = corps.anomalies;
    if (details !== undefined) extra.details = details;
  } else if (code === 'ANOMALIES') {
    extra.anomalies = details;
  } else if (
    code === 'CORPS' &&
    typeof details === 'object' &&
    details !== null &&
    typeof (details as { champ?: unknown }).champ === 'string'
  ) {
    const { champ, ...reste } = details as { champ: string } & Record<string, unknown>;
    extra.champ = champ;
    if (Object.keys(reste).length > 0) extra.details = reste;
  } else if (details !== undefined) {
    extra.details = details;
  }
  const sortie = erreurApi(r.status, code, corps.message, extra);
  const attente = r.headers.get('retry-after');
  if (attente) sortie.headers.set('retry-after', attente);
  return sortie;
}
