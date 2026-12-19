/**
 * Les aides des tests du serveur, contre la pile locale (`docker compose up -d`) : une base neuve
 * par appel, jouée comme en production (rôles, migrations en propriétaire, connexion en
 * `facturx_serveur`), et un stockage MinIO confiné à un préfixe unique.
 *
 * Les adresses de la pile sont celles de docker-compose.yml ; `FACTURX_TEST_PG` (`hôte:port`),
 * `FACTURX_TEST_S3` et `FACTURX_TEST_MAILPIT` (des URL) en désignent d'autres, sans `docker`.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  assertValidInvoice,
  cents,
  computeTotals,
  type Invoice,
  type InvoiceDraft,
  percent,
  quantity,
  unitPrice,
} from 'facturx-sdk';
import type { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import type { EnvServeur } from '../src/app.ts';
import { aujourdhuiParis } from '../src/commun/dates.ts';
import { lireConfig } from '../src/config.ts';
import { connecter, systeme } from '../src/db.ts';
import { migrer } from '../src/migrer.ts';
import { type Bucket, type Stockage, s3Stockage } from '../src/stockage.ts';
import { creerValidateurIsole } from '../src/validateur-isole.ts';
import { TRAVAILLEUR_DE_TEST } from './travailleur.ts';

/** Postgres de la pile (`hôte:port`), MinIO et Mailpit. */
export const PILE = {
  postgres: process.env.FACTURX_TEST_PG || 'localhost:54329',
  s3: process.env.FACTURX_TEST_S3 || 'http://localhost:9000',
  mailpit: process.env.FACTURX_TEST_MAILPIT || 'http://localhost:8025',
};

// Superutilisateur de la pile locale : il ne crée et ne détruit que des bases jetables.
export const ADMIN = `postgres://postgres:postgres@${PILE.postgres}`;
// Mot de passe de développement local seulement, comme ceux de docker-compose.yml.
const MOT_DE_PASSE_LOCAL = 'facturx';

const racine = new URL('../', import.meta.url);
const rolesSql = readFileSync(fileURLToPath(new URL('sql/roles.sql', racine)), 'utf8');

const urls = new WeakMap<Sql, string>();

const bases: { nom: string; sql: Sql }[] = [];

/**
 * `roles.sql` sans ses blocs `\if … \endif`, les seules méta-commandes psql du fichier : ils posent
 * les mots de passe, que `installerRoles` pose lui-même. Toute autre méta-commande lève, plutôt que
 * d'être envoyée au serveur.
 */
export function rolesSansPsql(texte: string): string {
  const sql = texte.replace(/^\\if [^\n]*\n[\s\S]*?^\\endif[^\n]*\n?/gm, '');
  const reste = /^\\\S+/m.exec(sql);
  if (reste) throw new Error(`roles.sql : méta-commande psql inattendue ${reste[0]}`);
  return sql;
}

/**
 * Joue `roles.sql` en superutilisateur, par postgres.js (ni `psql` ni `docker exec` : les
 * conteneurs de service de la CI suffisent), puis pose le mot de passe local des deux rôles qui se
 * connectent. Les rôles sont ceux de la grappe : un verrou consultatif sérialise les fichiers de
 * test qui le rejouent en parallèle.
 */
let rolesPrets: Promise<void> | undefined;
function installerRoles(): Promise<void> {
  rolesPrets ??= (async () => {
    const admin = postgres(`${ADMIN}/postgres`, { onnotice: () => {}, max: 1 });
    try {
      await admin.begin(async (q) => {
        await q`select pg_advisory_xact_lock(7461002)`;
        await q.unsafe(rolesSansPsql(rolesSql));
        for (const role of ['facturx_proprietaire', 'facturx_serveur']) {
          await q.unsafe(`alter role ${role} password '${MOT_DE_PASSE_LOCAL}'`);
        }
      });
    } finally {
      await admin.end({ timeout: 5 });
    }
  })();
  rolesPrets.catch(() => {
    rolesPrets = undefined;
  });
  return rolesPrets;
}

