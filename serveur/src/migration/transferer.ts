/**
 * Le transfert des données de Supabase vers la nouvelle base et Cloudflare R2 (spec § 13, tâche 16),
 * joué une fois, à la bascule, Supabase fermé aux écritures.
 *
 * Dans cet ordre :
 *   1. Les préalables, sans rien écrire : la cible est vide, la source a exactement les tables et
 *     les
 *      colonnes attendues, et aucun compte de `auth.users` n'est intransférable (voir `anomalies`).
 *      Un seul défaut arrête tout, en citant des identifiants, jamais une adresse.
 *   2. Les fichiers des buckets `factures` et `fichiers`, avec leur type de contenu. Copie
 *      idempotente : un objet déjà présent dans la cible (`EXISTE`) est relu et comparé par SHA-256
 *      ; identique, il est compté `deja` ; différent, le transfert s'arrête (rien n'est remplacé).
 *      Les fichiers passent avant la base : un transfert interrompu se relance tel quel, la base
 *      étant restée vide.
 *   3. La base, en UNE transaction sur la cible : un échec n'y laisse rien. La source est lue dans
 *     une
 *      transaction `repeatable read` en lecture seule : un seul instantané pour toutes les tables.
 *      Chaque table passe par lots, colonnes nommées, identifiants conservés (voir `copier`). Le
 *      nombre de lignes écrites est comparé à celui de la source avant la validation.
 *
 * Les comptes : `auth.users` donne `utilisateurs` (adresse en minuscules, confirmation, version des
 * CGU, langue des e-mails de D76 — `raw_user_meta_data ->> 'langue'`, `fr` ou `en`, sinon aucune —,
 * date de création) et une ligne `comptes_auth` `credential` par utilisateur, dont l'empreinte
 * est celle de Supabase (bcrypt, vérifiée puis convertie en scrypt à la première connexion,
 * `auth/index.ts`). Un compte sans empreinte est repris quand même, sans mot de passe : il passe
 * par « mot de passe oublié » (`Rapport.sansMotDePasse`).
 *
 * La cible est ouverte avec le rôle propriétaire (`facturx_proprietaire`) : il contourne la RLS
 * (non forcée) et lui seul peut suspendre un déclencheur.
 */
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { type Bucket, type Stockage, StockageExiste } from '../stockage.ts';

export interface Deps {
  /** La base Supabase, lue avec le rôle `postgres` (qui lit `auth.users`). */
  source: Sql;
  /** La nouvelle base, migrée, en `facturx_proprietaire`. */
  cible: Sql;
  /** Les buckets `factures` et `fichiers` de Supabase (point S3 de Supabase Storage). */
  s3Source: Stockage;
  /** `facturx-factures` et `facturx-fichiers` chez Cloudflare R2. */
  s3Cible: Stockage;
}

export interface Rapport {
  utilisateurs: number;
  nonConfirmes: number;
  /** Les comptes repris sans empreinte : « mot de passe oublié » leur en donnera une. */
  sansMotDePasse: string[];
  /**
   * Les comptes dont la langue de Supabase (`raw_user_meta_data ->> 'langue'`) n'était ni `fr` ni
   * `en` (`de`, un nombre, un objet, `null`) : repris sans langue, leurs e-mails en français comme
   * sous Supabase. Des identifiants seulement ; ne bloque pas le transfert.
   */
  languesIgnorees: string[];
  /** Les comptes sans aucune ligne `membres` (repris, mais sans entreprise). */
  sansEntreprise: number;
  /** Les lignes écrites, par table de la cible. */
  lignes: Record<string, number>;
  /** `null` pour un transfert de la base seule (`--base-seulement`) : aucun fichier lu. */
  fichiers: Record<Bucket, { copies: number; deja: number }> | null;
  declencheursSuspendus: { table: string; nom: string }[];
  /** Les séquences recalées (aucune aujourd'hui : les identifiants sont des uuid ou des textes). */
  sequences: number;
  /**
   * Ce que Supabase tenait et qui n'a pas de place dans la cible : un nombre par sorte. Les objets
   * des buckets de Supabase autres que `factures` et `fichiers` (`polices` : servies avec le site)
   * sont comptés sous `bucket_<nom>`, lus dans `storage.objects`.
   */
  sansCible: Record<string, number>;
}

