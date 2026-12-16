/**
 * La migration depuis Supabase (tâche 16, spec § 13), de bout en bout : la source est la pile
 * Supabase locale (`pnpm compte:start`), la cible la pile Compose. Lancés seulement avec
 * `FACTURX_MIGRATION_TESTS=1` : `pnpm serveur:test` tourne sans Supabase.
 *
 * La source n'est pas la base `postgres` de Supabase, que les tests du Studio remplissent par
 * milliers de comptes : c'est une base neuve sur le même serveur Postgres de Supabase, avec le
 * schéma exact de la base `postgres` (`auth`, `public`, `tests`, par `pg_dump -s` dans son
 * conteneur), remplie en SQL comme le ferait GoTrue (empreinte bcrypt `$2a$10$` tirée par `crypt()`
 * de Supabase). Les fichiers passent par le vrai point S3 de Supabase Storage, confinés à un
 * préfixe propre au fichier de test ; les clés S3 sont lues à l'exécution dans `supabase status -o
 * env`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, DeleteBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { toPortableJson } from '../../site-src/shared/portable.ts';
import { creerApp, type EnvServeur } from '../src/app.ts';
import { mailpitEnvoyeur } from '../src/auth/courriels.ts';
import { type Auth, creerAuth, fermerAuth } from '../src/auth/index.ts';
import { estBcrypt } from '../src/auth/mots-de-passe.ts';
import { aujourdhuiParis } from '../src/commun/dates.ts';
import { type Controle, controler } from '../src/migration/controler.ts';
import {
  DECLENCHEURS_SUSPENDUS,
  type Deps,
  MigrationRefusee,
  type Rapport,
  sha256,
  transferer,
  transfererFichiers,
} from '../src/migration/transferer.ts';
import { type Bucket, type Stockage, s3Stockage } from '../src/stockage.ts';
import {
  apparenceDeTest,
  baseDeTest,
  configDeTest,
  courriels,
  detruireBases,
  factureDeTest,
  nettoyerStockages,
  nouvelleIp,
  PILE,
  stockageDeTest,
  urlDe,
  validateurDeTest,
} from './aide.ts';

const ACTIF = process.env.FACTURX_MIGRATION_TESTS === '1';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

const RACINE = fileURLToPath(new URL('../../', import.meta.url));

/** `supabase status -o env`, lu à l'exécution : rien n'est écrit en dur, ni clé ni port. */
function statutSupabase(): Record<string, string> {
  const sortie = execFileSync('supabase', ['status', '-o', 'env'], {
    cwd: RACINE,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const env: Record<string, string> = {};
  for (const ligne of sortie.split('\n')) {
    const m = /^([A-Z0-9_]+)=(".*")$/.exec(ligne.trim());
    if (m) env[m[1] as string] = JSON.parse(m[2] as string);
  }
  return env;
}

/** Le nom du conteneur Postgres de Supabase, d'après `project_id` de supabase/config.toml. */
function conteneurSupabase(): string {
  const toml = execFileSync('cat', [`${RACINE}supabase/config.toml`], { encoding: 'utf8' });
  const projet = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  if (!projet) throw new Error('supabase/config.toml : project_id introuvable');
  return `supabase_db_${projet}`;
}

/** Le schéma de la base `postgres` de Supabase, sans les méta-commandes de psql ni `public`. */
function schemaSupabase(): string {
  const dump = execFileSync(
    'docker',
    [
      'exec',
      conteneurSupabase(),
      'pg_dump',
      '-U',
      'postgres',
      '--schema-only',
      '--no-owner',
      '--no-privileges',
      '-n',
      'auth',
      '-n',
      'public',
      '-n',
      'tests',
      '-n',
      'storage',
      'postgres',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return dump
    .split('\n')
    .filter((l) => !l.startsWith('\\'))
    .map((l) => (l === 'CREATE SCHEMA public;' ? '' : l))
    .join('\n');
}

let SUPA: Record<string, string>;
let SCHEMA: string;
const sources: string[] = [];

const urlBase = (nom: string) => {
  const u = new URL(SUPA.DB_URL as string);
  u.pathname = `/${nom}`;
  return u.href;
};

/** Une base neuve au schéma de Supabase, sur le Postgres de Supabase ; rend sa connexion. */
async function sourceNeuve(): Promise<Sql> {
  const nom = `migration_source_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(SUPA.DB_URL as string, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`create database ${nom}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  sources.push(nom);
  // Le schéma vide le chemin de recherche de sa connexion : elle est fermée ensuite.
  const schema = postgres(urlBase(nom), { max: 1, onnotice: () => {} });
  try {
    await schema.unsafe(SCHEMA);
  } finally {
    await schema.end({ timeout: 5 });
  }
  return postgres(urlBase(nom), { max: 3, onnotice: () => {} });
}

/** Une empreinte bcrypt telle que GoTrue l'écrit, tirée par le `crypt()` de la base de Supabase. */
async function empreinteSupabase(motDePasse: string): Promise<string> {
  const db = postgres(SUPA.DB_URL as string, { max: 1, onnotice: () => {} });
  try {
    const [l] = await db<{ h: string }[]>`
      select extensions.crypt(${motDePasse}, extensions.gen_salt('bf', 10)) as h`;
    return l?.h as string;
  } finally {
    await db.end({ timeout: 5 });
  }
}

/** Un stockage confiné à `prefixe` sur `reel` (comme `stockageDeTest`). */
function prefixer(reel: Stockage, prefixe: string): Stockage {
  return {
    deposer: (b, chemin, octets, type, o) => reel.deposer(b, prefixe + chemin, octets, type, o),
    lire: (b, chemin) => reel.lire(b, prefixe + chemin),
    lireAvecType: (b, chemin) => reel.lireAvecType(b, prefixe + chemin),
    supprimer: (b, chemins) =>
      reel.supprimer(
        b,
        chemins.map((c) => prefixe + c),
      ),
    async *lister(b, p) {
      for await (const o of reel.lister(b, prefixe + p)) {
        yield { ...o, chemin: o.chemin.slice(prefixe.length) };
      }
    },
    urlSignee: (b, chemin, secondes) => reel.urlSignee(b, prefixe + chemin, secondes),
  };
}

const configS3Supabase = () => ({
  s3Endpoint: SUPA.STORAGE_S3_URL as string,
  s3Region: SUPA.S3_PROTOCOL_REGION as string,
  s3Cle: SUPA.S3_PROTOCOL_ACCESS_KEY_ID as string,
  s3Secret: SUPA.S3_PROTOCOL_ACCESS_KEY_SECRET as string,
});

const prefixesSource: string[] = [];

/** Les buckets `factures` et `fichiers` de Supabase, confinés à un préfixe neuf. */
function stockageSupabase(): Stockage {
  const prefixe = `test-migration-${randomUUID()}/`;
  prefixesSource.push(prefixe);
  return prefixer(
    s3Stockage({
      ...configS3Supabase(),
      s3BucketFactures: 'factures',
      s3BucketFichiers: 'fichiers',
    }),
    prefixe,
  );
}

async function viderSupabase(): Promise<void> {
  const reel = s3Stockage({
    ...configS3Supabase(),
    s3BucketFactures: 'factures',
    s3BucketFichiers: 'fichiers',
  });
  for (const prefixe of prefixesSource.splice(0)) {
    for (const b of ['factures', 'fichiers'] satisfies Bucket[]) {
      const tous: string[] = [];
      for await (const o of reel.lister(b, prefixe)) tous.push(o.chemin);
      if (tous.length > 0) await reel.supprimer(b, tous);
    }
  }
}

/**
 * L'URL du propriétaire d'une base de `baseDeTest` (même mot de passe local que `facturx_serveur`).
 */
const urlProprietaire = (sql: Sql) =>
  urlDe(sql).replace('//facturx_serveur:', '//facturx_proprietaire:');

const proprietaires: Sql[] = [];
function proprietaire(sql: Sql): Sql {
  const p = postgres(urlProprietaire(sql), { max: 3, onnotice: () => {} });
  proprietaires.push(p);
  return p;
}

// -------------------------------------------------------------------------------------------------
// Le jeu de données de la source
// -------------------------------------------------------------------------------------------------

interface Jeu {
  /**
   * Confirmé, adresse rangée en majuscules, mot de passe de 6 caractères (le minimum de Supabase).
   */
  a: { id: string; email: string; motDePasse: string; entreprise: string; brouillon: string };
  /** Non confirmé. */
  b: { id: string; email: string; motDePasse: string; entreprise: string; brouillon: string };
  /** Sans empreinte (compte créé hors mot de passe). */
  c: { id: string; email: string };
  factures: { id: string; numero: string; ttc: number }[];
  pdf: Record<string, Uint8Array>;
}

const ANNEE = aujourdhuiParis(new Date()).slice(0, 4);

async function creerCompteSupabase(
  src: Sql,
  email: string,
  empreinte: string,
  confirme: boolean,
  langue?: unknown,
): Promise<{ id: string; entreprise: string }> {
  const id = randomUUID();
  // Les métadonnées que le Studio écrivait : les CGU, et la langue de D76 quand il l'a posée.
  const meta = JSON.stringify({ cgu: '2026-11', ...(langue === undefined ? {} : { langue }) });
  await src`
    insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                            raw_user_meta_data, created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', ${id}, 'authenticated', 'authenticated', ${email},
            ${empreinte}, ${confirme ? new Date(Date.now() - 86_400_000) : null},
            ${meta}::text::jsonb, now() - interval '30 days', now() - interval '1 day')`;
  const [m] = await src<
    { e: string }[]
  >`select entreprise_id as e from membres where user_id = ${id}`;
  return { id, entreprise: m?.e as string };
}

const json = (v: unknown) => JSON.stringify(v);

async function semer(src: Sql, s3: Stockage): Promise<Jeu> {
  const u = randomUUID().slice(0, 8);
  const a = { email: `Migre-${u}@Exemple.fr`, motDePasse: 'abcdef' };
  const b = { email: `nonconfirme-${u}@exemple.fr`, motDePasse: 'motdepasse-b' };
  const c = { email: `sansempreinte-${u}@exemple.fr` };
  // Les langues de D76 : « en » ; aucune (un compte d'avant D76) ; une valeur qui n'est pas une
  // langue (Supabase gardait tout, et écrivait alors en français).
  const ca = await creerCompteSupabase(
    src,
    a.email,
    await empreinteSupabase(a.motDePasse),
    true,
    'en',
  );
  const cb = await creerCompteSupabase(src, b.email, await empreinteSupabase(b.motDePasse), false);
  const cc = await creerCompteSupabase(src, c.email, '', true, 42);

  const E = ca.entreprise;
  // Un `jsonb` qui vaut le littéral `null` reste `null` en JSON, pas `NULL` en SQL.
  await src`update entreprises set apparence_defaut = 'null'::jsonb where id = ${cb.entreprise}`;
  await src`update entreprises set profil = jsonb_set(profil, '{seller,name}', '"Atelier Migré"')
             where id = ${E}`;
  await src`insert into clients (id, entreprise_id, party, nom, email)
             values ('c-1', ${E}, ${json({ name: 'Client Démo SARL' })}::text::jsonb, 'Client Démo SARL',
                     'client@exemple.fr')`;
  await src`insert into produits (id, entreprise_id, fiche, nom)
             values ('p-1', ${E}, ${json({ name: 'Conception' })}::text::jsonb, 'Conception')`;
  const [ba] = await src<{ id: string }[]>`
    insert into brouillons (entreprise_id, form, appearance)
    values (${E}, ${json({ id: 'F-0000-0000' })}::text::jsonb, ${json(apparenceDeTest())}::text::jsonb)
    returning id`;
  const [bb] = await src<{ id: string }[]>`
    insert into brouillons (entreprise_id, form, appearance)
    values (${cb.entreprise}, ${json({ id: 'F-0000-0000' })}::text::jsonb,
            ${json(apparenceDeTest())}::text::jsonb)
    returning id`;

  // Trois factures : F1 payée en entier, puis F2, puis l'avoir F3 qui corrige F1. L'avoir, émis
  // après le paiement, fait que le contrôle des paiements refuserait de rejouer ce paiement à
  // l'import.
  const facture = factureDeTest();
  const factures: Jeu['factures'] = [];
  const pdf: Record<string, Uint8Array> = {};
  const modeles = [
    { type: '380', ttc: 518400, origine: null as string | null },
    { type: '380', ttc: 120000, origine: null as string | null },
    { type: '381', ttc: 100000, origine: 'F1' },
  ];
  for (const [i, m] of modeles.entries()) {
    const id = randomUUID();
    const numero = `F-${ANNEE}-${String(i + 1).padStart(4, '0')}`;
    const origine = m.origine === 'F1' ? (factures[0]?.id ?? null) : null;
    await src`
      insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
                            client_id, client_nom, client_email, devise, ht, ttc, net_a_payer, invoice,
                            form, appearance, pdf_chemin, sdk_version, facture_origine_id, origine,
                            emise_le, emise_par)
      values (${id}, ${E}, ${numero}, ${m.type}, ${`${ANNEE}-01-0${i + 2}`}, ${`${ANNEE}-02-0${i + 2}`},
              'c-1', 'Client Démo SARL', 'client@exemple.fr', 'EUR', ${Math.round(m.ttc / 1.2)},
              ${m.ttc}, ${m.ttc}, ${json({ ...facture, id: numero })}::text::jsonb,
              ${json({ id: numero })}::text::jsonb, ${json(apparenceDeTest())}::text::jsonb,
              ${`${E}/${id}.pdf`}, '0.0.0-essai', ${origine}, 'emise',
              now() - make_interval(days => ${10 - i * 3}), ${ca.id})`;
    factures.push({ id, numero, ttc: m.ttc });
    if (i === 0) {
      await src`
        insert into paiements (entreprise_id, facture_id, date, montant, moyen, cree_le, cree_par)
        values (${E}, ${id}, ${`${ANNEE}-01-05`}, ${m.ttc}, 'virement', now() - interval '9 days',
                ${ca.id})`;
    }
    const octets = new TextEncoder().encode(`%PDF-1.7 essai ${numero} ${randomUUID()}`);
    pdf[id] = octets;
    await s3.deposer('factures', `${E}/${id}.pdf`, octets, 'application/pdf', { remplacer: true });
  }
  await src`update numerotation set prochain = 4 where entreprise_id = ${E}`;
  await src`
    insert into relances (entreprise_id, facture_id, niveau, destinataire, objet, corps, message_id, etat)
    values (${E}, ${(factures[1] as Jeu['factures'][number]).id}, 1, 'client@exemple.fr', 'Rappel', 'Bonjour', 'm-1', 'envoyee')`;
  // C n'a pas d'entreprise (le Rapport le compte) ; Supabase a un bucket `polices`, sans cible.
  await src`delete from membres where user_id = ${cc.id}`;
  await src`insert into storage.buckets (id, name) values ('polices', 'polices')`;
  await src`insert into storage.objects (bucket_id, name) values ('polices', 'geist.ttf')`;
  await s3.deposer(
    'fichiers',
    `${E}/logo.png`,
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
    'image/png',
    { remplacer: true },
  );

  return {
    a: { ...a, id: ca.id, entreprise: E, brouillon: ba?.id as string },
    b: { ...b, id: cb.id, entreprise: cb.entreprise, brouillon: bb?.id as string },
    c: { ...c, id: cc.id },
    factures,
    pdf,
  };
}

// -------------------------------------------------------------------------------------------------
// Le nouveau serveur, sur la cible
// -------------------------------------------------------------------------------------------------

interface Serveur {
  app: Hono<EnvServeur>;
  auth: Auth;
}

function serveurSur(sql: Sql, stockage: Stockage): Serveur {
  const config = { ...configDeTest, databaseUrl: urlDe(sql) };
  const auth = creerAuth(config, sql, mailpitEnvoyeur);
  return { app: creerApp({ config, sql, stockage, auth, validateur: validateurDeTest }), auth };
}

async function appeler(
  app: Hono<EnvServeur>,
  chemin: string,
  { methode = 'POST', corps, cookie }: { methode?: string; corps?: unknown; cookie?: string } = {},
): Promise<Response> {
  return app.request(chemin, {
    method: methode,
    headers: {
      origin: configDeTest.facturxOrigine,
      'x-real-ip': nouvelleIp(),
      ...(cookie ? { cookie } : {}),
      ...(corps === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(corps === undefined ? {} : { body: toPortableJson(corps) }),
  });
}

async function connecter(app: Hono<EnvServeur>, email: string, motDePasse: string) {
  const r = await appeler(app, '/serveur/auth/sign-in/email', {
    corps: { email, password: motDePasse },
  });
  const cookie = r.headers
    .getSetCookie()
    .map((l) => l.split(';')[0] as string)
    .filter((p) => !p.endsWith('='))
    .join('; ');
  return { status: r.status, cookie };
}

/** Le jeton du dernier courriel reçu par `email` (le `n`-ième). */
async function jetonRecu(email: string, n = 1): Promise<string> {
  const recus = await courriels(email, n);
  const jeton = /[#&]jeton=([^&\s"<>]+)/.exec(recus.at(-1)?.texte ?? '')?.[1];
  if (!jeton) throw new Error('aucun jeton dans le courriel');
  return jeton;
}

// -------------------------------------------------------------------------------------------------

describe.skipIf(!ACTIF)('migration depuis Supabase', () => {
  let src: Sql;
  let s3Source: Stockage;
  let cibleServeur: Sql;
  let cible: Sql;
  let s3Cible: Stockage;
  let deps: Deps;
  let jeu: Jeu;
  let rapport: Rapport;
  let serveur: Serveur;
  const serveurs: Serveur[] = [];

  beforeAll(async () => {
    SUPA = statutSupabase();
    SCHEMA = schemaSupabase();
    src = await sourceNeuve();
    s3Source = stockageSupabase();
    jeu = await semer(src, s3Source);
    cibleServeur = await baseDeTest();
    cible = proprietaire(cibleServeur);
    s3Cible = stockageDeTest();
    deps = { source: src, cible, s3Source, s3Cible };
    rapport = await transferer(deps);
    serveur = serveurSur(cibleServeur, s3Cible);
    serveurs.push(serveur);
  });

  afterAll(async () => {
    for (const s of serveurs) await fermerAuth(s.auth);
    await src?.end({ timeout: 5 });
    for (const p of proprietaires) await p.end({ timeout: 5 });
    await detruireBases();
    await nettoyerStockages();
    await viderSupabase();
    if (SUPA?.DB_URL) {
      const admin = postgres(SUPA.DB_URL, { max: 1, onnotice: () => {} });
      try {
        for (const nom of sources.splice(0)) {
          await admin.unsafe(`drop database if exists ${nom} with (force)`);
        }
      } finally {
        await admin.end({ timeout: 5 });
      }
    }
  });

  it('transfert puis contrôle : aucun écart', async () => {
    expect(rapport.utilisateurs).toBe(3);
    expect(rapport.nonConfirmes).toBe(1);
    expect(rapport.sansMotDePasse).toEqual([jeu.c.id]);
    // La langue `42` de c n'en est pas une : reprise sans, et signalée (l'identifiant seul).
    expect(rapport.languesIgnorees).toEqual([jeu.c.id]);
    expect(rapport.sansEntreprise).toBe(1);
    expect(rapport.sansCible.bucket_polices).toBe(1);
    expect(rapport.lignes).toEqual({
      utilisateurs: 3,
      comptes_auth: 3,
      entreprises: 3,
      membres: 2,
      numerotation: 3,
      clients: 1,
      produits: 1,
      brouillons: 2,
      factures: 3,
      paiements: 1,
      relances: 1,
    });
    expect(rapport.fichiers).toEqual({
      factures: { copies: 3, deja: 0 },
      fichiers: { copies: 1, deja: 0 },
    });
    expect(rapport.declencheursSuspendus).toEqual([
      { table: 'utilisateurs', nom: 'creer_entreprise_a_l_inscription' },
      { table: 'paiements', nom: 'paiements_avant_insertion' },
    ]);
    expect(Object.keys(rapport.sansCible)).toEqual(
      expect.arrayContaining(['identites', 'sessions', 'jetons_rafraichissement', 'journal_audit']),
    );

    // Les déclencheurs suspendus sont réactivés ; l'adresse est en minuscules ; l'empreinte est
    // celle de Supabase ; l'entreprise est celle de la source, pas une neuve.
    const inactifs = await cible`
      select t.tgname from pg_trigger t join pg_class r on r.oid = t.tgrelid
       where r.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'O'`;
    expect(inactifs).toEqual([]);
    const [ua] = await cible<{ email: string; mot_de_passe: string; entreprise_id: string }[]>`
      select u.email, c.mot_de_passe, m.entreprise_id from utilisateurs u
        join comptes_auth c on c.utilisateur_id = u.id and c.fournisseur = 'credential'
        join membres m on m.user_id = u.id
       where u.id = ${jeu.a.id}`;
    expect(ua?.email).toBe(jeu.a.email.toLowerCase());
    expect(ua?.mot_de_passe).toMatch(/^\$2a\$10\$/);
    expect(ua?.entreprise_id).toBe(jeu.a.entreprise);
    // La langue de D76 : « en » reprise ; sans langue, ou une valeur qui n'en est pas une : aucune
    // (les e-mails restent en français, comme sous Supabase).
    const langues = await cible<{ id: string; langue: string | null }[]>`
      select id::text, langue from utilisateurs order by id`;
    expect(Object.fromEntries(langues.map((l) => [l.id, l.langue]))).toEqual({
      [jeu.a.id]: 'en',
      [jeu.b.id]: null,
      [jeu.c.id]: null,
    });

    const controle = await controler(deps);
    expect(controle.ecarts).toEqual([]);
    expect(controle.lignes.factures).toEqual({ source: 3, cible: 3 });
    expect(controle.lignes.utilisateurs).toEqual({ source: 3, cible: 3 });
    expect(controle.fichiers).toEqual({ factures: 3, fichiers: 1 });
    expect(controle.empreintesConverties).toBe(0);
  });

  it('un TTC modifié dans la cible : écart signalé, sans adresse ni valeur personnelle', async () => {
    const f1 = jeu.factures[0] as Jeu['factures'][number];
    const modifier = (ttc: number, email: string) =>
      cible.begin(async (q) => {
        // Une facture émise ne change pas : seul le drapeau de purge laisse le test la toucher.
        await q`set local facturx.purge = 'on'`;
        await q`update factures set ttc = ${ttc}, client_email = ${email} where id = ${f1.id}`;
      });
    await modifier(f1.ttc + 1, 'autre@exemple.fr');
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await modifier(f1.ttc, 'client@exemple.fr');
    }
    expect(controle.ecarts).toEqual([
      {
        table: 'factures',
        cle: f1.id,
        champ: 'client_email',
        source: '(masqué)',
        cible: '(masqué)',
      },
      { table: 'factures', cle: f1.id, champ: 'ttc', source: '518400', cible: '518401' },
      {
        table: 'factures (par entreprise)',
        cle: jeu.a.entreprise,
        champ: 'somme_ttc',
        source: '738400',
        cible: '738401',
      },
    ]);
    expect(JSON.stringify(controle)).not.toContain('@');
    expect((await controler(deps)).ecarts).toEqual([]);
  });

  it('une empreinte ou une confirmation différente : écart signalé, empreinte masquée', async () => {
    const [avant] = await cible<{ h: string }[]>`
      select mot_de_passe as h from comptes_auth where utilisateur_id = ${jeu.a.id}`;
    await cible`update comptes_auth set mot_de_passe = ${await empreinteSupabase('autre!')}
                 where utilisateur_id = ${jeu.a.id}`;
    await cible`update utilisateurs set email_verifie = true where id = ${jeu.b.id}`;
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await cible`update comptes_auth set mot_de_passe = ${avant?.h as string}
                   where utilisateur_id = ${jeu.a.id}`;
      await cible`update utilisateurs set email_verifie = false where id = ${jeu.b.id}`;
    }
    expect(controle.ecarts).toEqual([
      {
        table: 'comptes_auth',
        cle: `${jeu.a.id}/credential`,
        champ: 'mot_de_passe',
        source: '(masqué)',
        cible: '(masqué)',
      },
      {
        table: 'utilisateurs',
        cle: jeu.b.id,
        champ: 'email_verifie',
        source: 'false',
        cible: 'true',
      },
    ]);
    expect(JSON.stringify(controle)).not.toContain('$2a$');
  });

  it('une empreinte remplacée par autre chose qu’un scrypt : écart, pas une conversion', async () => {
    const [avant] = await cible<{ h: string }[]>`
      select mot_de_passe as h from comptes_auth where utilisateur_id = ${jeu.a.id}`;
    for (const mauvaise of ['x', '', `${'a'.repeat(32)}:${'b'.repeat(127)}`]) {
      await cible`update comptes_auth set mot_de_passe = ${mauvaise} where utilisateur_id = ${jeu.a.id}`;
      let controle: Controle;
      try {
        controle = await controler(deps);
      } finally {
        await cible`update comptes_auth set mot_de_passe = ${avant?.h as string}
                     where utilisateur_id = ${jeu.a.id}`;
      }
      expect(controle.ecarts).toEqual([
        {
          table: 'comptes_auth',
          cle: `${jeu.a.id}/credential`,
          champ: 'mot_de_passe',
          source: '(masqué)',
          cible: '(masqué)',
        },
      ]);
      expect(controle.empreintesConverties).toBe(0);
    }
  });

  it('une clé en double dans la cible : écart, rien n’est replié', async () => {
    await cible`
      insert into comptes_auth (utilisateur_id, compte_id, fournisseur, mot_de_passe)
      select utilisateur_id, compte_id, fournisseur, mot_de_passe from comptes_auth
       where utilisateur_id = ${jeu.a.id}`;
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await cible`
        delete from comptes_auth where utilisateur_id = ${jeu.a.id}
           and id <> (select min(id::text)::uuid from comptes_auth where utilisateur_id = ${jeu.a.id})`;
    }
    expect(controle.ecarts).toEqual([
      { table: 'comptes_auth', cle: '*', champ: 'nombre de lignes', source: '3', cible: '4' },
      {
        table: 'comptes_auth',
        cle: `${jeu.a.id}/credential`,
        champ: 'clé en double',
        source: null,
        cible: 'plusieurs lignes',
      },
    ]);
    expect(controle.lignes.comptes_auth).toEqual({ source: 3, cible: 4 });
  });

  it('un texte libre différent (relances.objet) : écart masqué', async () => {
    const [r] = await cible<{ id: string }[]>`select id from relances`;
    const modifier = (objet: string) =>
      cible.begin(async (q) => {
        await q`set local facturx.purge = 'on'`;
        await q`update relances set objet = ${objet} where id = ${r?.id as string}`;
      });
    await modifier('Rappel à Marie Dupont, marie@exemple.fr');
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await modifier('Rappel');
    }
    expect(controle.ecarts).toEqual([
      { table: 'relances', cle: r?.id, champ: 'objet', source: '(masqué)', cible: '(masqué)' },
    ]);
    expect(JSON.stringify(controle)).not.toMatch(/Marie|@|Rappel/);
  });

  it('une vérification déjà en base juste après le transfert : écart', async () => {
    await cible`insert into verifications (identifiant, valeur, expire_le)
                values ('essai', 'x', now() + interval '1 hour')`;
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await cible`delete from verifications where identifiant = 'essai'`;
    }
    expect(controle.ecarts).toEqual([
      { table: 'verifications', cle: '*', champ: 'nombre de lignes', source: '0', cible: '1' },
    ]);
  });

  it('un PDF manquant : écart signalé', async () => {
    const f2 = jeu.factures[1] as Jeu['factures'][number];
    const chemin = `${jeu.a.entreprise}/${f2.id}.pdf`;
    await s3Cible.supprimer('factures', [chemin]);
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await s3Cible.deposer('factures', chemin, jeu.pdf[f2.id] as Uint8Array, 'application/pdf', {
        remplacer: false,
      });
    }
    expect(controle.ecarts).toEqual([
      {
        table: 'bucket:factures',
        cle: chemin,
        champ: 'présence',
        source: 'présent',
        cible: 'absent',
      },
    ]);

    // Et un PDF altéré : l'empreinte diffère.
    await s3Cible.deposer(
      'factures',
      chemin,
      new TextEncoder().encode('%PDF-altere'),
      'application/pdf',
      {
        remplacer: true,
      },
    );
    try {
      controle = await controler(deps);
    } finally {
      await s3Cible.deposer('factures', chemin, jeu.pdf[f2.id] as Uint8Array, 'application/pdf', {
        remplacer: true,
      });
    }
    expect(controle.ecarts).toEqual([
      expect.objectContaining({ table: 'bucket:factures', cle: chemin, champ: 'empreinte sha256' }),
    ]);
    expect((await controler(deps)).ecarts).toEqual([]);
  });

  it('une langue différente dans la cible : écart signalé, valeur affichée', async () => {
    await cible`update utilisateurs set langue = 'fr' where id = ${jeu.a.id}`;
    let controle: Controle;
    try {
      controle = await controler(deps);
    } finally {
      await cible`update utilisateurs set langue = 'en' where id = ${jeu.a.id}`;
    }
    expect(controle.ecarts).toEqual([
      { table: 'utilisateurs', cle: jeu.a.id, champ: 'langue', source: 'en', cible: 'fr' },
    ]);
    expect((await controler(deps)).ecarts).toEqual([]);
  });

  it('une cible sans la colonne langue (0003 non jouée) : refus, rien n’est écrit', async () => {
    const autre = proprietaire(await baseDeTest());
    await autre`alter table utilisateurs drop column langue`;
    const e = await transferer({ ...deps, cible: autre }).catch((x) => x);
    expect(e).toBeInstanceOf(MigrationRefusee);
    expect(e.details.colonnes).toEqual(['utilisateurs.langue (absente)']);
    expect(await autre`select count(*)::int as n from utilisateurs`).toEqual([{ n: 0 }]);
  });

  it('une cible déjà remplie : refus, rien n’est écrit', async () => {
    const avant = await cible`select count(*)::int as n from utilisateurs`;
    const e = await transferer(deps).catch((x) => x);
    expect(e).toBeInstanceOf(MigrationRefusee);
    expect(e.details.tables).toEqual(expect.arrayContaining(['utilisateurs', 'entreprises']));
    expect(await cible`select count(*)::int as n from utilisateurs`).toEqual(avant);
  });

  it('un utilisateur migré se connecte au nouveau serveur avec son mot de passe et lit sa facture', async () => {
    const { app } = serveur;
    // Rangée `Migre-…@Exemple.fr` dans auth.users, l'adresse se tape en minuscules ; le mot de
    // passe a 6 caractères, le minimum de Supabase.
    expect((await connecter(app, jeu.a.email.toLowerCase(), 'abcdeg')).status).toBe(401);
    const { status, cookie } = await connecter(app, jeu.a.email.toLowerCase(), jeu.a.motDePasse);
    expect(status).toBe(200);
    const [h] = await cible<{ h: string }[]>`
      select mot_de_passe as h from comptes_auth where utilisateur_id = ${jeu.a.id}`;
    expect(estBcrypt(h?.h as string)).toBe(false);
    // Le contrôle admet l'empreinte convertie, et la compte ; la session ouverte, elle, est un
    // écart : le contrôle se lance avant toute connexion.
    const controle = await controler(deps);
    expect(controle.ecarts).toEqual([
      { table: 'sessions', cle: '*', champ: 'nombre de lignes', source: '0', cible: '1' },
    ]);
    expect(controle.empreintesConverties).toBe(1);
    // Et l'adresse telle que Supabase la gardait, en majuscules, trouve aussi le compte.
    expect((await connecter(app, jeu.a.email, jeu.a.motDePasse)).status).toBe(200);

    const f1 = jeu.factures[0] as Jeu['factures'][number];
    const lue = await appeler(app, `/serveur/donnees/factures/${f1.id}`, {
      methode: 'GET',
      cookie,
    });
    expect(lue.status).toBe(200);
    expect(await lue.json()).toMatchObject({ id: f1.id, numero: f1.numero, ttc: f1.ttc });

    const pdf = await appeler(app, `/serveur/donnees/factures/${f1.id}/pdf`, {
      methode: 'GET',
      cookie,
    });
    expect(pdf.status).toBe(200);
    const { url } = (await pdf.json()) as { url: string };
    const octets = new Uint8Array(await (await fetch(url)).arrayBuffer());
    expect(sha256(octets)).toBe(sha256(jeu.pdf[f1.id] as Uint8Array));

    // Elle émet une nouvelle facture : le numéro suivant de sa numérotation reprise.
    const emise = await appeler(app, '/serveur/emettre', {
      cookie,
      corps: {
        brouillonId: jeu.a.brouillon,
        version: 1,
        invoice: factureDeTest(),
        appearance: apparenceDeTest(),
      },
    });
    expect(emise.status).toBe(201);
    expect(((await emise.json()) as { numero: string }).numero).toBe(`F-${ANNEE}-0004`);
  });

  it('non confirmé à la migration : renvoi, confirmation, émission', async () => {
    const { app } = serveur;
    // Ses liens de Supabase sont morts, et il ne se connecte pas tant qu'il n'a pas confirmé.
    expect((await connecter(app, jeu.b.email, jeu.b.motDePasse)).status).toBe(403);
    const renvoi = await appeler(app, '/serveur/auth/send-verification-email', {
      corps: { email: jeu.b.email },
    });
    expect(renvoi.status).toBe(200);
    const confirmation = await appeler(app, '/serveur/auth/verifier', {
      corps: { jeton: await jetonRecu(jeu.b.email) },
    });
    expect(confirmation.status).toBe(200);
    // Rangée en minuscules, l'adresse tapée en majuscules trouve le compte.
    const { status, cookie } = await connecter(app, jeu.b.email.toUpperCase(), jeu.b.motDePasse);
    expect(status).toBe(200);

    const emise = await appeler(app, '/serveur/emettre', {
      cookie,
      corps: {
        brouillonId: jeu.b.brouillon,
        version: 1,
        invoice: factureDeTest(),
        appearance: apparenceDeTest(),
      },
    });
    expect(emise.status).toBe(201);
    expect(((await emise.json()) as { numero: string }).numero).toBe(`F-${ANNEE}-0001`);
  });

  it('sans empreinte : repris, signalé, et « mot de passe oublié » lui en donne une', async () => {
    const { app } = serveur;
    expect((await connecter(app, jeu.c.email, 'nimportequoi')).status).toBe(401);
    const demande = await appeler(app, '/serveur/auth/request-password-reset', {
      corps: { email: jeu.c.email },
    });
    expect(demande.status).toBe(200);
    const reinit = await appeler(app, '/serveur/auth/reset-password', {
      corps: { token: await jetonRecu(jeu.c.email), newPassword: 'nouveau-mdp' },
    });
    expect(reinit.status).toBe(200);
    expect((await connecter(app, jeu.c.email, 'nouveau-mdp')).status).toBe(200);
  });

  it('deux adresses identiques à la casse près : arrêt, identifiants cités, cible intacte', async () => {
    const autre = await sourceNeuve();
    try {
      const u = randomUUID().slice(0, 8);
      const x = await creerCompteSupabase(autre, `double-${u}@exemple.fr`, '', true);
      const y = await creerCompteSupabase(autre, `Double-${u}@Exemple.fr`, '', true);
      const vide = await baseDeTest();
      const s3 = stockageDeTest();
      const s3s = stockageSupabase();
      await s3s.deposer(
        'factures',
        `${x.entreprise}/f.pdf`,
        new Uint8Array([1]),
        'application/pdf',
        {
          remplacer: true,
        },
      );
      const e = await transferer({
        source: autre,
        cible: proprietaire(vide),
        s3Source: s3s,
        s3Cible: s3,
      }).catch((err) => err);
      expect(e).toBeInstanceOf(MigrationRefusee);
      expect(e.details).toEqual({
        adresses_en_double_a_la_casse_pres: [[x.id, y.id].sort().join(' = ')],
      });
      expect(JSON.stringify({ m: e.message, d: e.details })).not.toContain('@');
      // Rien n'a été écrit : ni base, ni fichier.
      const p = proprietaire(vide);
      expect(await p`select count(*)::int as n from utilisateurs`).toEqual([{ n: 0 }]);
      expect(await p`select count(*)::int as n from entreprises`).toEqual([{ n: 0 }]);
      expect(await s3.lire('factures', `${x.entreprise}/f.pdf`)).toBeUndefined();
    } finally {
      await autre.end({ timeout: 5 });
    }
  });

  it('un échec pendant l’import : la cible reste vide ; relancé, les fichiers déjà copiés sont reconnus', async () => {
    const vide = await baseDeTest();
    const p = proprietaire(vide);
    // Un déclencheur d'essai fait échouer la dernière table copiée, les relances.
    await p.unsafe(`
      create function public.essai_panne() returns trigger language plpgsql as
        $$ begin raise exception 'ESSAI_PANNE'; end $$;
      create trigger essai_panne before insert on public.relances
        for each row execute function public.essai_panne();`);
    const s3 = stockageDeTest();
    const essai = { ...deps, cible: p, s3Cible: s3 };
    const e = await transferer(essai).catch((x) => x);
    expect(String(e?.message)).toContain('ESSAI_PANNE');
    for (const t of ['utilisateurs', 'comptes_auth', 'entreprises', 'factures', 'paiements']) {
      expect(await p.unsafe(`select count(*)::int as n from public.${t}`)).toEqual([{ n: 0 }]);
    }
    // Les déclencheurs suspendus le sont restés le temps de la transaction seulement.
    const etats = await p<{ nom: string; etat: string }[]>`
      select tgname as nom, tgenabled as etat from pg_trigger
       where tgname in ${p(DECLENCHEURS_SUSPENDUS.map((d) => d.nom))} order by 1`;
    expect(etats).toEqual([
      { nom: 'creer_entreprise_a_l_inscription', etat: 'O' },
      { nom: 'paiements_avant_insertion', etat: 'O' },
    ]);

    await p.unsafe(
      'drop trigger essai_panne on public.relances; drop function public.essai_panne()',
    );
    const relance = await transferer(essai);
    expect(relance.fichiers).toEqual({
      factures: { copies: 0, deja: 3 },
      fichiers: { copies: 0, deja: 1 },
    });
    expect((await controler(essai)).ecarts).toEqual([]);
  });

  it('ordre de repli : fichiers seulement puis base seulement, chaque moitié contrôlée ; un fichier arrivé entre les deux est vu par le contrôle complet', async () => {
    const p = proprietaire(await baseDeTest());
    const essai = { ...deps, cible: p, s3Cible: stockageDeTest() };

    expect(await transfererFichiers(essai)).toEqual({
      fichiers: { factures: { copies: 3, deja: 0 }, fichiers: { copies: 1, deja: 0 } },
    });
    for (const t of ['utilisateurs', 'entreprises', 'factures']) {
      expect(await p.unsafe(`select count(*)::int as n from public.${t}`)).toEqual([{ n: 0 }]);
    }
    const fichiers = await controler(essai, { partie: 'fichiers' });
    expect(fichiers.ecarts).toEqual([]);
    expect(fichiers.fichiers).toEqual({ factures: 3, fichiers: 1 });

    // Un fichier déposé dans la source après la copie des fichiers.
    const tard = `${jeu.a.entreprise}/logo-tardif`;
    await s3Source.deposer('fichiers', tard, new Uint8Array([7, 7, 7]), 'image/png', {
      remplacer: true,
    });
    try {
      const base = await transferer(essai, { baseSeulement: true });
      expect(base.fichiers).toBeNull();
      expect(base.lignes.factures).toBe(3);
      expect((await controler(essai, { partie: 'base' })).ecarts).toEqual([]);
      // La moitié « base » ne lit pas les buckets ; le contrôle complet voit le fichier tardif.
      const complet = await controler(essai);
      expect(complet.ecarts).toEqual([
        {
          table: 'bucket:fichiers',
          cle: tard,
          champ: 'présence',
          source: 'présent',
          cible: 'absent',
        },
      ]);
      // Une seconde copie des fichiers refuse une cible dont la base est remplie.
      expect(await transfererFichiers(essai).catch((x) => x)).toBeInstanceOf(MigrationRefusee);
    } finally {
      await s3Source.supprimer('fichiers', [tard]);
    }
  });

  it('sans la suspension du contrôle des paiements, l’import échouerait (PAIEMENT_EXCESSIF)', async () => {
    // Contre-épreuve : le paiement de F1, rejoué sous `paiements_avant_insertion` alors que l'avoir
    // F3 est déjà là, est refusé ; Supabase l'avait accepté avant l'avoir.
    const p = proprietaire(await baseDeTest());
    const i = DECLENCHEURS_SUSPENDUS.findIndex((d) => d.nom === 'paiements_avant_insertion');
    const [retire] = DECLENCHEURS_SUSPENDUS.splice(i, 1);
    try {
      const e = await transferer({ ...deps, cible: p, s3Cible: stockageDeTest() }).catch((x) => x);
      expect(String(e?.message)).toContain('PAIEMENT_EXCESSIF');
    } finally {
      DECLENCHEURS_SUSPENDUS.splice(i, 0, retire as (typeof DECLENCHEURS_SUSPENDUS)[number]);
    }
    expect(await p`select count(*)::int as n from utilisateurs`).toEqual([{ n: 0 }]);
  });

  it('cli : transferer puis controler, une ligne JSON chacun, code 1 sur écart', async () => {
    const autre = await sourceNeuve();
    const suffixe = randomUUID().slice(0, 8);
    const seaux = {
      sf: `migr-${suffixe}-sf`,
      sp: `migr-${suffixe}-sp`,
      cf: `migr-${suffixe}-cf`,
      cp: `migr-${suffixe}-cp`,
    };
    const supabaseS3 = new S3Client({
      endpoint: SUPA.STORAGE_S3_URL as string,
      region: SUPA.S3_PROTOCOL_REGION as string,
      credentials: {
        accessKeyId: SUPA.S3_PROTOCOL_ACCESS_KEY_ID as string,
        secretAccessKey: SUPA.S3_PROTOCOL_ACCESS_KEY_SECRET as string,
      },
      forcePathStyle: true,
    });
    const minio = new S3Client({
      endpoint: PILE.s3,
      region: configDeTest.s3Region,
      credentials: { accessKeyId: configDeTest.s3Cle, secretAccessKey: configDeTest.s3Secret },
      forcePathStyle: true,
    });
    for (const b of [seaux.sf, seaux.sp])
      await supabaseS3.send(new CreateBucketCommand({ Bucket: b }));
    for (const b of [seaux.cf, seaux.cp]) await minio.send(new CreateBucketCommand({ Bucket: b }));
    const sourceS3 = s3Stockage({
      ...configS3Supabase(),
      s3BucketFactures: seaux.sf,
      s3BucketFichiers: seaux.sp,
    });
    const cibleS3 = s3Stockage({
      ...configDeTest,
      s3BucketFactures: seaux.cf,
      s3BucketFichiers: seaux.cp,
    });
    const vide = await baseDeTest();
    try {
      const x = await creerCompteSupabase(autre, `cli-${suffixe}@exemple.fr`, '', true);
      await sourceS3.deposer(
        'factures',
        `${x.entreprise}/a.pdf`,
        new Uint8Array([1, 2]),
        'application/pdf',
        {
          remplacer: true,
        },
      );
      const env = {
        ...process.env,
        MIGRATION_SOURCE_URL: urlBase(sources.at(-1) as string),
        MIGRATION_CIBLE_URL: urlProprietaire(vide),
        SOURCE_S3_ENDPOINT: SUPA.STORAGE_S3_URL,
        SOURCE_S3_REGION: SUPA.S3_PROTOCOL_REGION,
        SOURCE_S3_CLE: SUPA.S3_PROTOCOL_ACCESS_KEY_ID,
        SOURCE_S3_SECRET: SUPA.S3_PROTOCOL_ACCESS_KEY_SECRET,
        SOURCE_S3_BUCKET_FACTURES: seaux.sf,
        SOURCE_S3_BUCKET_FICHIERS: seaux.sp,
        S3_ENDPOINT: PILE.s3,
        S3_REGION: configDeTest.s3Region,
        S3_CLE: configDeTest.s3Cle,
        S3_SECRET: configDeTest.s3Secret,
        S3_BUCKET_FACTURES: seaux.cf,
        S3_BUCKET_FICHIERS: seaux.cp,
      } as Record<string, string>;
      const cli = (commande: string, autre: Record<string, string> = {}) => {
        const r = spawnSync(
          process.execPath,
          ['--experimental-strip-types', '--no-warnings', 'src/migration/cli.ts', commande],
          {
            cwd: fileURLToPath(new URL('../', import.meta.url)),
            env: { ...env, ...autre },
            encoding: 'utf8',
          },
        );
        const lignes = r.stdout.trim().split('\n');
        expect(lignes).toHaveLength(1);
        // Ni URL, ni clé, ni adresse dans la sortie.
        for (const secret of [
          env.MIGRATION_SOURCE_URL,
          env.MIGRATION_CIBLE_URL,
          env.SOURCE_S3_SECRET,
        ]) {
          expect(r.stdout + r.stderr).not.toContain(secret as string);
        }
        expect(r.stdout).not.toContain('@');
        return { code: r.status, sortie: JSON.parse(lignes[0] as string) };
      };

      const t = cli('transferer');
      expect(t.code).toBe(0);
      expect(t.sortie).toMatchObject({
        transfert: 'fait',
        utilisateurs: 1,
        sansMotDePasse: [x.id],
        languesIgnorees: [],
        nombreLanguesIgnorees: 0,
      });
      const c = cli('controler');
      expect(c).toMatchObject({ code: 0, sortie: { controle: 'aucun écart', nombreEcarts: 0 } });

      await cibleS3.supprimer('factures', [`${x.entreprise}/a.pdf`]);
      const c2 = cli('controler');
      expect(c2.code).toBe(1);
      expect(c2.sortie).toMatchObject({ controle: 'ÉCARTS', nombreEcarts: 1 });
      expect(cli('transferer')).toMatchObject({
        code: 1,
        sortie: { erreur: { nom: 'MigrationRefusee' } },
      });
      // Une erreur de la base : son nom et son code, un message fixe ; ni hôte ni rôle.
      const refus = cli('controler', {
        MIGRATION_CIBLE_URL: urlProprietaire(vide).replace(':facturx@', ':mauvais@'),
      });
      expect(refus.code).toBe(1);
      expect(refus.sortie.erreur).toMatchObject({
        code: '28P01',
        message: 'Erreur inattendue (base ou stockage) : voir son nom et son code.',
      });
      expect(JSON.stringify(refus.sortie)).not.toMatch(
        /facturx_proprietaire|localhost|127\.0\.0\.1/,
      );
    } finally {
      await autre.end({ timeout: 5 });
      for (const [client, b, s] of [
        [supabaseS3, seaux.sf, sourceS3],
        [supabaseS3, seaux.sp, sourceS3],
        [minio, seaux.cf, cibleS3],
        [minio, seaux.cp, cibleS3],
      ] as const) {
        const bucket: Bucket = b === seaux.sf || b === seaux.cf ? 'factures' : 'fichiers';
        const tous: string[] = [];
        for await (const o of s.lister(bucket, '')) tous.push(o.chemin);
        if (tous.length > 0) await s.supprimer(bucket, tous);
        await client.send(new DeleteBucketCommand({ Bucket: b }));
      }
    }
  });
});