/** Une base neuve et migrée, connectée en `facturx_serveur` (qui ne lit rien sans `set local role`). */
export async function baseDeTest(): Promise<Sql> {
  await installerRoles();
  const nom = `test_serveur_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(`${ADMIN}/postgres`, { onnotice: () => {}, max: 1 });
  try {
    await admin.unsafe(`create database ${nom}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  // `roles.sql` a été joué sur `postgres` : le schéma `public` de cette base est à reprendre.
  const superu = postgres(`${ADMIN}/${nom}`, { onnotice: () => {}, max: 1 });
  try {
    await superu.unsafe('alter schema public owner to facturx_proprietaire');
    await superu.unsafe('revoke create on schema public from public');
  } finally {
    await superu.end({ timeout: 5 });
  }
  const proprietaire = postgres(
    `postgres://facturx_proprietaire:${MOT_DE_PASSE_LOCAL}@${PILE.postgres}/${nom}`,
    { onnotice: () => {}, max: 2 },
  );
  try {
    await migrer(proprietaire, fileURLToPath(new URL('migrations/', racine)));
  } finally {
    await proprietaire.end({ timeout: 5 });
  }
  const url = `postgres://facturx_serveur:${MOT_DE_PASSE_LOCAL}@${PILE.postgres}/${nom}`;
  const sql = connecter(url);
  urls.set(sql, url);
  bases.push({ nom, sql });
  return sql;
}

/** L'URL de connexion (en `facturx_serveur`) d'une base de `baseDeTest`. */
export function urlDe(sql: Sql): string {
  return urls.get(sql) as string;
}

/** Un pool d'une seule connexion sur la même base : deux requêtes de suite passent par la même. */
export function poolUnique(sql: Sql): Sql {
  return postgres(urls.get(sql) as string, { max: 1, onnotice: () => {} });
}

