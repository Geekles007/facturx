/**
 * Aides des tests du compte contre la pile Supabase locale : un compte neuf, le client de service,
 * un jeton que le serveur refuse, une facture insérée comme `emettre` l'enregistre. Et, sans pile,
 * ce que les tests de la relance partagent : un refus d'Edge Function, une facture en retard.
 *
 * Les variables sont celles de `supabase status -o env`, que le job CI `compte` pose sans les
 * afficher : `SUPABASE_URL` (`API_URL`), `SUPABASE_ANON_KEY` et `SUPABASE_SERVICE_ROLE_KEY`. Chaque
 * appel de `compteDeTest` crée son propre compte, sous une adresse unique : aucun test ne dépend
 * d'un autre, ni de l'ordre, ni de ce que la pile contient déjà.
 *
 * Elles ont un pendant pour le serveur à nous (`siteDeTest`, plus bas) : le vrai `creerApp` de `serveur/`
 * sur un port libre, devant une base neuve et MinIO, et un `Serveur` (`serveur.ts`) qui lui parle comme le
 * navigateur le fait au site. Les aides de Supabase restent jusqu'à la fin de la sortie de Supabase.
 *
 * Seuls des tests importent ce module : il n'entre pas dans le bundle du Studio.
 */

import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient, FunctionsHttpError, type SupabaseClient } from '@supabase/supabase-js';
import { dimensionsImage, logoTropGrand } from '../../shared/image.js';
import { defaultAppearance, defaultNumbering, type Numbering } from '../library.js';
import { ErreurConservation, type Persistence } from '../persistence.js';
import type { DonneesRelance } from './relances.js';
import { type Serveur, serveurHttp } from './serveur.js';
import { aujourdhuiParis, type LigneSuivi } from './suivi.js';

function variable(nom: string): string {
  const valeur = process.env[nom];
  if (!valeur) throw new Error(`${nom} : à définir (voir supabase status -o env).`);
  return valeur;
}

const sansSession = { auth: { persistSession: false, autoRefreshToken: false } };

/** Client de service de la pile : il passe outre la RLS, pour préparer et vérifier. */
export function adminDeTest(): SupabaseClient {
  return createClient(variable('SUPABASE_URL'), variable('SUPABASE_SERVICE_ROLE_KEY'), sansSession);
}

/** Où `supabase-js` range la session des clients de test : une mémoire par client. */
const CLE_SESSION = 'sb-essai-auth-token';
const memoires = new WeakMap<SupabaseClient, Map<string, string>>();

/**
 * Un compte confirmé, qui a accepté les CGU (sans quoi l'inscription est refusée), connecté par un
 * client à lui, et l'entreprise que l'inscription lui a créée. Le client ne renouvelle pas son
 * jeton de lui-même : un test ne laisse aucune minuterie derrière lui.
 */