/**
 * Un transfert refusé avant toute écriture, ou arrêté : `details` cite des identifiants seulement.
 */
export class MigrationRefusee extends Error {
  readonly details: Record<string, string[]>;
  constructor(message: string, details: Record<string, string[]> = {}) {
    super(message);
    this.name = 'MigrationRefusee';
    this.details = details;
  }
}

export const BUCKETS: Bucket[] = ['factures', 'fichiers'];

/**
 * Les tables métier, dans l'ordre des clés étrangères ; leurs colonnes sont les mêmes des deux
 * côtés (supabase/migrations/20261104000100_schema.sql et serveur/migrations/0001_socle.sql).
 * `ordre` range les lignes copiées : une facture d'origine passe avant l'avoir qui la cite.
 */
export interface TableMetier {
  nom: string;
  cle: string[];
  colonnes: string[];
  /** Les colonnes `jsonb` : le contrôle en compare l'empreinte. */
  jsonb: string[];
  ordre: string;
}

export const TABLES_METIER: TableMetier[] = [
  {
    nom: 'entreprises',
    cle: ['id'],
    colonnes: ['id', 'profil', 'apparence_defaut', 'cree_le', 'suppression_demandee_le'],
    jsonb: ['profil', 'apparence_defaut'],
    ordre: 'cree_le, id',
  },
  {
    nom: 'membres',
    cle: ['entreprise_id', 'user_id'],
    colonnes: ['entreprise_id', 'user_id', 'role', 'cgu_version', 'cgu_acceptees_le'],
    jsonb: [],
    ordre: 'entreprise_id, user_id',
  },
  {
    nom: 'numerotation',
    cle: ['entreprise_id'],
    colonnes: ['entreprise_id', 'gabarit', 'prochain', 'annuelle', 'annee'],
    jsonb: [],
    ordre: 'entreprise_id',
  },
  {
    nom: 'clients',
    cle: ['entreprise_id', 'id'],
    colonnes: ['id', 'entreprise_id', 'party', 'nom', 'email', 'modifie_le'],
    jsonb: ['party'],
    ordre: 'entreprise_id, id',
  },
  {
    nom: 'produits',
    cle: ['entreprise_id', 'id'],
    colonnes: ['id', 'entreprise_id', 'fiche', 'nom', 'modifie_le'],
    jsonb: ['fiche'],
    ordre: 'entreprise_id, id',
  },
  {
    nom: 'brouillons',
    cle: ['id'],
    colonnes: ['id', 'entreprise_id', 'form', 'appearance', 'version', 'modifie_le'],
    jsonb: ['form', 'appearance'],
    ordre: 'id',
  },
  {
    nom: 'factures',
    cle: ['id'],
    colonnes: [
      'id',
      'entreprise_id',
      'numero',
      'type_code',
      'date_emission',
      'date_echeance',
      'client_id',
      'client_nom',
      'client_email',
      'devise',
      'ht',
      'ttc',
      'net_a_payer',
      'invoice',
      'form',
      'appearance',
      'pdf_chemin',
      'sdk_version',
      'facture_origine_id',
      'brouillon_id',
      'origine',
      'emise_le',
      'emise_par',
    ],
    jsonb: ['invoice', 'form', 'appearance'],
    ordre: 'emise_le, id',
  },
  {
    nom: 'paiements',
    cle: ['id'],
    colonnes: [
      'id',
      'entreprise_id',
      'facture_id',
      'date',
      'montant',
      'moyen',
      'note',
      'cree_le',
      'cree_par',
      'annule_le',
    ],
    jsonb: [],
    ordre: 'cree_le, id',
  },
  {
    nom: 'relances',
    cle: ['id'],
    colonnes: [
      'id',
      'entreprise_id',
      'facture_id',
      'niveau',
      'envoyee_le',
      'destinataire',
      'objet',
      'corps',
      'message_id',
      'etat',
    ],
    jsonb: [],
    ordre: 'envoyee_le, id',
  },
];