/** Ferme les connexions et détruit les bases créées par `baseDeTest` ; à appeler dans `afterAll`. */
export async function detruireBases(): Promise<void> {
  const admin = postgres(`${ADMIN}/postgres`, { onnotice: () => {}, max: 1 });
  try {
    for (const { nom, sql } of bases.splice(0)) {
      await sql.end({ timeout: 5 });
      await admin.unsafe(`drop database if exists ${nom} with (force)`);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** Crée un utilisateur (le déclencheur d'inscription lui donne entreprise, membre et numérotation). */
export async function creerUtilisateur(
  sql: Sql,
  email: string,
  { confirme = true }: { confirme?: boolean } = {},
): Promise<string> {
  const lignes = await systeme(
    sql,
    (q) => q`insert into public.utilisateurs (email, email_verifie, cgu_version)
             values (${email.toLowerCase()}, ${confirme}, '2026-11')
             returning id`,
  );
  return lignes[0]?.id as string;
}

/** La config de la pile locale (valeurs de serveur/.env.example). */
export const configDeTest = lireConfig({
  DATABASE_URL: `postgres://facturx_serveur:${MOT_DE_PASSE_LOCAL}@${PILE.postgres}/facturx`,
  FACTURX_ORIGINE: 'http://localhost:3000',
  FACTURX_SECRET_AUTH: '0123456789abcdef0123456789abcdef-local',
  S3_ENDPOINT: PILE.s3,
  S3_REGION: 'auto',
  S3_CLE: 'facturx',
  S3_SECRET: 'facturx-local-secret',
  S3_BUCKET_FACTURES: 'facturx-factures',
  S3_BUCKET_FICHIERS: 'facturx-fichiers',
  BREVO_API_KEY: 'local',
  COMPTE_EXPEDITEUR: 'compte@ibird.dev',
  RELANCES_EXPEDITEUR: 'relances@ibird.dev',
  FACTURX_TESTS: '1',
  FACTURX_INSCRIPTIONS: '1',
  GOOGLE_CLIENT_ID: 'test',
  GOOGLE_CLIENT_SECRET: 'test',
});

const prefixes: string[] = [];

/**
 * Un stockage sur MinIO dont tous les chemins sont confinés à un préfixe unique : deux tests ne se
 * croisent pas. `nettoyerStockages()` efface ce qu'ils ont laissé.
 */
/** Les jeux de règles du site (`pnpm validator:fetch`), ceux des validations des tests. */
export const REGLES_DE_TEST = fileURLToPath(
  new URL('../../site/validateur/schemas', import.meta.url),
);

export { TRAVAILLEUR_DE_TEST };

/**
 * Le validateur des tests, isolé dans un travailleur comme en production (échéance et file de la
 * production) : le travailleur ne démarre qu'à la première validation, les tests qui ne valident rien
 * ne paient rien.
 */
export const validateurDeTest = creerValidateurIsole(REGLES_DE_TEST, {
  script: TRAVAILLEUR_DE_TEST,
});

export function stockageDeTest(): Stockage {
  const reel = s3Stockage(configDeTest);
  const prefixe = `test-${randomUUID()}/`;
  prefixes.push(prefixe);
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

/** Efface, dans les deux buckets, tout ce que les `stockageDeTest` ont écrit ; pour `afterAll`. */
export async function nettoyerStockages(): Promise<void> {
  const reel = s3Stockage(configDeTest);
  for (const prefixe of prefixes.splice(0)) {
    for (const bucket of ['factures', 'fichiers'] satisfies Bucket[]) {
      const chemins: string[] = [];
      for await (const o of reel.lister(bucket, prefixe)) chemins.push(o.chemin);
      if (chemins.length > 0) await reel.supprimer(bucket, chemins);
    }
  }
}

// Mailpit, l'API HTTP de la pile locale : où les tests lisent les courriels que `mailpitEnvoyeur`
// y a déposés.
const MAILPIT = `${PILE.mailpit}/api/v1`;

export interface Courriel {
  objet: string;
  html: string;
  texte: string;
}

/**
 * Les courriels reçus par `adresse`, du plus ancien au plus récent, quand il y en a `nombre` au
 * moins ; attend jusqu'à 5 secondes, puis lève.
 */
export async function courriels(adresse: string, nombre = 1): Promise<Courriel[]> {
  const requete = encodeURIComponent(`to:"${adresse}"`);
  for (let essai = 0; essai < 50; essai++) {
    const liste = (await (await fetch(`${MAILPIT}/search?query=${requete}`)).json()) as {
      messages: { ID: string }[];
    };
    if (liste.messages.length >= nombre) {
      const lus: Courriel[] = [];
      for (const { ID } of liste.messages.reverse()) {
        const m = (await (await fetch(`${MAILPIT}/message/${ID}`)).json()) as {
          Subject: string;
          HTML: string;
          Text: string;
        };
        lus.push({ objet: m.Subject, html: m.HTML, texte: m.Text });
      }
      return lus;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Mailpit : moins de ${nombre} courriel(s) pour ${adresse}`);
}

/** Le nombre de courriels reçus par `adresse`, sans attendre. */
export async function nombreDeCourriels(adresse: string): Promise<number> {
  const requete = encodeURIComponent(`to:"${adresse}"`);
  const liste = (await (await fetch(`${MAILPIT}/search?query=${requete}`)).json()) as {
    messages: unknown[];
  };
  return liste.messages.length;
}

/** Une adresse IP par appel : les limites de débit (par adresse) ne se croisent pas d'un test à l'autre. */
let compteurIp = 0;
export function nouvelleIp(): string {
  compteurIp++;
  return `10.1.${Math.floor(compteurIp / 250) % 250}.${(compteurIp % 250) + 1}`;
}

/**
 * Ouvre une vraie session Better Auth, comme le Studio : inscription, lien de confirmation lu dans
 * Mailpit, confirmation, connexion. Rend l'adresse (neuve par défaut), l'identifiant du compte et
 * l'en-tête `Cookie` à joindre aux requêtes (`new Request(url, { headers: { cookie } })`). `app` est
 * l'application de `creerApp`, dont `auth` pointe sur la base du test (courriels par
 * `mailpitEnvoyeur`).
 */
export async function ouvrirSession(
  app: Hono<EnvServeur>,
  email = `session-${randomUUID().slice(0, 8)}@exemple.fr`,
  motDePasse = 'motdepasse-1',
): Promise<{ email: string; userId: string; cookie: string }> {
  const ip = nouvelleIp();
  const appeler = (chemin: string, methode: string, corps?: unknown) =>
    app.request(chemin, {
      method: methode,
      headers: {
        origin: configDeTest.facturxOrigine,
        'x-real-ip': ip,
        ...(corps === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
    });

  const inscription = await appeler('/serveur/auth/sign-up/email', 'POST', {
    email,
    password: motDePasse,
    name: '',
    cgu_version: '2026-11',
  });
  if (inscription.status !== 200) throw new Error(`inscription : ${inscription.status}`);
  const [courriel] = await courriels(email);
  const jeton = /[#&]jeton=([^&\s"<>]+)/.exec(courriel?.texte ?? '')?.[1];
  if (!jeton) throw new Error(`aucun lien de confirmation pour ${email}`);
  const confirmation = await appeler('/serveur/auth/verifier', 'POST', { jeton });
  if (confirmation.status !== 200) throw new Error(`confirmation : ${confirmation.status}`);
  const connexion = await appeler('/serveur/auth/sign-in/email', 'POST', {
    email,
    password: motDePasse,
  });
  if (connexion.status !== 200) throw new Error(`connexion : ${connexion.status}`);
  const cookie = connexion.headers
    .getSetCookie()
    .map((ligne) => ligne.split(';')[0] as string)
    .filter((paire) => !paire.endsWith('='))
    .join('; ');
  const { user } = (await connexion.json()) as { user: { id: string } };
  return { email, userId: user.id, cookie };
}

/** Le numéro que le Studio propose : le serveur le remplace par celui qu'il attribue. */
export const NUMERO_PROPOSE = 'F-0000-0000';

/** `iso` décalée de `jours` jours (dates d'affaires, sans heure). */
export function decaler(iso: string, jours: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + jours);
  return date.toISOString().slice(0, 10);
}

/**
 * La facture d'exemple du site (scripts/example-invoice.mjs), ses lignes répétées jusqu'à `lignes`,
 * totaux par `computeTotals`. Elle est datée de `issueDate` (aujourd'hui à Paris par défaut), livrée
 * le même jour et payable à 30 jours ; elle porte le numéro proposé `NUMERO_PROPOSE`, rappelé en
 * référence de paiement.
 */
export function factureDeTest(lignes = 1, issueDate = aujourdhuiParis(new Date())): Invoice {
  const modeles = [
    {
      name: "Conception d'identité visuelle",
      description: 'Logotype, palette, règles typographiques',
      quantity: quantity(40000),
      unitCode: 'DAY',
      unitPrice: unitPrice(7200000),
      netAmount: cents(288000),
      tax: { category: 'S' as const, rate: percent('20') },
    },
    {
      name: 'Déclinaison des supports imprimés',
      quantity: quantity(20000),
      unitCode: 'DAY',
      unitPrice: unitPrice(7200000),
      netAmount: cents(144000),
      tax: { category: 'S' as const, rate: percent('20') },
    },
  ];
  const brouillon = {
    id: NUMERO_PROPOSE,
    remittanceInformation: NUMERO_PROPOSE,
    issueDate,
    typeCode: '380',
    currency: 'EUR',
    operationCategory: 'services',
    buyerReference: 'BC-2026-118',
    seller: {
      name: 'Atelier Exemple SAS',
      siren: '443061841',
      siret: '44306184110004',
      vatId: 'FR64443061841',
      legalInfo: 'SAS au capital de 10 000 € — RCS Paris 443 061 841',
      address: {
        line1: '12 rue de la Facture',
        postCode: '75011',
        city: 'Paris',
        countryCode: 'FR',
      },
      contact: { email: 'facturation@exemple.fr' },
      electronicAddress: { value: '443061841', scheme: '0225' },
    },
    buyer: {
      name: 'Client Démo SARL',
      siren: '732829320',
      vatId: 'FR44732829320',
      address: { line1: '5 avenue du Client', postCode: '69002', city: 'Lyon', countryCode: 'FR' },
      electronicAddress: { value: '732829320', scheme: '0225' },
    },
    delivery: { date: issueDate },
    references: { purchaseOrder: 'BC-2026-118' },
    lines: Array.from({ length: lignes }, (_, i) => ({ ...modeles[i % 2], id: String(i + 1) })),
    paymentTerms: {
      dueDate: decaler(issueDate, 30),
      latePenaltyRate: percent('10'),
      recoveryIndemnity: cents(4000),
      earlyPaymentDiscount: 'none',
    },
    paymentMeans: [
      { typeCode: '58', creditTransfer: { iban: 'FR7630006000011234567890189', bic: 'BNPAFRPP' } },
    ],
  } as InvoiceDraft;
  return assertValidInvoice({ ...brouillon, ...computeTotals(brouillon) });
}

/** L'apparence par défaut du Studio (`defaultAppearance()`), Geist sans logo. */
export function apparenceDeTest(): Record<string, unknown> {
  return {
    template: 'classic',
    accent: '#111111',
    style: {},
    font: 'geist',
    language: 'fr',
    labels: {},
    footer: '',
    display: { facturxNotice: true },
    pageSize: 'A4',
  };
}
