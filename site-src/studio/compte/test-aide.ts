/**
 * Aides des tests du compte. Sans serveur : une conservation en mémoire, un `Serveur` simulé et les
 * refus qu'il lève, ce que les tests de la relance partagent (une facture en retard).
 *
 * Contre le serveur à nous (`siteDeTest`, `FACTURX_SERVEUR_TESTS=1`, la pile Compose lancée) : le vrai
 * `creerApp` de `serveur/` sur un port libre, devant une base neuve et MinIO, et un `Serveur`
 * (`serveur.ts`) qui lui parle comme le navigateur le fait au site. Chaque compte de test est créé sous
 * une adresse unique : aucun test ne dépend d'un autre, ni de l'ordre.
 *
 * Seuls des tests importent ce module : il n'entre pas dans le bundle du Studio.
 */

import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll } from 'vitest';
import { dimensionsImage, logoTropGrand } from '../../shared/image.js';
import { defaultAppearance, defaultNumbering, type Numbering } from '../library.js';
import { ErreurConservation, type Persistence } from '../persistence.js';
import type { DonneesRelance } from './relances.js';
import { ErreurServeur, faireListe, type Page, type Serveur, serveurHttp } from './serveur.js';
import { aujourdhuiParis, type LigneSuivi } from './suivi.js';

/** Un PDF de test : `relancer` le joint tel quel, et le simulateur d'envoi vérifie seulement `%PDF`. */
const PDF_DE_TEST = new TextEncoder().encode('%PDF-1.7\n% essai\n%%EOF\n');

/** Ce qu'une facture insérée pour un essai peut préciser. */
export type OptionsFacture = {
  prefixe: string;
  /** Le numéro, s'il doit être celui-là ; sinon un numéro unique tiré du préfixe. */
  numero?: string;
  typeCode?: string;
  ht?: number;
  ttc?: number;
  devise?: string;
  /** Dates `AAAA-MM-JJ` : émise aujourd'hui (à Paris) et sans échéance, sauf mention contraire. */
  emission?: string;
  echeance?: string;
  origine?: string;
  pdfChemin?: (id: string) => string;
  clientEmail?: string;
  form?: unknown;
  appearance?: unknown;
  pdf?: boolean;
};

/**
 * Une image réduite à ses en-têtes — PNG : signature, IHDR, puis un bloc de remplissage et IEND ;
 * JPEG : SOI et SOF0, complété de zéros —, de `taille` octets (au moins ceux des en-têtes) : ce que
 * lisent les contrôles de type, de poids et de dimensions d'un logo, sans rien à décoder. Le PNG est
 * bien formé (chaque bloc dans le fichier, IEND à la fin) : `dimensionsImage` le parcourt jusqu'au
 * bout, comme le décodeur de pdf-lib.
 */
export function imageDeTest(
  type: 'png' | 'jpeg',
  largeur: number,
  hauteur: number,
  taille = 64,
): Uint8Array {
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  if (type === 'png') {
    const debut = [
      ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      ...[0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...u32(largeur), ...u32(hauteur), 8, 6, 0, 0, 0],
      ...[0, 0, 0, 0],
    ];
    // Un bloc privé (`zzZz`) remplit jusqu'à `taille`, IEND compris (12 octets chacun, au moins).
    const remplissage = Math.max(0, taille - debut.length - 24);
    const octets = new Uint8Array(debut.length + 24 + remplissage);
    octets.set(debut);
    octets.set([...u32(remplissage), 0x7a, 0x7a, 0x5a, 0x7a], debut.length);
    octets.set([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44], octets.length - 12);
    return octets;
  }
  const entete = [
    ...[0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 8],
    ...[hauteur >> 8, hauteur & 0xff, largeur >> 8, largeur & 0xff],
    ...[1, 1, 0x11, 0],
  ];
  const octets = new Uint8Array(Math.max(taille, entete.length));
  octets.set(entete);
  return octets;
}

// ---------- une conservation en mémoire, sans pile ----------

