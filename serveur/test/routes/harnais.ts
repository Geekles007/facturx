/**
 * Le harnais des tests des routes de comptes (`emettre`, `importer`, `relancer`, `compte/suppression`),
 * contre la pile locale : une base neuve, un stockage MinIO confiné à un préfixe, l'application de
 * `creerApp` appelée en mémoire (`app.request`), et de vraies sessions Better Auth. Il reprend les
 * noms des aides des tests des Edge Functions (`creerCompte`, `appeler`, `base`, `brouillonDeTest`…)
 * pour que les assertions portées restent celles d'origine.
 *
 * L'état est celui du module : Vitest charge un module par fichier de test, chaque fichier a donc sa
 * base, son application et son stockage. À appeler dans `beforeAll(demarrer)` et `afterAll(arreter)`.
 */
import { randomUUID } from 'node:crypto';
import type { Invoice } from 'facturx-sdk';
import { embedFacturX } from 'facturx-sdk/pdf';
import type { Hono } from 'hono';
import { PDFDocument } from 'pdf-lib';
import postgres, { type Sql } from 'postgres';
import { vi } from 'vitest';
import { toPortableJson } from '../../../site-src/shared/portable.ts';
import { creerApp, type Dependances, type EnvServeur } from '../../src/app.ts';
import { mailpitEnvoyeur } from '../../src/auth/courriels.ts';
import { type Auth, creerAuth, fermerAuth } from '../../src/auth/index.ts';
import type { Config } from '../../src/config.ts';
import type { Bucket, Stockage } from '../../src/stockage.ts';
import {
  ADMIN,
  apparenceDeTest,
  baseDeTest,
  configDeTest,
  detruireBases,
  nettoyerStockages,
  ouvrirSession,
  stockageDeTest,
  urlDe,
  validateurDeTest,
} from '../aide.ts';
import type { CorpsJson } from './outils.ts';

/** Une réponse de l'API : `json()` rend un objet que les assertions lisent champ par champ. */
export type Reponse = Omit<Response, 'json'> & { json(): Promise<CorpsJson> };

export { apparenceDeTest, decaler, factureDeTest, NUMERO_PROPOSE } from '../aide.ts';

// Un envoi sous verrou dure 3 secondes, une attente de verrou 10 : le délai par défaut est trop court.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

export interface Compte {
  /** L'en-tête `Cookie` de la session (le jeton, dans les tests des Edge Functions). */
  cookie: string;
  userId: string;
  entrepriseId: string;
  email: string;
}

/** Où chaque route monte, sous son nom d'Edge Function. */
const CHEMINS: Record<string, string> = {
  emettre: '/serveur/emettre',
  importer: '/serveur/importer',
  relancer: '/serveur/relancer',
  'supprimer-compte': '/serveur/compte/suppression',
};

let sqlDeTest: Sql | undefined;
let appDeTest: Hono<EnvServeur> | undefined;
let authDeTest: Auth | undefined;
let stockageActif: Stockage | undefined;
let configActive: Config | undefined;

function pris<T>(valeur: T | undefined): T {
  if (valeur === undefined) throw new Error('harnais : appeler demarrer() dans beforeAll');
  return valeur;
}

export const app = () => pris(appDeTest);
export const sql = () => pris(sqlDeTest);
export const stockage = () => pris(stockageActif);
export const config = () => pris(configActive);

/**
 * Démarre la pile du fichier : base, stockage, Better Auth (courriels dans Mailpit) et application.
 * `BREVO_API_KEY=simule` par défaut : les relances laissent leur trace dans le stockage. `surcharge`
 * remplace des champs de la config (`FACTURX_TESTS` est déjà actif) ; `autres`, le validateur des
 * fichiers (celui des tests par défaut).
 */
export async function demarrer(
  surcharge: Partial<Config> = {},
  autres: Partial<Pick<Dependances, 'validateur'>> = {},
): Promise<void> {
  sqlDeTest = await baseDeTest();
  stockageActif = stockageDeTest();
  configActive = {
    ...configDeTest,
    databaseUrl: urlDe(sqlDeTest),
    brevoApiKey: 'simule',
    ...surcharge,
  };
  authDeTest = creerAuth(configActive, sqlDeTest, mailpitEnvoyeur);
  appDeTest = creerApp({
    config: configActive,
    sql: sqlDeTest,
    stockage: stockageActif,
    auth: authDeTest,
    validateur: autres.validateur ?? validateurDeTest,
  });
}

export async function arreter(): Promise<void> {
  if (authDeTest) await fermerAuth(authDeTest);
  await detruireBases();
  await nettoyerStockages();
}