/**
 * Les déclencheurs suspendus pendant l'import, et pourquoi. Tous les autres restent actifs : ceux
 * qui figent les factures, relances et paiements et tiennent la numérotation ne réagissent qu'aux
 * `update`, `delete` et `truncate`, que l'import ne fait pas ; `factures_avoir_devise` (insertion)
 * reste actif, il ne refuserait que ce que Supabase refusait déjà. Chacun est suspendu dans la
 * transaction de l'import et réactivé avant la validation : un échec les laisse actifs.
 */
export const DECLENCHEURS_SUSPENDUS: { table: string; nom: string; raison: string }[] = [
  {
    table: 'utilisateurs',
    nom: 'creer_entreprise_a_l_inscription',
    raison:
      "il crée une entreprise, un membre et une numérotation neufs à chaque compte inséré : l'import " +
      'reprend les entreprises existantes, il n’en crée aucune.',
  },
  {
    table: 'paiements',
    nom: 'paiements_avant_insertion',
    raison:
      'il rejuge chaque paiement contre l’état final de la facture, pas contre celui du jour de la ' +
      'saisie : un avoir émis après un paiement, ou un paiement annulé copié après celui qui le ' +
      'remplace, le ferait refuser (PAIEMENT_EXCESSIF) alors que Supabase l’a accepté ; sans compte ' +
      'connecté, il garde de toute façon `cree_par` tel quel.',
  },
];

/**
 * Les comptes de `auth.users` tels que `utilisateurs` les attend (le contrôle relit la même chose).
 */
export const SOURCE_UTILISATEURS = `
  select u.id, ''::text as nom, lower(u.email) as email,
         u.email_confirmed_at is not null as email_verifie, null::text as image,
         coalesce(u.raw_user_meta_data ->> 'cgu', m.cgu_version) as cgu_version,
         -- La langue que le Studio a écrite (D76). Supabase gardait toute valeur et n'écrivait en
         -- anglais que pour « en » : une autre valeur (ou un autre type JSON) n'est pas une langue,
         -- le compte en est repris sans, et ses e-mails restent en français.
         case when u.raw_user_meta_data ->> 'langue' in ('fr', 'en')
              then u.raw_user_meta_data ->> 'langue' end as langue,
         coalesce(u.created_at, u.updated_at) as cree_le,
         coalesce(u.updated_at, u.created_at) as modifie_le
    from auth.users u
    left join lateral (
      select mb.cgu_version from public.membres mb
       where mb.user_id = u.id order by mb.cgu_acceptees_le limit 1
    ) m on true`;

const COLONNES_UTILISATEURS = [
  'id',
  'nom',
  'email',
  'email_verifie',
  'image',
  'cgu_version',
  'langue',
  'cree_le',
  'modifie_le',
];

/**
 * Une ligne `credential` par compte ; `compte_id` est l'identifiant du compte, comme chez Better
 * Auth.
 */
const SOURCE_COMPTES = `
  select gen_random_uuid() as id, u.id as utilisateur_id, u.id::text as compte_id,
         'credential'::text as fournisseur, nullif(u.encrypted_password, '') as mot_de_passe,
         coalesce(u.created_at, u.updated_at) as cree_le,
         coalesce(u.updated_at, u.created_at) as modifie_le
    from auth.users u`;

const COLONNES_COMPTES = [
  'id',
  'utilisateur_id',
  'compte_id',
  'fournisseur',
  'mot_de_passe',
  'cree_le',
  'modifie_le',
];

