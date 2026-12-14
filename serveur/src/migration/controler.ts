/**
 * Les contrôles de la migration (spec § 13) : Supabase et la nouvelle base, comparés avant de
 * rouvrir. Un seul écart arrête la bascule.
 *
 *   - chaque table : le nombre de lignes, une clé vue deux fois, et chaque ligne par sa clé, champ
 *     par champ (les colonnes `jsonb` par l'empreinte de leur texte, la forme canonique de `jsonb`)
 *     ;
 *   - `sessions`, `verifications`, `entreprises_purgees` : vides (le contrôle passe avant toute
 *     connexion au nouveau serveur) ;
 *   - les utilisateurs : chacun avec son adresse en minuscules, son empreinte de mot de passe, son
 *     état de confirmation et sa langue (D76) ;
 *   - par entreprise : le nombre de factures, la somme des TTC, le dernier numéro émis ; la
 *     numérotation (gabarit, prochain, annuelle, année) est comparée ligne à ligne avec sa table ;
 *   - chaque objet des buckets `factures` et `fichiers` : présent des deux côtés, même SHA-256,
 *     même type de contenu.
 * Le dernier contrôle du § 13 (un compte de test se connecte, lit, télécharge, émet) se fait à la
 * main sur le serveur, docs/compte.md.
 *
 * Un écart nomme la table, la clé (des identifiants), le champ, et les deux valeurs pour les champs
 * sans donnée personnelle, listés table par table (`AFFICHABLES`) ; les autres (adresses, noms,
 * textes libres, empreintes, contenus `jsonb`) sont masqués : le rapport peut se coller dans un
 * ticket. Les écarts des buckets portent des noms qui ne sont pas des colonnes (`présence`,
 * `empreinte sha256`,
 * `type de contenu`).
 *
 * Une empreinte bcrypt de Supabase devenue une empreinte scrypt de Better Auth (au format exact,
 * `SCRYPT`) n'est pas un écart : seule une connexion
 * réussie (le mot de passe vérifié contre l'empreinte reprise) ou une réinitialisation la
 * remplacent. Elle est comptée (`empreintesConverties`). Pour la même raison, `modifie_le` des
 * utilisateurs n'est pas comparé.
 */
import type { Sql } from 'postgres';
import { estBcrypt } from '../auth/mots-de-passe.ts';
import type { Bucket } from '../stockage.ts';
import {
  BUCKETS,
  chemins,
  type Deps,
  enParallele,
  lireSource,
  SOURCE_UTILISATEURS,
  sha256,
  TABLES_METIER,
  TYPE_PAR_DEFAUT,
} from './transferer.ts';

export interface Ecart {
  table: string;
  cle: string;
  champ: string;
  source: string | null;
  cible: string | null;
}

export interface Controle {
  ecarts: Ecart[];
  /** Le nombre de lignes de chaque table, des deux côtés. */
  lignes: Record<string, { source: number; cible: number }>;
  /** Le nombre d'objets comparés, par bucket. */
  fichiers: Record<Bucket, number>;
  empreintesConverties: number;
}

/**
 * Les champs dont la valeur peut figurer dans un écart, table par table : identifiants, montants,
 * dates, codes et numéros, aucun texte libre ni donnée personnelle. Tout autre champ est masqué.
 */