export async function compteDeTest(): Promise<{ sb: SupabaseClient; entrepriseId: string }> {
  const email = `essai-${crypto.randomUUID()}@facturx.test`;
  const password = crypto.randomUUID();
  const cree = await adminDeTest().auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { cgu: '2026-11' },
  });
  if (cree.error) throw new Error(`création du compte : ${cree.error.message}`);

  const memoire = new Map<string, string>();
  const sb = createClient(variable('SUPABASE_URL'), variable('SUPABASE_ANON_KEY'), {
    auth: {
      storageKey: CLE_SESSION,
      storage: {
        getItem: (cle) => memoire.get(cle) ?? null,
        setItem: (cle, valeur) => {
          memoire.set(cle, valeur);
        },
        removeItem: (cle) => {
          memoire.delete(cle);
        },
      },
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  const connexion = await sb.auth.signInWithPassword({ email, password });
  if (connexion.error) throw new Error(`connexion : ${connexion.error.message}`);
  memoires.set(sb, memoire);

  const membre = await sb
    .from('membres')
    .select('entreprise_id')
    .eq('user_id', cree.data.user.id)
    .single<{ entreprise_id: string }>();
  if (membre.error) throw new Error(`membre : ${membre.error.message}`);
  return { sb, entrepriseId: membre.data.entreprise_id };
}

/** Une partie d'un JWT, décodée. */
const decoder = (partie: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(partie, 'base64url').toString('utf8'));
const encoder = (valeur: unknown): string =>
  Buffer.from(JSON.stringify(valeur), 'utf8').toString('base64url');

/**
 * Remplace le jeton de la session du client par un jeton expiré depuis une heure : un onglet resté
 * ouvert pendant que la session prenait fin. La session conservée garde son `expires_at`, de sorte
 * que `supabase-js` croit le jeton bon, ne tente aucun renouvellement et l'envoie ; le serveur le
 * refuse (401). La pile ne donne pas de quoi signer un jeton : celui-ci garde la signature de
 * l'ancien, qui ne correspond plus, et le serveur le refuse de la même façon.
 *
 * Rend de quoi rétablir la session d'avant, comme une reconnexion.
 */
export function perimerJeton(sb: SupabaseClient): () => void {
  const memoire = memoires.get(sb);
  const texte = memoire?.get(CLE_SESSION);
  if (!memoire || !texte) throw new Error('perimerJeton : client sans session de test');
  const session = JSON.parse(texte) as { access_token: string };
  const [entete = '', charge = '', signature = ''] = session.access_token.split('.');
  const perime = { ...decoder(charge), exp: Math.floor(Date.now() / 1000) - 3600 };
  session.access_token = `${entete}.${encoder(perime)}.${signature}`;
  memoire.set(CLE_SESSION, JSON.stringify(session));
  return () => memoire.set(CLE_SESSION, texte);
}

/** Un PDF de test : `relancer` le joint tel quel, et le simulateur d'envoi vérifie seulement `%PDF`. */
const PDF_DE_TEST = new TextEncoder().encode('%PDF-1.7\n% essai\n%%EOF\n');

/**
 * Une facture insérée comme `emettre` l'enregistre, par la clé de service. Rend son identifiant.
 * Sans PDF, sauf `pdf` (déposé au chemin de la facture : la relance le joint à son e-mail).
 *
 * Son numéro est unique sur toute la pile : ces lignes y restent (une facture ne se supprime pas), à
 * côté des jeux de données des tests de la base (supabase/tests/), qui numérotent les leurs `F-1`,
 * `A-1`… (03-suivi.test.sql les retrouve par entreprise, et s'assure que des factures d'une autre
 * entreprise aux mêmes numéros ne le gênent pas).
 */
export async function insererFacture(
  entrepriseId: string,
  options: {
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
  },
): Promise<string> {
  const admin = adminDeTest();
  const membre = await admin.from('membres').select('user_id').eq('entreprise_id', entrepriseId);
  const id = crypto.randomUUID();
  const ttc = options.ttc ?? 12000;
  const pdfChemin = options.pdfChemin?.(id) ?? `${entrepriseId}/${id}.pdf`;
  const { error } = await admin.from('factures').insert({
    id,
    entreprise_id: entrepriseId,
    numero: options.numero ?? `${options.prefixe}-SUIVI-${id.slice(0, 8)}`,
    type_code: options.typeCode ?? '380',
    date_emission: options.emission ?? aujourdhuiParis(),
    date_echeance: options.echeance ?? null,
    client_nom: 'Client',
    client_email: options.clientEmail ?? null,
    devise: options.devise ?? 'EUR',
    ht: options.ht ?? 10000,
    ttc,
    net_a_payer: ttc,
    invoice: {},
    form: options.form ?? {},
    appearance: options.appearance ?? defaultAppearance(),
    pdf_chemin: pdfChemin,
    sdk_version: 'essai',
    origine: 'emise',
    facture_origine_id: options.origine ?? null,
    emise_par: membre.data?.[0]?.user_id,
  });
  if (error) throw new Error(`facture : ${error.message}`);
  if (options.pdf) {
    const depot = await admin.storage
      .from('factures')
      .upload(pdfChemin, PDF_DE_TEST, { contentType: 'application/pdf' });
    if (depot.error) throw new Error(`PDF de test : ${depot.error.message}`);
  }
  return id;
}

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

// ---------- la relance, sans pile ----------

/** Un refus d'Edge Function, tel que `functions.invoke` le rend (`corps` : un objet, ou du texte brut). */
export const refusDeFonction = (statut: number, corps: unknown) => ({
  data: null,
  error: new FunctionsHttpError(
    new Response(typeof corps === 'string' ? corps : JSON.stringify(corps), {
      status: statut,
      headers: { 'content-type': 'application/json' },
    }),
  ),
});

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

// ---------- le serveur à nous, sans Supabase ----------

/** Un navigateur contre le site de test : un jeu de cookies, et le `Serveur` qui s'en sert. */
export interface NavigateurDeTest {
  serveur: Serveur;
  /** Les cookies que le serveur a posés (nom → valeur), comme `document.cookie` et le coffre `HttpOnly`. */
  cookies: Map<string, string>;
}

/** Le site de test : le serveur de `serveur/` sur un port libre, devant la base et MinIO de la pile. */
export interface SiteDeTest {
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
  /** Ferme le serveur, les pools, détruit la base de test et efface le stockage. */
  arreter(): Promise<void>;
}

/** Ce que `serveur/test/aide.ts` donne, et que ce module emploie. */
interface AideServeur {
  baseDeTest(): Promise<unknown>;
  stockageDeTest(): unknown;
  configDeTest: { facturxOrigine: string } & Record<string, unknown>;
  urlDe(sql: unknown): string;
  nouvelleIp(): string;
  courriels(adresse: string, nombre?: number): Promise<{ objet: string; texte: string }[]>;
  detruireBases(): Promise<void>;
  nettoyerStockages(): Promise<void>;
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
  const app = creerApp({ config, sql, stockage, auth });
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
    return { serveur: serveurHttp(base, { fetch: navigation }), cookies };
  }

  return {
    navigateur,
    async compte() {
      const nav = navigateur();
      const email = `essai-${crypto.randomUUID().slice(0, 8)}@facturx.test`;
      const motDePasse = `mdp-${crypto.randomUUID()}`;
      await nav.serveur.inscrire({ email, motDePasse, cguVersion: '2026-11' }, 'fr');
      const [courriel] = await aide.courriels(email);
      const jeton = /[?&]jeton=([^&\s"<>]+)/.exec(courriel?.texte ?? '')?.[1];
      if (!jeton) throw new Error(`aucun lien de confirmation pour ${email}`);
      await nav.serveur.confirmerAdresse(jeton);
      await nav.serveur.connecter({ email, motDePasse });
      const { entrepriseId } = await nav.serveur.lireCompte();
      return { serveur: nav.serveur, navigateur: nav, email, motDePasse, entrepriseId };
    },
    sql,
    async arreter() {
      await new Promise<void>((fini) => http.close(() => fini()));
      await fermerAuth(auth);
      await aide.detruireBases();
      await aide.nettoyerStockages();
    },
  };
}