/** Les tables de la cible qui doivent être vides avant l'import. */
const TABLES_CIBLE = ['utilisateurs', 'comptes_auth', ...TABLES_METIER.map((t) => t.nom)];

/**
 * Ce qui reste dans Supabase, faute de place dans la cible : compté pour le rapport. Les sessions
 * et jetons de rafraîchissement meurent (chacun se reconnecte), les identités ne servent qu'à
 * GoTrue (une par compte, `email`), le journal d'audit reste dans Supabase, les liens en cours
 * (confirmation, réinitialisation, changement d'adresse) sont morts.
 */
const SANS_CIBLE: Record<string, string> = {
  identites: 'select count(*) from auth.identities',
  sessions: 'select count(*) from auth.sessions',
  jetons_rafraichissement: 'select count(*) from auth.refresh_tokens',
  journal_audit: 'select count(*) from auth.audit_log_entries',
  facteurs_mfa: 'select count(*) from auth.mfa_factors',
  jetons_a_usage_unique: 'select count(*) from auth.one_time_tokens',
  liens_confirmation_en_cours:
    "select count(*) from auth.users where coalesce(confirmation_token, '') <> ''",
  reinitialisations_en_cours:
    "select count(*) from auth.users where coalesce(recovery_token, '') <> ''",
  changements_adresse_en_cours:
    "select count(*) from auth.users where coalesce(email_change, '') <> ''",
  comptes_bannis: 'select count(*) from auth.users where banned_until > now()',
  telephones: "select count(*) from auth.users where coalesce(phone, '') <> ''",
};

/** Les réglages de session des deux côtés : un format de date et un fuseau fixes. */
async function regler(q: Sql): Promise<void> {
  await q`set local timezone = 'UTC'`;
  await q`set local datestyle = 'ISO, YMD'`;
  await q`set local statement_timeout = 0`;
}

/** Une transaction de lecture sur la source : un seul instantané pour tout ce qui est lu. */
export function lireSource<T>(source: Sql, fn: (s: Sql) => Promise<T>): Promise<T> {
  return source.begin('isolation level repeatable read read only', async (s) => {
    await regler(s as unknown as Sql);
    return fn(s as unknown as Sql);
  }) as Promise<T>;
}

async function compter(q: Sql, requete: string): Promise<number> {
  const [l] = await q.unsafe<{ n: string }[]>(`select count(*)::text as n from (${requete}) x`);
  return Number(l?.n ?? 0);
}

/** Les tables que l'import remplit et qui ont déjà une ligne dans la cible. */
async function ciblePleine(cible: Sql): Promise<string[]> {
  const pleines: string[] = [];
  for (const t of TABLES_CIBLE) {
    const [l] = await cible.unsafe(`select exists (select 1 from public.${t}) as plein`);
    if (l?.plein) pleines.push(t);
  }
  return pleines;
}

/**
 * Les comptes que l'import ne saurait pas reprendre sans perdre ou confondre quelque chose, par
 * sorte, avec leurs identifiants. Deux adresses identiques à la casse près donneraient la même
 * adresse en minuscules : on ne fusionne ni n'écarte, on s'arrête et l'exploitant tranche dans
 * Supabase.
 */
async function anomalies(s: Sql): Promise<Record<string, string[]>> {
  const sortes: Record<string, string> = {
    adresses_en_double_a_la_casse_pres: `
      select string_agg(id::text, ' = ' order by id) as id from auth.users
       where email is not null group by lower(email) having count(*) > 1`,
    sans_adresse: "select id::text as id from auth.users where email is null or email = ''",
    supprimes: 'select id::text as id from auth.users where deleted_at is not null',
    anonymes: 'select id::text as id from auth.users where is_anonymous',
    sans_date_de_creation:
      'select id::text as id from auth.users where created_at is null and updated_at is null',
    sans_cgu: `select x.id::text as id from (${SOURCE_UTILISATEURS}) x
                where x.cgu_version is null or x.cgu_version !~ '^[0-9]{4}-[0-9]{2}$'`,
  };
  const trouvees: Record<string, string[]> = {};
  for (const [sorte, requete] of Object.entries(sortes)) {
    const ids = (await s.unsafe<{ id: string }[]>(requete)).map((l) => l.id);
    if (ids.length > 0) trouvees[sorte] = ids;
  }
  return trouvees;
}

