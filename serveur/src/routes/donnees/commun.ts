/**
 * Ce que partagent les routes de données (`/serveur/donnees/*`) : elles passent toutes par
 * `enTantQue(session.userId)`, donc sous la RLS, jamais par `systeme`. Ici : l'exécution d'une route
 * (les refus levés et les erreurs de la base rendus au format `{ code, message, details? }`), la
 * lecture d'un corps JSON, les identifiants, la pagination et la projection des lignes en JSON.
 *
 * Les lignes sont rendues par `to_jsonb`, comme PostgREST : les `bigint` sont des nombres JSON, les
 * dates `AAAA-MM-JJ`, les horodatages ISO 8601 avec leur décalage, le `jsonb` tel qu'il est rangé. Le
 * Studio lisait ces mêmes valeurs de PostgREST.
 */
import type { Context } from 'hono';
import postgres, { type PendingQuery, type Row, type Sql } from 'postgres';
import type { CodeErreur, Dependances, EnvServeur } from '../../app.js';
import { cheminInadmissible, estObjet, examinerJson, lireTexte, UUID } from '../../commun/corps.js';
import { enTantQue } from '../../db.js';

export type Ctx = Context<EnvServeur>;

/** Un fragment de requête postgres.js, à glisser dans un gabarit. */
export type Fragment = PendingQuery<Row[]>;

/** Lignes d'une page, au plus. */
export const LIMITE = 1000;