/**
 * Une conservation en mémoire, et le journal de ses écritures (import, restauration d'un export).
 * `compte` (par défaut) : comme celle du compte, elle refuse d'écrire une facture ou un PDF (seul le
 * serveur émet et importe) ou un logo au-delà du plafond en pixels et, comme le déclencheur de la
 * base, de faire reculer la numérotation ; elle part d'une numérotation initiale de 2026. `local` :
 * comme IndexedDB, elle prend tout.
 */
export function conservationEnMemoire(
  options: { mode?: 'compte' | 'local'; numerotation?: Numbering } = {},
) {
  const compte = (options.mode ?? 'compte') === 'compte';
  const kv = new Map<string, unknown>();
  if (compte) kv.set('numbering', options.numerotation ?? { ...defaultNumbering(), year: 2026 });
  const listes = {
    invoices: new Map<string, unknown>(),
    clients: new Map<string, unknown>(),
    products: new Map<string, unknown>(),
  };
  const fichiers = new Map<string, Uint8Array>();
  const journal: string[] = [];
  const p: Persistence = {
    available: async () => true,
    get: async <T>(cle: string) => structuredClone(kv.get(cle)) as T | undefined,
    async set(cle, valeur) {
      const avant = kv.get('numbering') as Numbering | undefined;
      if (compte && cle === 'numbering' && avant && (valeur as Numbering).next < avant.next) {
        throw new ErreurConservation('REFUS', 'NUMEROTATION_RECUL');
      }
      journal.push(`set ${cle}`);
      kv.set(cle, structuredClone(valeur));
      return cle;
    },
    list: async <T>(magasin: 'invoices' | 'clients' | 'products') =>
      [...listes[magasin].values()] as T[],
    async put(magasin, valeur) {
      if (compte && magasin === 'invoices') throw new ErreurConservation('EMISSION_SERVEUR');
      journal.push(`put ${magasin} ${valeur.uid}`);
      listes[magasin].set(valeur.uid, structuredClone(valeur));
      return valeur.uid;
    },
    async remove(magasin, cle) {
      journal.push(`remove ${magasin} ${cle}`);
      if (magasin !== 'kv' && magasin !== 'files') listes[magasin].delete(cle);
      return undefined;
    },
    getFile: async (cle) => fichiers.get(cle),
    async setFile(cle, octets) {
      if (compte && cle.startsWith('pdf-')) throw new ErreurConservation('EMISSION_SERVEUR');
      // Comme celle du compte, elle refuse un logo au-delà du plafond en pixels (Ruling 62).
      const dimensions = dimensionsImage(octets);
      if (compte && dimensions && logoTropGrand(dimensions)) {
        throw new ErreurConservation('FICHIER', 'DIMENSIONS');
      }
      journal.push(`setFile ${cle}`);
      fichiers.set(cle, octets);
      return cle;
    },
    dump: async () => ({}),
  };
  return { p, kv, listes, fichiers, journal };
}

// ---------- un serveur simulé, sans pile ----------

/** Les méthodes du `Serveur` qui sont des listes (une page par appel, et `.tout()`). */
const LISTES = new Set<string>([
  'listerBrouillons',
  'listerClients',
  'listerProduits',
  'listerFactures',
  'listerSuivi',
  'listerFichiers',
]);

/** Ce qu'un test fait répondre à une méthode : une liste rend une page (`{ lignes, suivant? }`). */
// biome-ignore lint/suspicious/noExplicitAny: chaque méthode simulée a sa propre signature.
export type Simulation = Partial<Record<keyof Serveur, (...args: any[]) => unknown>>;

/**
 * Un `Serveur` simulé : chaque appel est noté dans `appels` (`[méthode, ...arguments]` ; une page de
 * liste : `[liste, filtres]`) et passe à `reponses`. Une méthode sans réponse lève (« non simulé ») ;
 * une liste sans réponse rend une page vide. `exporterTable(t)` est la liste notée `exporterTable:t`.
 */