/**
 * Les tables et colonnes de la source sont celles que le transfert connaît : rien n'est laissé de
 * côté.
 */
async function verifierSchemaSource(s: Sql): Promise<void> {
  const tables = (
    await s<{ nom: string }[]>`
      select table_name as nom from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`
  ).map((l) => l.nom);
  const connues = new Set(TABLES_METIER.map((t) => t.nom));
  const inconnues = tables.filter((t) => !connues.has(t));
  const absentes = [...connues].filter((t) => !tables.includes(t));
  const colonnes: string[] = [];
  for (const t of TABLES_METIER) {
    const lues = (
      await s<{ nom: string }[]>`
        select column_name as nom from information_schema.columns
         where table_schema = 'public' and table_name = ${t.nom}`
    ).map((l) => l.nom);
    const attendues = new Set(t.colonnes);
    for (const c of lues) if (!attendues.has(c)) colonnes.push(`${t.nom}.${c} (inconnue)`);
    for (const c of t.colonnes)
      if (lues.length > 0 && !lues.includes(c)) colonnes.push(`${t.nom}.${c} (absente)`);
  }
  if (inconnues.length + absentes.length + colonnes.length > 0) {
    throw new MigrationRefusee('Le schéma de la source n’est pas celui que le transfert connaît.', {
      tables_inconnues: inconnues,
      tables_absentes: absentes,
      colonnes,
    });
  }
}

/**
 * La cible attend, dans `utilisateurs`, exactement les colonnes que le transfert écrit : une colonne
 * de plus (une migration plus récente que cet outil) prendrait sa valeur par défaut sans qu'on
 * l'ait décidé, une colonne de moins (une migration pas encore jouée, `0003_langue` par exemple)
 * perdrait ce que la source en sait.
 */
async function verifierSchemaCible(c: Sql): Promise<void> {
  const lues = (
    await c<{ nom: string }[]>`
      select column_name as nom from information_schema.columns
       where table_schema = 'public' and table_name = 'utilisateurs'`
  ).map((l) => l.nom);
  const colonnes = [
    ...lues
      .filter((n) => !COLONNES_UTILISATEURS.includes(n))
      .map((n) => `utilisateurs.${n} (inconnue)`),
    ...COLONNES_UTILISATEURS.filter((n) => !lues.includes(n)).map(
      (n) => `utilisateurs.${n} (absente)`,
    ),
  ];
  if (colonnes.length > 0) {
    throw new MigrationRefusee('Le schéma de la cible n’est pas celui que le transfert connaît.', {
      colonnes,
    });
  }
}

/** Les préalables de la source : schéma connu, aucun compte intransférable. */
async function verifierSource(s: Sql): Promise<void> {
  await verifierSchemaSource(s);
  const trouvees = await anomalies(s);
  if (Object.keys(trouvees).length > 0) {
    throw new MigrationRefusee(
      'Des comptes de auth.users ne peuvent pas être repris tels quels : à régler dans Supabase.',
      trouvees,
    );
  }
}

/** Les lignes passent de la source à la cible par lots de cette taille. */
const LOT = 500;