/**
 * Une connexion directe à la base en superutilisateur (le rôle `postgres` de la pile, comme celui des
 * tests des Edge Functions), le temps de `f` : elle est fermée ensuite.
 */
export async function base<T>(f: (q: Sql) => Promise<T>): Promise<T> {
  const nom = new URL(urlDe(sql())).pathname.slice(1);
  const direct = postgres(`${ADMIN}/${nom}`, {
    max: 1,
    onnotice: () => {},
  });
  try {
    return await f(direct);
  } finally {
    await direct.end({ timeout: 5 });
  }
}

/** Un compte confirmé, sa session ouverte et son entreprise (créée avec lui par le déclencheur d'inscription). */
export async function creerCompte(email?: string): Promise<Compte> {
  const { email: adresse, userId, cookie } = await ouvrirSession(app(), email);
  const [membre] = await base(
    (q) => q`select entreprise_id from membres where user_id = ${userId}`,
  );
  return { cookie, userId, entrepriseId: membre?.entreprise_id as string, email: adresse };
}

/** L'adresse de la route, d'après le nom qu'avait sa fonction. */
export const cheminDe = (fonction: string): string => CHEMINS[fonction] ?? fonction;

/**
 * Appelle une route comme le Studio : POST sur l'origine du site, corps en JSON portable, cookie de la
 * session (un cookie vide n'envoie pas d'en-tête). `enTetes` s'ajoute aux en-têtes ; l'en-tête de date
 * des tests n'agit que parce que la config porte `FACTURX_TESTS`.
 */
export function appeler(
  fonction: string,
  cookie: string,
  corps: unknown,
  enTetes: Record<string, string> = {},
): Promise<Reponse> {
  return appelerTexte(fonction, cookie, toPortableJson(corps), enTetes);
}

/** Comme `appeler`, avec le texte du corps tel quel. */
export function appelerTexte(
  fonction: string,
  cookie: string,
  texte: string,
  enTetes: Record<string, string> = {},
): Promise<Reponse> {
  return appelerBrut(fonction, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...enTetes },
    body: texte,
  });
}

/** Une requête quelconque (corps en flux, en-têtes à la main) ; l'en-tête `Origin` est posé s'il manque. */
export function appelerBrut(fonction: string, init: RequestInit): Promise<Reponse> {
  const headers = new Headers(init.headers);
  if (!headers.has('origin')) headers.set('origin', config().facturxOrigine);
  return Promise.resolve(
    app().request(cheminDe(fonction), { ...init, headers }),
  ) as Promise<Reponse>;
}

/** Un brouillon de l'entreprise, tel que le Studio l'enregistre (version 1). */
export async function brouillonDeTest(
  entrepriseId: string,
): Promise<{ id: string; version: number }> {
  const [brouillon] = await base(
    (q) => q<{ id: string; version: number }[]>`
      insert into brouillons (entreprise_id, form, appearance)
      values (${entrepriseId}, ${JSON.stringify({ id: 'F-0000-0000' })}::text::jsonb,
              ${JSON.stringify(apparenceDeTest())}::text::jsonb)
      returning id, version`,
  );
  return brouillon as { id: string; version: number };
}

/**
 * Le PDF d'une facture tel que le Studio l'importe : une page blanche qui porte le XML Factur-X de
 * `facture`, ce que l'import lit seul.
 */
export async function pdfFactureX(facture: Invoice): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.addPage();
  return await embedFacturX(await document.save(), { invoice: facture });
}

/** Le contenu d'un objet du stockage ; lève s'il n'y est pas. */
export async function telecharger(bucket: Bucket, chemin: string): Promise<Uint8Array> {
  const octets = await stockage().lire(bucket, chemin);
  if (!octets) throw new Error(`${bucket}/${chemin} : introuvable`);
  return octets;
}

/** Les chemins des objets du bucket sous `prefixe`. */
export async function lister(bucket: Bucket, prefixe: string): Promise<string[]> {
  const chemins: string[] = [];
  for await (const o of stockage().lister(bucket, prefixe)) chemins.push(o.chemin);
  return chemins;
}

/** Une adresse neuve, pour les tests qui en nomment une. */
export const adresseNeuve = (): string => `essai-${randomUUID()}@facturx.test`;

/** Dépose un fichier de l'entreprise (logo, police) dans le bucket `fichiers`, en remplaçant l'ancien. */
export async function deposerFichier(
  chemin: string,
  octets: Uint8Array,
  type: string,
): Promise<void> {
  await stockage().deposer('fichiers', chemin, octets, type, { remplacer: true });
}