export function serveurSimule(reponses: Simulation = {}) {
  const appels: unknown[][] = [];
  const page = (nom: string, filtres: unknown) => {
    appels.push([nom, filtres]);
    const r = (reponses as Record<string, ((f: unknown) => unknown) | undefined>)[nom];
    return Promise.resolve(r ? r(filtres) : { lignes: [] }) as Promise<Page<unknown>>;
  };
  const serveur = new Proxy({} as Serveur, {
    get(_cible, nom) {
      if (typeof nom !== 'string' || nom === 'then') return undefined;
      if (LISTES.has(nom)) return faireListe((f) => page(nom, f));
      if (nom === 'exporterTable') {
        return (table: string) => faireListe((f) => page(`exporterTable:${table}`, f));
      }
      return async (...args: unknown[]) => {
        appels.push([nom, ...args]);
        const r = (reponses as Record<string, ((...a: unknown[]) => unknown) | undefined>)[nom];
        if (!r) throw new Error(`${nom} : non simulé`);
        return r(...args);
      };
    },
  });
  return { serveur, appels };
}

/**
 * Le refus que le client du serveur lève pour une réponse `status` de corps `corps` (un objet
 * `{ code, message, details? }`, ou du texte brut : `INCONNU`), comme `serveurHttp`.
 */
export function refusServeur(status: number, corps: unknown): ErreurServeur {
  const c = typeof corps === 'object' && corps !== null ? (corps as Record<string, unknown>) : {};
  if (typeof c.code !== 'string') {
    return new ErreurServeur(status, 'INCONNU', `Réponse inattendue du serveur (${status}).`);
  }
  return new ErreurServeur(
    status,
    c.code,
    typeof c.message === 'string' ? c.message : '',
    c.details,
  );
}

// ---------- la relance, sans pile ----------

/** Une facture en retard, telle que la vue de suivi la rend. */
export const LIGNE_EN_RETARD: LigneSuivi = {
  factureId: 'f-1',
  entrepriseId: 'e-1',
  numero: 'F-2026-0042',
  typeCode: '380',
  dateEmission: '2026-09-11',
  dateEcheance: '2026-10-11',
  clientId: null,
  clientNom: 'Client Démo SARL',
  clientEmail: 'compta@client-demo.fr',
  devise: 'EUR',
  ht: 102880,
  ttc: 123456,
  netAPayer: 123456,
  encaisse: 0,
  avoirs: 0,
  resteDu: 123456,
  statut: 'en_retard',
  joursRetard: 27,
};

/** Les données d'une relance à un professionnel, avec tout ce que la facture peut porter. */
export const DONNEES_DE_TEST: DonneesRelance = {
  numero: 'F-2026-0042',
  echeance: '2026-10-11',
  resteDu: 123456,
  devise: 'EUR',
  entreprise: 'Atelier Exemple SAS',
  iban: 'FR7630006000011234567890189',
  reference: 'F-2026-0042',
  penalites: '10',
  indemnite: 4000,
};

// ---------- le serveur à nous ----------

/** Un navigateur contre le site de test : un jeu de cookies, et le `Serveur` qui s'en sert. */
export interface NavigateurDeTest {
  serveur: Serveur;
  /** Les cookies que le serveur a posés (nom → valeur), comme `document.cookie` et le coffre `HttpOnly`. */
  cookies: Map<string, string>;
  /** Le `fetch` du navigateur (cookies, `Origin`), pour une requête que le `Serveur` ne fait pas. */
  fetch: typeof fetch;
}

/** Le site de test : le serveur de `serveur/` sur un port libre, devant la base et MinIO de la pile. */
export interface SiteDeTest {
  /** L'adresse du serveur, `/serveur` compris (`http://127.0.0.1:<port>/serveur`). */
  base: string;
  /** Un navigateur neuf : sans session, ses propres cookies, sa propre adresse IP (limites de débit). */
  navigateur(): NavigateurDeTest;
  /** Un compte confirmé et connecté, par les routes du serveur (inscription, courriel Mailpit, lien). */
  compte(): Promise<{
    serveur: Serveur;
    navigateur: NavigateurDeTest;
    email: string;
    motDePasse: string;
    entrepriseId: string;
  }>;
  /**
   * La base du test, en `facturx_serveur` (qui ne lit rien sans rôle) : pour préparer et vérifier. Un
   * `Sql` de postgres.js (typé à la main : le site n'a pas ce paquet).
   */
  sql: unknown;
  /**
   * Une requête SQL sous `facturx_systeme` (qui passe outre la RLS), dans sa transaction : pour
   * préparer un essai et en vérifier l'effet. `$1`, `$2`… : `valeurs`.
   */
  requete<T = Record<string, unknown>>(texte: string, valeurs?: unknown[]): Promise<T[]>;
  /** Le stockage du serveur de test (MinIO, sous un préfixe à lui), pour déposer et lister. */
  stockage: StockageDeTest;
  /**
   * Les courriels que `adresse` a reçus dans Mailpit, du plus ancien au plus récent, quand il y en a
   * `nombre` au moins (attend 5 secondes, puis lève).
   */
  courriels(adresse: string, nombre?: number): Promise<CourrielRecu[]>;
  /** Ferme le serveur, les pools, détruit la base de test et efface le stockage. */
  arreter(): Promise<void>;
}