/**
 * Copie les lignes de `requete` (source), rangées par `ordre`, dans `table` (cible), colonnes
 * nommées ; rend le nombre écrit.
 *
 * Pas de `copy … from stdin` côté cible : avec postgres.js (3.4.9), un `copy` que la base refuse en
 * cours de route (contrainte, déclencheur) ne rend jamais la main, et le transfert resterait pendu
 * au lieu d'annuler sa transaction. Chaque ligne est lue en texte JSON (`to_jsonb(…)::text`, jamais
 * décodée par JavaScript : ni montant ni `jsonb` ne passe par un nombre flottant) et le lot est
 * inséré par `jsonb_populate_recordset`, qui convertit chaque valeur au type de la colonne de la
 * cible. Les déclencheurs d'insertion jouent ligne à ligne, comme sous `copy`.
 */
async function copier(
  s: Sql,
  c: Sql,
  requete: string,
  ordre: string,
  table: string,
  colonnes: string[],
  jsonb: string[] = [],
): Promise<number> {
  const attendu = await compter(s, requete);
  const liste = colonnes.join(', ');
  // Une colonne `jsonb` voyage en texte, puis est relue : sans cela, un `jsonb` qui vaut `null` (le
  // littéral JSON) arriverait en `NULL` SQL.
  const lus = colonnes.map((x) => (jsonb.includes(x) ? `x.${x}::text as ${x}` : `x.${x}`));
  const ecrits = colonnes.map((x) => (jsonb.includes(x) ? `(${x} #>> '{}')::jsonb` : x));
  const inserer = `insert into public.${table} (${liste})
                   select ${ecrits.join(', ')}
                     from jsonb_populate_recordset(null::public.${table}, $1::text::jsonb)`;
  let ecrit = 0;
  const lecture = s.unsafe<{ l: string }[]>(
    `select to_jsonb(y)::text as l
       from (select ${lus.join(', ')} from (${requete}) x) y order by ${ordre}`,
  );
  for await (const lot of lecture.cursor(LOT)) {
    const r = await c.unsafe(inserer, [`[${lot.map((x) => x.l).join(',')}]`]);
    ecrit += r.count;
  }
  if (ecrit !== attendu) {
    throw new MigrationRefusee(`Copie incomplète de ${table} : ${ecrit} lignes sur ${attendu}.`);
  }
  return ecrit;
}

export const sha256 = (octets: Uint8Array): string =>
  createHash('sha256').update(octets).digest('hex');

/** Le type d'un objet sans type déclaré, tel que S3 le rendrait. */
export const TYPE_PAR_DEFAUT = 'application/octet-stream';

/** Applique `fn` à chaque élément, `n` à la fois. */
export async function enParallele<T>(
  elements: T[],
  n: number,
  fn: (e: T) => Promise<void>,
): Promise<void> {
  let suivant = 0;
  const ouvrier = async () => {
    while (suivant < elements.length) {
      const e = elements[suivant++] as T;
      await fn(e);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, elements.length) }, ouvrier));
}

/** Tous les chemins d'un bucket. */
export async function chemins(stockage: Stockage, bucket: Bucket): Promise<string[]> {
  const tous: string[] = [];
  for await (const o of stockage.lister(bucket, '')) tous.push(o.chemin);
  return tous;
}

/**
 * Copie un objet ; un objet déjà là et identique (octets et type) compte `deja`, différent arrête.
 */
async function copierObjet(deps: Deps, bucket: Bucket, chemin: string): Promise<'copie' | 'deja'> {
  const objet = await deps.s3Source.lireAvecType(bucket, chemin);
  if (!objet)
    throw new MigrationRefusee(`Objet disparu de la source pendant la copie : ${bucket}/${chemin}`);
  const type = objet.type ?? TYPE_PAR_DEFAUT;
  try {
    await deps.s3Cible.deposer(bucket, chemin, objet.octets, type, { remplacer: false });
    return 'copie';
  } catch (e) {
    if (!(e instanceof StockageExiste)) throw e;
    const present = await deps.s3Cible.lireAvecType(bucket, chemin);
    if (present && sha256(present.octets) === sha256(objet.octets) && present.type === type) {
      return 'deja';
    }
    throw new MigrationRefusee(
      `Un objet différent occupe déjà ce chemin dans la cible : ${bucket}/${chemin}`,
    );
  }
}