/** Un refus à rendre tel quel : statut, code et message du format d'erreur. */
export class Refus extends Error {
  constructor(
    readonly statut: 400 | 402 | 403 | 404 | 409 | 413 | 422,
    readonly code: CodeErreur,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/**
 * Une ligne invisible sous la RLS et un identifiant qui n'existe pas rendent exactement ce corps : rien
 * ne dit à un compte qu'une ligne existe chez un autre.
 */
export const introuvable = (): Refus => new Refus(404, 'INTROUVABLE', 'Introuvable.');

export const corpsInvalide = (message: string, details?: unknown): Refus =>
  new Refus(400, 'CORPS', message, details);

/**
 * Les règles de la base que ses déclencheurs lèvent (`raise exception '<règle>'`, SQLSTATE `P0001`) :
 * le statut que rend la route. Toutes sous le code `REGLE`, la règle et le SQLSTATE dans `details`.
 *   - 409 : l'état courant s'y oppose (le reste dû, la suite déjà numérotée, un paiement déjà annulé) ;
 *   - 422 : la demande ne peut jamais convenir (un avoir, une date future, l'année de la numérotation).
 */
const REGLES: Record<string, { statut: 409 | 422; message: string }> = {
  PAIEMENT_EXCESSIF: { statut: 409, message: 'Le paiement dépasse le reste dû de la facture.' },
  PAIEMENT_ANNULATION: { statut: 409, message: 'Ce paiement ne peut plus être modifié.' },
  NUMEROTATION_RECUL: { statut: 409, message: 'La numérotation ne peut pas reculer.' },
  PAIEMENT_DATE: { statut: 422, message: 'La date du paiement est dans le futur.' },
  PAIEMENT_AVOIR: { statut: 422, message: 'Un avoir ne se paie pas.' },
  NUMEROTATION_ANNEE: { statut: 422, message: 'L’année de la numérotation ne se change pas.' },
};

/** La réponse d'un refus levé ou d'une erreur de la base ; une autre exception remonte (500 `INTERNE`). */
function repondre(c: Ctx, e: unknown): Response {
  if (e instanceof Refus) {
    const corps =
      e.details === undefined
        ? { code: e.code, message: e.message }
        : { code: e.code, message: e.message, details: e.details };
    return c.json(corps, e.statut);
  }
  if (e instanceof postgres.PostgresError) {
    const sqlstate = e.code;
    const regle = sqlstate === 'P0001' ? REGLES[e.message] : undefined;
    if (regle) {
      return c.json(
        {
          code: 'REGLE' satisfies CodeErreur,
          message: regle.message,
          details: { message: e.message, sqlstate },
        },
        regle.statut,
      );
    }
    // Jamais le texte de Postgres, qui peut citer des valeurs : le SQLSTATE seul.
    if (sqlstate === '23505') {
      return c.json(
        {
          code: 'DOUBLON' satisfies CodeErreur,
          message: 'Cet identifiant existe déjà.',
          details: { sqlstate },
        },
        409,
      );
    }
    // Valeur refusée par une contrainte (23), un type ou une plage (22), ou un privilège de colonne
    // (42501, que la base lève pour une colonne que le compte n'a pas le droit d'écrire).
    if (sqlstate && (/^2[23]/.test(sqlstate) || sqlstate === '42501')) {
      return c.json(
        {
          code: 'CORPS' satisfies CodeErreur,
          message: 'Une valeur de la requête est refusée.',
          details: { sqlstate },
        },
        400,
      );
    }
  }
  throw e;
}

/** Une route : ses refus et les erreurs de la base sont rendus au format de l'API. */
export function gerer(fn: (c: Ctx) => Promise<Response>): (c: Ctx) => Promise<Response> {
  return async (c) => {
    try {
      return await fn(c);
    } catch (e) {
      return repondre(c, e);
    }
  };
}

/** `fn` dans une transaction sous la RLS, pour le compte de la session. */
export function sousRls<T>(deps: Dependances, c: Ctx, fn: (q: Sql) => Promise<T>): Promise<T> {
  return enTantQue(deps.sql, c.get('utilisateur').userId, fn);
}

/**
 * L'entreprise du compte : celle de son appartenance (`membres`, que la RLS borne à ses lignes), jamais
 * celle d'une requête. Une entreprise par compte en v1 ; l'ordre ne fait que rendre le choix
 * déterministe, comme `contexte`.
 */
export async function entrepriseDe(q: Sql): Promise<string> {
  const [membre] = await q<{ entreprise_id: string }[]>`
    select entreprise_id from public.membres order by cgu_acceptees_le, entreprise_id limit 1`;
  if (!membre) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
  return membre.entreprise_id;
}

// ---------- requête ----------

/** Un identifiant `uuid` du chemin ; sinon 400 `CORPS`. */
export function uuid(c: Ctx, nom = 'id'): string {
  const valeur = c.req.param(nom) ?? '';
  if (!UUID.test(valeur)) throw corpsInvalide('Identifiant illisible.', { champ: nom });
  return valeur;
}

/** Un identifiant du Studio (`uid`, texte) du chemin : non vide, 200 caractères au plus. */
export function identifiantTexte(c: Ctx, nom = 'id'): string {
  const valeur = c.req.param(nom) ?? '';
  if (
    valeur.length === 0 ||
    valeur.length > 200 ||
    !valeur.isWellFormed() ||
    valeur.includes('\0')
  ) {
    throw corpsInvalide('Identifiant illisible.', { champ: nom });
  }
  return valeur;
}

const PLAFOND_PETIT = 1024 * 1024;
const PLAFOND_GROS = 10 * 1024 * 1024;

/**
 * Le corps JSON de la requête, qui doit être un objet. Il est lu avec un plafond (1 Mio, 10 Mio pour un
 * brouillon), examiné avant d'être décodé (profondeur, nombre de conteneurs) et gardé tel quel : le
 * Studio y met déjà ses octets en JSON portable, que la base range sans les relire. Un texte que
 * `jsonb` refuserait (caractère nul, demi-substitut) est refusé ici.
 */
export async function lireObjet(c: Ctx, gros = false): Promise<Record<string, unknown>> {
  let texte: string;
  try {
    texte = await lireTexte(c.req.raw, gros ? PLAFOND_GROS : PLAFOND_PETIT);
  } catch (e) {
    if (e instanceof Response)
      throw new Refus(413, 'CORPS', 'Le corps de la requête est trop gros.');
    throw e;
  }
  const exces = examinerJson(texte);
  if (exces !== undefined) throw corpsInvalide(exces);
  let corps: unknown;
  try {
    corps = JSON.parse(texte);
  } catch {
    throw corpsInvalide('Le corps n’est pas du JSON.');
  }
  if (!estObjet(corps)) throw corpsInvalide('Objet attendu.');
  const chemin = cheminInadmissible(corps);
  if (chemin !== undefined) {
    throw corpsInvalide('Le texte contient un caractère que la base refuse.', { path: chemin });
  }
  return corps;
}

/** Refuse toute clé hors de `permises` : 400 `CORPS`, la clé dans `details`. */
export function cles(corps: Record<string, unknown>, permises: readonly string[]): void {
  for (const cle of Object.keys(corps)) {
    if (!permises.includes(cle)) throw corpsInvalide('Champ non admis.', { champ: cle });
  }
}

/** Un objet JSON (ni `null`, ni tableau, ni texte) : `form`, `profil`, `party`, `fiche`. */
export function objet(corps: Record<string, unknown>, champ: string): Record<string, unknown> {
  const valeur = corps[champ];
  if (!estObjet(valeur)) throw corpsInvalide('Objet attendu.', { champ });
  return valeur;
}

/** Un objet JSON ou `null` (`appearance`, `apparence_defaut`) ; absent : 400. */
export function objetOuNul(
  corps: Record<string, unknown>,
  champ: string,
): Record<string, unknown> | null {
  const valeur = corps[champ];
  if (valeur === null) return null;
  if (!estObjet(valeur)) throw corpsInvalide('Objet ou null attendu.', { champ });
  return valeur;
}

/** Le texte d'une valeur JSON pour une colonne `jsonb` : `${texte}::text::jsonb`. */
export const jsonb = (valeur: unknown): string | null =>
  valeur === null || valeur === undefined ? null : JSON.stringify(valeur);

/** Un texte ; sinon 400. `vide` : la chaîne vide est admise. */
export function texte(corps: Record<string, unknown>, champ: string, vide = true): string {
  const valeur = corps[champ];
  if (typeof valeur !== 'string' || (!vide && valeur.length === 0)) {
    throw corpsInvalide('Texte attendu.', { champ });
  }
  return valeur;
}

/** Une date `AAAA-MM-JJ` valide ; sinon 400. */
export function dateIso(valeur: unknown, champ: string): string {
  if (typeof valeur !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valeur)) {
    throw corpsInvalide('Date attendue au format AAAA-MM-JJ.', { champ });
  }
  const d = new Date(`${valeur}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== valeur) {
    throw corpsInvalide('Date inexistante.', { champ });
  }
  return valeur;
}

/** Un horodatage fourni par le Studio (`modifie_le`) : la valeur s'il est lisible, sinon `null`. */
export function horodatage(valeur: unknown): string | null {
  return typeof valeur === 'string' && !Number.isNaN(Date.parse(valeur)) ? valeur : null;
}

// ---------- pagination ----------

/** Un curseur : les valeurs de la dernière ligne, en JSON puis base64url. Opaque pour le client. */
export function coderCurseur(valeurs: readonly string[]): string {
  return Buffer.from(JSON.stringify(valeurs), 'utf8').toString('base64url');
}

/** Le curseur `?depuis` de `n` valeurs, ou `undefined` ; sinon 400 `CORPS`. */
export function lireCurseur(c: Ctx, n: number): string[] | undefined {
  const brut = c.req.query('depuis');
  if (brut === undefined || brut === '') return undefined;
  try {
    const valeurs: unknown = JSON.parse(Buffer.from(brut, 'base64url').toString('utf8'));
    if (
      Array.isArray(valeurs) &&
      valeurs.length === n &&
      valeurs.every((v) => typeof v === 'string' && v.isWellFormed() && !v.includes('\0'))
    ) {
      return valeurs as string[];
    }
  } catch {
    // Rien : le curseur est refusé plus bas.
  }
  throw corpsInvalide('Curseur illisible.', { champ: 'depuis' });
}

export interface Page {
  lignes: unknown[];
  suivant?: string;
}

/** Le tri d'une liste : une colonne (croissante ou décroissante), puis l'identifiant croissant. */
export interface Tri {
  colonne: string;
  desc?: boolean;
  /** La colonne qui départage les égalités ; `id` par défaut. */
  id?: string;
  /**
   * Les types des deux colonnes (`timestamptz` et `uuid` par défaut). Le curseur les porte en texte :
   * postgres.js passerait un paramètre `timestamptz` par un `Date`, qui perd les microsecondes, et la
   * ligne du curseur reviendrait sur la page suivante.
   */
  types?: readonly [TypeCle, TypeCle];
}

export type TypeCle = 'timestamptz' | 'uuid' | 'text';

/**
 * Une page de `table`, 1 000 lignes au plus, par curseur : la page suivante reprend après la dernière
 * ligne rendue (`suivant`, absent à la dernière page). La RLS borne les lignes ; `entrepriseId` s'y
 * ajoute pour les tables qui le portent. `filtre` est un fragment `and …` ; `colonnes` limite les clés
 * de chaque ligne.
 */
export async function page(
  q: Sql,
  o: {
    table: string;
    tri: Tri;
    entrepriseId?: string | undefined;
    filtre?: Fragment | undefined;
    depuis?: string[] | undefined;
    colonnes?: readonly string[] | undefined;
  },
): Promise<Page> {
  const { colonne, desc = false, id = 'id' } = o.tri;
  const c1 = q(colonne);
  const c2 = q(id);
  const entreprise =
    o.entrepriseId === undefined ? q`` : q`and t.entreprise_id = ${o.entrepriseId}`;
  const [v1, v2] = o.depuis ?? [];
  // Les types viennent d'un ensemble fermé (`TypeCle`), jamais de la requête.
  const [t1, t2] = o.tri.types ?? (['timestamptz', 'uuid'] as const);
  const type1 = q.unsafe(t1);
  const type2 = q.unsafe(t2);
  const apres =
    v1 === undefined || v2 === undefined
      ? q``
      : desc
        ? q`and (t.${c1} < ${v1}::text::${type1} or (t.${c1} = ${v1}::text::${type1} and t.${c2} > ${v2}::text::${type2}))`
        : q`and (t.${c1}, t.${c2}) > (${v1}::text::${type1}, ${v2}::text::${type2})`;
  const lignes = await q<{ r: unknown; k1: string; k2: string }[]>`
    select ${projeter(q, o.colonnes)} as r, t.${c1}::text as k1, t.${c2}::text as k2
      from public.${q(o.table)} t
     where true ${entreprise} ${o.filtre ?? q``} ${apres}
     order by t.${c1} ${desc ? q`desc` : q`asc`}, t.${c2} asc
     limit ${LIMITE + 1}`;
  const derniere = lignes[LIMITE - 1];
  return {
    lignes: lignes.slice(0, LIMITE).map((l) => l.r),
    ...(lignes.length > LIMITE && derniere
      ? { suivant: coderCurseur([derniere.k1, derniere.k2]) }
      : {}),
  };
}

/**
 * La ligne `t` en JSON, entière ou limitée à `colonnes` (une liste blanche de l'appelant). Le calcul se
 * fait dans la base : un gros `jsonb` écarté ne traverse pas le réseau.
 */
export function projeter(q: Sql, colonnes?: readonly string[]): Fragment {
  if (colonnes === undefined) return q`to_jsonb(t)`;
  // Colonne par colonne, jamais `to_jsonb(t)` : une ligne entière demande le droit de lire toutes les
  // colonnes, que `cles_api` refuse (l'empreinte).
  const paires = colonnes.flatMap((nom) => [q`${nom}::text`, q`t.${q(nom)}`]);
  return paires.length === 0
    ? q`'{}'::jsonb`
    : q`jsonb_build_object(${paires.reduce((a, b) => q`${a}, ${b}`)})`;
}

/**
 * `?colonnes=a,b,c` : les colonnes demandées, qui doivent toutes être dans `permises` ; sinon 400.
 * Absent : `undefined` (toutes les colonnes).
 */
export function lireColonnes(c: Ctx, permises: readonly string[]): string[] | undefined {
  const brut = c.req.query('colonnes');
  if (brut === undefined || brut === '') return undefined;
  const demandees = brut.split(',');
  for (const nom of demandees) {
    if (!permises.includes(nom)) throw corpsInvalide('Colonne inconnue.', { champ: 'colonnes' });
  }
  return demandees;
}