/** Ce que le site emploie du `Stockage` de `serveur/src/stockage.ts`. */
export interface StockageDeTest {
  deposer(
    bucket: 'factures' | 'fichiers',
    chemin: string,
    octets: Uint8Array,
    type: string,
    options: { remplacer: boolean },
  ): Promise<void>;
  lire(bucket: 'factures' | 'fichiers', chemin: string): Promise<Uint8Array | undefined>;
  lister(bucket: 'factures' | 'fichiers', prefixe: string): AsyncIterable<{ chemin: string }>;
}

/** Un courriel lu dans Mailpit : son objet, son HTML et son texte brut. */
export interface CourrielRecu {
  objet: string;
  html: string;
  texte: string;
}

/** Ce que `serveur/test/aide.ts` donne, et que ce module emploie. */
interface AideServeur {
  baseDeTest(): Promise<unknown>;
  stockageDeTest(): StockageDeTest;
  configDeTest: { facturxOrigine: string } & Record<string, unknown>;
  urlDe(sql: unknown): string;
  nouvelleIp(): string;
  courriels(adresse: string, nombre?: number): Promise<CourrielRecu[]>;
  detruireBases(): Promise<void>;
  nettoyerStockages(): Promise<void>;
  validateurDeTest: unknown;
}

/** Ce que le site emploie d'une transaction de postgres.js. */
interface RequeteSql {
  unsafe(texte: string, valeurs?: unknown[]): Promise<unknown[]>;
}

/** Une ligne `Set-Cookie` : le nom, la valeur, et si elle efface le cookie. */
function lireSetCookie(ligne: string): { nom: string; valeur: string; efface: boolean } {
  const [paire = '', ...attributs] = ligne.split(';').map((a) => a.trim());
  const egal = paire.indexOf('=');
  const valeur = paire.slice(egal + 1);
  const efface = valeur === '' || attributs.some((a) => /^max-age=0$/i.test(a));
  return { nom: paire.slice(0, egal), valeur, efface };
}

/**
 * Démarre le serveur à nous : `creerApp` (comme `serveur/src/index.ts`) sur un port libre, contre une base
 * neuve et MinIO (stockage confiné), Better Auth envoyant ses courriels à Mailpit. Le package `serveur/`
 * a ses propres dépendances : on les charge de là (`createRequire` sur son `package.json`), sans les
 * ajouter au site, et on ne les charge qu'à l'appel, pour que les tests sans serveur ne les paient pas.
 * À appeler dans `beforeAll` ; `arreter()` dans `afterAll`. Piles requises : `docker compose up -d`.
 */