async function copierFichiers(deps: Deps): Promise<NonNullable<Rapport['fichiers']>> {
  const bilan = {} as NonNullable<Rapport['fichiers']>;
  for (const bucket of BUCKETS) {
    const b = { copies: 0, deja: 0 };
    await enParallele(await chemins(deps.s3Source, bucket), 8, async (chemin) => {
      if ((await copierObjet(deps, bucket, chemin)) === 'copie') b.copies++;
      else b.deja++;
    });
    bilan[bucket] = b;
  }
  return bilan;
}

/** Recale chaque séquence de `public` sur le maximum de la colonne qui la possède. */
async function recalerSequences(c: Sql): Promise<number> {
  const sequences = await c<{ sequence: string; table: string; colonne: string }[]>`
    select s.oid::regclass::text as sequence, t.oid::regclass::text as table, a.attname as colonne
      from pg_class s
      join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      join pg_class t on t.oid = d.refobjid
      join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
     where s.relkind = 'S' and s.relnamespace = 'public'::regnamespace`;
  for (const { sequence, table, colonne } of sequences) {
    await c.unsafe(
      `select setval('${sequence}', coalesce((select max(${colonne}) from ${table}), 0) + 1, false)`,
    );
  }
  return sequences.length;
}

/**
 * Les préalables et les fichiers seulement (`transferer --fichiers-seulement`) : la cible doit être
 * vide et la source lisible, puis les objets des deux buckets sont copiés, comme le fait d'abord
 * `transferer`, et rien n'est écrit dans la base cible. C'est l'ordre de repli de la bascule
 * (docs/compte.md, 12.4) : si Supabase Storage ne sert plus de lecture une fois la base en lecture
 * seule, les fichiers se copient (et se contrôlent, `controler --fichiers-seulement`) avant le gel, et
 * la base après (`transferer --base-seulement`, `controler --base-seulement`). Un `transferer` complet
 * qui suivrait reconnaîtrait les objets déjà là (`deja`), copierait ceux arrivés entre-temps et
 * s'arrêterait sur un objet qui a changé.
 */
export async function transfererFichiers(
  deps: Deps,
): Promise<{ fichiers: NonNullable<Rapport['fichiers']> }> {
  await prealables(deps);
  return { fichiers: await copierFichiers(deps) };
}

/** La cible a le schéma attendu et est vide ; la source est celle que l'outil connaît. */
async function prealables(deps: Deps): Promise<void> {
  const { source, cible } = deps;
  await verifierSchemaCible(cible);
  const pleines = await ciblePleine(cible);
  if (pleines.length > 0) {
    throw new MigrationRefusee('La cible n’est pas vide : le transfert ne remplace rien.', {
      tables: pleines,
    });
  }
  await lireSource(source, verifierSource);
}

/**
 * Le transfert. `{ baseSeulement: true }` (`transferer --base-seulement`, l'ordre de repli) saute les
 * fichiers, copiés avant par `transfererFichiers` : aucune lecture de Supabase Storage.
 */