const AFFICHABLES: Record<string, string[]> = {
  utilisateurs: ['id', 'email_verifie', 'cgu_version', 'langue', 'cree_le'],
  comptes_auth: ['utilisateur_id', 'compte_id', 'fournisseur'],
  entreprises: ['id', 'cree_le', 'suppression_demandee_le'],
  membres: ['entreprise_id', 'user_id', 'role', 'cgu_version', 'cgu_acceptees_le'],
  numerotation: ['entreprise_id', 'gabarit', 'prochain', 'annuelle', 'annee'],
  clients: ['id', 'entreprise_id', 'modifie_le'],
  produits: ['id', 'entreprise_id', 'modifie_le'],
  brouillons: ['id', 'entreprise_id', 'version', 'modifie_le'],
  factures: [
    'id',
    'entreprise_id',
    'numero',
    'type_code',
    'date_emission',
    'date_echeance',
    'client_id',
    'devise',
    'ht',
    'ttc',
    'net_a_payer',
    'pdf_chemin',
    'sdk_version',
    'facture_origine_id',
    'brouillon_id',
    'origine',
    'emise_le',
    'emise_par',
  ],
  paiements: [
    'id',
    'entreprise_id',
    'facture_id',
    'date',
    'montant',
    'moyen',
    'cree_le',
    'cree_par',
    'annule_le',
  ],
  relances: ['id', 'entreprise_id', 'facture_id', 'niveau', 'envoyee_le', 'etat'],
  'factures (par entreprise)': ['nombre', 'somme_ttc', 'dernier_numero'],
};

const MASQUE = '(masqué)';

const afficher = (table: string, champ: string, valeur: string | null | undefined) =>
  valeur === null || valeur === undefined
    ? null
    : AFFICHABLES[table]?.includes(champ)
      ? valeur
      : MASQUE;

/** Une empreinte scrypt de Better Auth (1.7.30) : sel de 16 octets, clé de 64, en hexadécimal. */
const SCRYPT = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

type Lignes = Map<string, Record<string, string | null>>;

/**
 * Une requête qui rend `cle` (texte) et `l` (un objet de textes), lue en `Map`, avec le nombre de
 * lignes lues (le `count(*)` de la table, doublons compris) et les clés vues plus d'une fois.
 */
async function lire(
  q: Sql,
  requete: string,
): Promise<{ lignes: Lignes; nombre: number; doublons: string[] }> {
  const lignes: Lignes = new Map();
  const doublons = new Set<string>();
  const lues = await q.unsafe<{ cle: string; l: Record<string, string | null> }[]>(requete);
  for (const r of lues) {
    if (lignes.has(r.cle)) doublons.add(r.cle);
    lignes.set(r.cle, r.l);
  }
  return { lignes, nombre: lues.length, doublons: [...doublons] };
}

/** `jsonb_build_object` de chaque colonne en texte, l'empreinte md5 pour les `jsonb`. */
function objet(colonnes: string[], jsonb: string[]): string {
  return `jsonb_build_object(${colonnes
    .map((c) => `'${c}', ${jsonb.includes(c) ? `md5(${c}::text)` : `${c}::text`}`)
    .join(', ')})`;
}

const cleDe = (cle: string[]) => `concat_ws('/', ${cle.map((c) => `${c}::text`).join(', ')})`;

/**
 * Compare deux ensembles de lignes ; `ignorer(champ, s, c)` écarte une différence admise. Rend le
 * nombre de différences admises.
 */
function comparer(
  table: string,
  source: Lignes,
  cible: Lignes,
  ecarts: Ecart[],
  ignorer: (champ: string, s: string | null, c: string | null) => boolean = () => false,
): number {
  let admises = 0;
  for (const [cle, s] of source) {
    const c = cible.get(cle);
    if (!c) {
      ecarts.push({ table, cle, champ: 'ligne', source: 'présente', cible: 'absente' });
      continue;
    }
    for (const champ of new Set([...Object.keys(s), ...Object.keys(c)])) {
      const vs = s[champ] ?? null;
      const vc = c[champ] ?? null;
      if (vs === vc) continue;
      if (ignorer(champ, vs, vc)) {
        admises++;
        continue;
      }
      ecarts.push({
        table,
        cle,
        champ,
        source: afficher(table, champ, vs),
        cible: afficher(table, champ, vc),
      });
    }
  }
  for (const cle of cible.keys()) {
    if (!source.has(cle)) {
      ecarts.push({ table, cle, champ: 'ligne', source: 'absente', cible: 'présente' });
    }
  }
  return admises;
}

async function nombre(q: Sql, requete: string): Promise<number> {
  const [l] = await q.unsafe<{ n: string }[]>(`select count(*)::text as n from (${requete}) x`);
  return Number(l?.n ?? 0);
}