export async function siteDeTest(): Promise<SiteDeTest> {
  const racine = fileURLToPath(new URL('../../../serveur/', import.meta.url));
  // Chargés par un chemin calculé : `tsc -p tsconfig.site.json` ne suit pas le package `serveur/` (autre
  // `tsconfig`, extensions `.ts`, Node seul). Les types de ce qu'on y prend sont ci-dessous.
  const charger = <T>(chemin: string): Promise<T> =>
    import(/* @vite-ignore */ pathToFileURL(`${racine}${chemin}`).href) as Promise<T>;
  const aide = await charger<AideServeur>('test/aide.ts');
  const { creerApp } = await charger<{
    creerApp(deps: unknown): { fetch: (r: Request) => Promise<Response> };
  }>('src/app.ts');
  const { creerAuth, fermerAuth } = await charger<{
    creerAuth(config: unknown, sql: unknown, envoyer: unknown): unknown;
    fermerAuth(auth: unknown): Promise<void>;
  }>('src/auth/index.ts');
  const { mailpitEnvoyeur } = await charger<{ mailpitEnvoyeur: unknown }>('src/auth/courriels.ts');
  const { systeme } = await charger<{
    systeme<T>(sql: unknown, fn: (q: RequeteSql) => Promise<T>): Promise<T>;
  }>('src/db.ts');
  const { serve } = await import(
    /* @vite-ignore */ pathToFileURL(
      createRequire(`${racine}package.json`).resolve('@hono/node-server'),
    ).href
  );

  const sql = await aide.baseDeTest();
  const stockage = aide.stockageDeTest();
  // `brevoApiKey: simule` : les relances laissent leur trace dans le stockage au lieu de partir.
  const config = { ...aide.configDeTest, databaseUrl: aide.urlDe(sql), brevoApiKey: 'simule' };
  const auth = creerAuth(config, sql, mailpitEnvoyeur);
  const app = creerApp({ config, sql, stockage, auth, validateur: aide.validateurDeTest });
  const http: Server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((pret) => (http.listening ? pret() : http.once('listening', pret)));
  const adresseHttp = http.address();
  if (adresseHttp === null || typeof adresseHttp === 'string') throw new Error('port introuvable');
  const base = `http://127.0.0.1:${adresseHttp.port}/serveur`;

  function navigateur(): NavigateurDeTest {
    const cookies = new Map<string, string>();
    const ip = aide.nouvelleIp();
    // Ce que fait le navigateur : joindre les cookies de l'origine, et l'`Origin` de la page hors GET et HEAD.
    const navigation = (async (url: RequestInfo | URL, init: RequestInit = {}) => {
      const entetes = new Headers(init.headers);
      if (cookies.size > 0) {
        entetes.set('cookie', [...cookies].map(([n, v]) => `${n}=${v}`).join('; '));
      }
      if (init.method && !['GET', 'HEAD'].includes(init.method)) {
        entetes.set('origin', config.facturxOrigine);
      }
      entetes.set('x-real-ip', ip);
      const reponse = await fetch(url, { ...init, headers: entetes, redirect: 'manual' });
      for (const ligne of reponse.headers.getSetCookie()) {
        const { nom, valeur, efface } = lireSetCookie(ligne);
        if (efface) cookies.delete(nom);
        else cookies.set(nom, valeur);
      }
      return reponse;
    }) as typeof fetch;
    return { serveur: serveurHttp(base, { fetch: navigation }), cookies, fetch: navigation };
  }

  return {
    base,
    navigateur,
    async compte() {
      const nav = navigateur();
      const email = `essai-${crypto.randomUUID().slice(0, 8)}@facturx.test`;
      const motDePasse = `mdp-${crypto.randomUUID()}`;
      await nav.serveur.inscrire({ email, motDePasse, cguVersion: '2026-11', siteWeb: '' }, 'fr');
      const [courriel] = await aide.courriels(email);
      const jeton = /[#&]jeton=([^&\s"<>]+)/.exec(courriel?.texte ?? '')?.[1];
      if (!jeton) throw new Error(`aucun lien de confirmation pour ${email}`);
      await nav.serveur.confirmerAdresse(jeton);
      await nav.serveur.connecter({ email, motDePasse });
      const { entrepriseId } = await nav.serveur.lireCompte();
      return { serveur: nav.serveur, navigateur: nav, email, motDePasse, entrepriseId };
    },
    sql,
    requete: <T>(texte: string, valeurs: unknown[] = []) =>
      systeme(sql, (q) => q.unsafe(texte, valeurs) as Promise<T[]>),
    stockage,
    courriels: (adresse, nombre) => aide.courriels(adresse, nombre),
    async arreter() {
      await new Promise<void>((fini) => http.close(() => fini()));
      await fermerAuth(auth);
      await aide.detruireBases();
      await aide.nettoyerStockages();
    },
  };
}

/**
 * Remplace le cookie de session du navigateur par un jeton que le serveur ne reconnaît pas : un onglet
 * resté ouvert pendant que la session prenait fin (401 `SESSION` à la requête suivante). Rend de quoi
 * rétablir la session d'avant, comme une reconnexion.
 */
export function perimerSession(navigateur: NavigateurDeTest): () => void {
  const nom = [...navigateur.cookies.keys()].find((n) => n.includes('session_token'));
  const avant = nom === undefined ? undefined : navigateur.cookies.get(nom);
  if (nom === undefined || avant === undefined) throw new Error('perimerSession : aucune session');
  navigateur.cookies.set(nom, `perime-${crypto.randomUUID()}`);
  return () => navigateur.cookies.set(nom, avant);
}

/**
 * Une facture insérée comme `emettre` l'enregistre, sous `facturx_systeme`. Rend son identifiant.
 * Sans PDF, sauf `pdf` (déposé au chemin de la facture : la relance le joint à son e-mail).
 */
export async function insererFactureServeur(
  site: SiteDeTest,
  entrepriseId: string,
  options: OptionsFacture,
): Promise<string> {
  const [membre] = await site.requete<{ user_id: string }>(
    'select user_id from membres where entreprise_id = $1',
    [entrepriseId],
  );
  const id = crypto.randomUUID();
  const ttc = options.ttc ?? 12000;
  const pdfChemin = options.pdfChemin?.(id) ?? `${entrepriseId}/${id}.pdf`;
  await site.requete(
    `insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
       client_nom, client_email, devise, ht, ttc, net_a_payer, invoice, form, appearance, pdf_chemin,
       sdk_version, origine, facture_origine_id, emise_par)
     values ($1, $2, $3, $4, $5, $6, 'Client', $7, $8, $9, $10, $10, '{}'::jsonb, $11::jsonb,
       $12::jsonb, $13, 'essai', 'emise', $14, $15)`,
    [
      id,
      entrepriseId,
      options.numero ?? `${options.prefixe}-SUIVI-${id.slice(0, 8)}`,
      options.typeCode ?? '380',
      options.emission ?? aujourdhuiParis(),
      options.echeance ?? null,
      options.clientEmail ?? null,
      options.devise ?? 'EUR',
      options.ht ?? 10000,
      ttc,
      options.form ?? {},
      options.appearance ?? defaultAppearance(),
      pdfChemin,
      options.origine ?? null,
      membre?.user_id,
    ],
  );
  if (options.pdf) {
    await site.stockage.deposer('factures', pdfChemin, PDF_DE_TEST, 'application/pdf', {
      remplacer: false,
    });
  }
  return id;
}

/**
 * Le site de test d'un fichier : démarré au premier appel de la fonction rendue, partagé par les
 * tests du fichier, arrêté après le dernier (`afterAll`). À appeler au niveau du module.
 */
export function siteDuFichier(): () => Promise<SiteDeTest> {
  let site: Promise<SiteDeTest> | undefined;
  afterAll(async () => {
    if (site) await (await site).arreter();
  }, 60_000);
  return () => {
    site ??= siteDeTest();
    return site;
  };
}

/** Les tests contre le serveur à nous : `FACTURX_SERVEUR_TESTS=1`, la pile Compose lancée. */
export const sansServeur = process.env.FACTURX_SERVEUR_TESTS !== '1';

/**
 * Ce que les tests d'un fichier emploient contre le serveur à nous : le site partagé (`siteDuFichier`),
 * un compte neuf (son `Serveur`, son navigateur et son entreprise), et une requête SQL sous
 * `facturx_systeme`. À appeler au niveau du module.
 */
export function serveurDuFichier() {
  const site = siteDuFichier();
  return {
    site,
    async compteDeTest(): Promise<{
      serveur: Serveur;
      nav: NavigateurDeTest;
      entrepriseId: string;
    }> {
      const c = await (await site()).compte();
      return { serveur: c.serveur, nav: c.navigateur, entrepriseId: c.entrepriseId };
    },
    requete: async <T = Record<string, unknown>>(texte: string, valeurs: unknown[] = []) =>
      (await site()).requete<T>(texte, valeurs),
  };
}