export async function transferer(
  deps: Deps,
  options: { baseSeulement?: boolean } = {},
): Promise<Rapport> {
  const { source, cible } = deps;

  // 1. Préalables.
  await prealables(deps);

  // 2. Les fichiers.
  const fichiers = options.baseSeulement ? null : await copierFichiers(deps);

  // 3. La base, une transaction.
  return lireSource(source, async (s) => {
    // De nouveau, dans l'instantané de la copie : rien de ce qui est copié n'a échappé aux
    // préalables.
    await verifierSource(s);
    const [stats] = await s<{ utilisateurs: string; non_confirmes: string }[]>`
      select count(*)::text as utilisateurs,
             (count(*) filter (where email_confirmed_at is null))::text as non_confirmes
        from auth.users`;
    const sansMotDePasse = (
      await s<{ id: string }[]>`
        select id::text as id from auth.users
         where coalesce(encrypted_password, '') = '' order by id`
    ).map((l) => l.id);
    const languesIgnorees = (
      await s<{ id: string }[]>`
        select id::text as id from auth.users
         where raw_user_meta_data ? 'langue'
           and coalesce(raw_user_meta_data ->> 'langue', '') not in ('fr', 'en')
         order by id`
    ).map((l) => l.id);
    const sansEntreprise = await compter(
      s,
      'select 1 from auth.users u where not exists (select 1 from public.membres m where m.user_id = u.id)',
    );
    const sansCible: Record<string, number> = {};
    for (const [sorte, requete] of Object.entries(SANS_CIBLE)) {
      sansCible[sorte] = await compter(s, requete);
    }
    const [stockage] = await s<{ present: boolean }[]>`
      select to_regclass('storage.objects') is not null as present`;
    if (stockage?.present) {
      const autres = await s<{ bucket: string; n: string }[]>`
        select bucket_id as bucket, count(*)::text as n from storage.objects
         where bucket_id not in ('factures', 'fichiers') group by bucket_id order by 1`;
      for (const { bucket, n } of autres) sansCible[`bucket_${bucket}`] = Number(n);
    }

    const { lignes, sequences } = await cible.begin(async (c0) => {
      const c = c0 as unknown as Sql;
      await regler(c);
      // Un serveur démarré trop tôt ne doit rien écrire pendant l'import ; et la cible est revue
      // vide sous verrou.
      await c.unsafe(
        `lock table ${TABLES_CIBLE.map((t) => `public.${t}`).join(', ')} in exclusive mode`,
      );
      const encore = await ciblePleine(c);
      if (encore.length > 0) {
        throw new MigrationRefusee('La cible n’est pas vide : le transfert ne remplace rien.', {
          tables: encore,
        });
      }
      for (const d of DECLENCHEURS_SUSPENDUS) {
        await c.unsafe(`alter table public.${d.table} disable trigger ${d.nom}`);
      }

      const lignes: Record<string, number> = {};
      lignes.utilisateurs = await copier(
        s,
        c,
        SOURCE_UTILISATEURS,
        'cree_le, id',
        'utilisateurs',
        COLONNES_UTILISATEURS,
      );
      lignes.comptes_auth = await copier(
        s,
        c,
        SOURCE_COMPTES,
        'utilisateur_id',
        'comptes_auth',
        COLONNES_COMPTES,
      );
      for (const t of TABLES_METIER) {
        lignes[t.nom] = await copier(
          s,
          c,
          `select ${t.colonnes.join(', ')} from public.${t.nom}`,
          t.ordre,
          t.nom,
          t.colonnes,
          t.jsonb,
        );
      }

      for (const d of DECLENCHEURS_SUSPENDUS) {
        await c.unsafe(`alter table public.${d.table} enable trigger ${d.nom}`);
      }
      // Avant de valider : plus aucun déclencheur suspendu dans le schéma.
      const inactifs = await c<{ nom: string }[]>`
        select t.tgname as nom from pg_trigger t join pg_class r on r.oid = t.tgrelid
         where r.relnamespace = 'public'::regnamespace and not t.tgisinternal
           and t.tgenabled <> 'O'`;
      if (inactifs.length > 0) {
        throw new MigrationRefusee('Des déclencheurs sont restés suspendus.', {
          declencheurs: inactifs.map((l) => l.nom),
        });
      }
      const sequences = await recalerSequences(c);
      return { lignes, sequences };
    });

    return {
      utilisateurs: Number(stats?.utilisateurs ?? 0),
      nonConfirmes: Number(stats?.non_confirmes ?? 0),
      sansMotDePasse,
      languesIgnorees,
      sansEntreprise,
      lignes,
      fichiers,
      declencheursSuspendus: DECLENCHEURS_SUSPENDUS.map(({ table, nom }) => ({ table, nom })),
      sequences,
      sansCible,
    };
  });
}