/**
 * Les deux côtés lus chacun dans une transaction (un instantané), en UTC : les dates s'écrivent
 * pareil.
 */
function lireCible<T>(cible: Sql, fn: (c: Sql) => Promise<T>): Promise<T> {
  return cible.begin('isolation level repeatable read read only', async (c) => {
    await c`set local timezone = 'UTC'`;
    await c`set local datestyle = 'ISO, YMD'`;
    return fn(c as unknown as Sql);
  }) as Promise<T>;
}

const UTILISATEURS = ['id', 'email', 'email_verifie', 'cgu_version', 'langue', 'cree_le'];
const COMPTES = ['utilisateur_id', 'compte_id', 'fournisseur', 'mot_de_passe'];

const PAR_ENTREPRISE = `
  select entreprise_id::text as cle,
         jsonb_build_object(
           'nombre', count(*)::text,
           'somme_ttc', sum(ttc)::text,
           'dernier_numero', (array_agg(numero order by emise_le desc, id desc))[1]
         ) as l
    from public.factures group by entreprise_id`;

async function controlerBase(
  deps: Deps,
  ecarts: Ecart[],
): Promise<Pick<Controle, 'lignes' | 'empreintesConverties'>> {
  const lignes: Controle['lignes'] = {};
  let empreintesConverties = 0;

  await lireSource(deps.source, (s) =>
    lireCible(deps.cible, async (c) => {
      const paire = async (table: string, rs: string, rc: string) => {
        const [ls, lc] = [await lire(s, rs), await lire(c, rc)];
        lignes[table] = { source: ls.nombre, cible: lc.nombre };
        if (ls.nombre !== lc.nombre) {
          ecarts.push({
            table,
            cle: '*',
            champ: 'nombre de lignes',
            source: String(ls.nombre),
            cible: String(lc.nombre),
          });
        }
        // Une clé vue deux fois serait repliée par la `Map` : c'est un écart à elle seule.
        for (const [cote, lu] of [
          ['source', ls],
          ['cible', lc],
        ] as const) {
          for (const cle of lu.doublons) {
            ecarts.push({
              table,
              cle,
              champ: 'clé en double',
              source: cote === 'source' ? 'plusieurs lignes' : null,
              cible: cote === 'cible' ? 'plusieurs lignes' : null,
            });
          }
        }
        return [ls.lignes, lc.lignes] as const;
      };

      // Les utilisateurs.
      const [us, uc] = await paire(
        'utilisateurs',
        `select x.id::text as cle, ${objet(UTILISATEURS, [])} as l from (${SOURCE_UTILISATEURS}) x`,
        `select id::text as cle, ${objet(UTILISATEURS, [])} as l from public.utilisateurs`,
      );
      comparer('utilisateurs', us, uc, ecarts);

      // Leurs empreintes : une ligne `credential` chacun.
      const [cs, cc] = await paire(
        'comptes_auth',
        `select u.id::text as cle, jsonb_build_object(
            'utilisateur_id', u.id::text, 'compte_id', u.id::text, 'fournisseur', 'credential',
            'mot_de_passe', nullif(u.encrypted_password, '')) as l
           from auth.users u`,
        `select utilisateur_id::text || '/' || fournisseur as cle, ${objet(COMPTES, [])} as l
           from public.comptes_auth`,
      );
      // La clé de la cible porte le fournisseur : un compte d'un autre fournisseur est un écart.
      const csCles: Lignes = new Map([...cs].map(([k, v]) => [`${k}/credential`, v]));
      empreintesConverties = comparer(
        'comptes_auth',
        csCles,
        cc,
        ecarts,
        (champ, vs, vc) =>
          champ === 'mot_de_passe' &&
          vs !== null &&
          vc !== null &&
          estBcrypt(vs) &&
          SCRYPT.test(vc),
      );

      // Les tables métier.
      for (const t of TABLES_METIER) {
        const requete = `select ${cleDe(t.cle)} as cle, ${objet(t.colonnes, t.jsonb)} as l
                           from public.${t.nom}`;
        const [ls, lc] = await paire(t.nom, requete, requete);
        comparer(t.nom, ls, lc, ecarts);
      }

      // Par entreprise : factures, TTC, dernier numéro.
      comparer(
        'factures (par entreprise)',
        (await lire(s, PAR_ENTREPRISE)).lignes,
        (await lire(c, PAR_ENTREPRISE)).lignes,
        ecarts,
      );

      // Les tables de la cible que la source n'a pas : vides juste après le transfert. Une session
      // veut dire que quelqu'un s'est déjà connecté au nouveau serveur ; le contrôle se lance
      // avant.
      for (const table of ['sessions', 'verifications', 'entreprises_purgees']) {
        const n = await nombre(c, `select 1 from public.${table}`);
        lignes[table] = { source: 0, cible: n };
        if (n > 0) {
          ecarts.push({
            table,
            cle: '*',
            champ: 'nombre de lignes',
            source: '0',
            cible: String(n),
          });
        }
      }
    }),
  );
  return { lignes, empreintesConverties };
}

async function controlerFichiers(deps: Deps, ecarts: Ecart[]): Promise<Controle['fichiers']> {
  const compte = {} as Controle['fichiers'];
  for (const bucket of BUCKETS) {
    const table = `bucket:${bucket}`;
    const source = await chemins(deps.s3Source, bucket);
    const cible = new Set(await chemins(deps.s3Cible, bucket));
    compte[bucket] = source.length;
    await enParallele(source, 8, async (chemin) => {
      if (!cible.has(chemin)) {
        ecarts.push({ table, cle: chemin, champ: 'présence', source: 'présent', cible: 'absent' });
        return;
      }
      const [s, c] = [
        await deps.s3Source.lireAvecType(bucket, chemin),
        await deps.s3Cible.lireAvecType(bucket, chemin),
      ];
      if (!s || !c) {
        ecarts.push({
          table,
          cle: chemin,
          champ: 'présence',
          source: s ? 'présent' : 'absent',
          cible: c ? 'présent' : 'absent',
        });
        return;
      }
      const [hs, hc] = [sha256(s.octets), sha256(c.octets)];
      if (hs !== hc)
        ecarts.push({ table, cle: chemin, champ: 'empreinte sha256', source: hs, cible: hc });
      const [ts, tc] = [s.type ?? TYPE_PAR_DEFAUT, c.type ?? TYPE_PAR_DEFAUT];
      if (ts !== tc)
        ecarts.push({ table, cle: chemin, champ: 'type de contenu', source: ts, cible: tc });
    });
    const dansSource = new Set(source);
    for (const chemin of cible) {
      if (!dansSource.has(chemin)) {
        ecarts.push({ table, cle: chemin, champ: 'présence', source: 'absent', cible: 'présent' });
      }
    }
  }
  return compte;
}

/**
 * Le contrôle. `partie` (l'ordre de repli de la bascule, docs/compte.md, 12.4) n'en fait qu'une
 * moitié : `fichiers` compare les deux buckets seulement, avant le gel de la base ; `base` compare la
 * base seulement, sans lire Supabase Storage. Les deux moitiés valent le contrôle complet.
 */
export async function controler(
  deps: Deps,
  options: { partie?: 'base' | 'fichiers' } = {},
): Promise<Controle> {
  const ecarts: Ecart[] = [];
  const { lignes, empreintesConverties } =
    options.partie === 'fichiers'
      ? { lignes: {}, empreintesConverties: 0 }
      : await controlerBase(deps, ecarts);
  const fichiers =
    options.partie === 'base'
      ? ({ factures: 0, fichiers: 0 } as Controle['fichiers'])
      : await controlerFichiers(deps, ecarts);
  ecarts.sort(
    (a, b) =>
      a.table.localeCompare(b.table) ||
      a.cle.localeCompare(b.cle) ||
      a.champ.localeCompare(b.champ),
  );
  return { ecarts, lignes, fichiers, empreintesConverties };
}
