/**
 * Les contrôles de la migration (spec § 13) : Supabase et la nouvelle base, comparés avant de rouvrir.
 * Un seul écart arrête la bascule.
 *
 *   - chaque table : le nombre de lignes, et chaque ligne par sa clé, champ par champ (les colonnes
 *     `jsonb` par l'empreinte de leur texte, la forme canonique de `jsonb`) ;
 *   - les utilisateurs : chacun avec son adresse en minuscules, son empreinte de mot de passe et son
 *     état de confirmation ;
 *   - par entreprise : le nombre de factures, la somme des TTC, le dernier numéro émis ; la numérotation
 *     (gabarit, prochain, annuelle, année) est comparée ligne à ligne avec sa table ;
 *   - chaque objet des buckets `factures` et `fichiers` : présent des deux côtés, même SHA-256, même
 *     type de contenu.
 * Le dernier contrôle du § 13 (un compte de test se connecte, lit, télécharge, émet) se fait à la main
 * sur le serveur, docs/compte.md.
 *
 * Un écart nomme la table, la clé (des identifiants), le champ, et les deux valeurs pour les champs sans
 * donnée personnelle (montants, dates, identifiants, codes) ; les autres (adresses, noms, empreintes,
 * contenus `jsonb`) sont masqués : le rapport peut se coller dans un ticket.
 *
 * Une empreinte bcrypt de Supabase devenue scrypt dans la cible n'est pas un écart : seule une connexion
 * réussie (le mot de passe vérifié contre l'empreinte reprise) ou une réinitialisation la remplacent.
 * Elle est comptée (`empreintesConverties`). Pour la même raison, `modifie_le` des utilisateurs n'est
 * pas comparé.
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

/** Les champs dont la valeur peut figurer dans un écart : aucun ne porte de donnée personnelle. */
const AFFICHABLES = new Set([
  'id',
  'entreprise_id',
  'user_id',
  'utilisateur_id',
  'facture_id',
  'client_id',
  'facture_origine_id',
  'brouillon_id',
  'emise_par',
  'cree_par',
  'compte_id',
  'fournisseur',
  'numero',
  'type_code',
  'date_emission',
  'date_echeance',
  'devise',
  'ht',
  'ttc',
  'net_a_payer',
  'pdf_chemin',
  'sdk_version',
  'origine',
  'emise_le',
  'date',
  'montant',
  'moyen',
  'cree_le',
  'annule_le',
  'niveau',
  'envoyee_le',
  'etat',
  'version',
  'modifie_le',
  'gabarit',
  'prochain',
  'annuelle',
  'annee',
  'role',
  'cgu_version',
  'cgu_acceptees_le',
  'email_verifie',
  'suppression_demandee_le',
  'nombre',
  'somme_ttc',
  'dernier_numero',
  'ligne',
  'objet',
  'sha256',
  'type',
]);

const MASQUE = '(masqué)';

const afficher = (champ: string, valeur: string | null | undefined): string | null =>
  valeur === null || valeur === undefined ? null : AFFICHABLES.has(champ) ? valeur : MASQUE;

type Lignes = Map<string, Record<string, string | null>>;

/** Une requête qui rend `cle` (texte) et `l` (un objet de textes), lue en `Map`. */
async function lire(q: Sql, requete: string): Promise<Lignes> {
  const lignes: Lignes = new Map();
  for (const r of await q.unsafe<{ cle: string; l: Record<string, string | null> }[]>(requete)) {
    lignes.set(r.cle, r.l);
  }
  return lignes;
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
      ecarts.push({ table, cle, champ, source: afficher(champ, vs), cible: afficher(champ, vc) });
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

/** Les deux côtés lus chacun dans une transaction (un instantané), en UTC : les dates s'écrivent pareil. */
function lireCible<T>(cible: Sql, fn: (c: Sql) => Promise<T>): Promise<T> {
  return cible.begin('isolation level repeatable read read only', async (c) => {
    await c`set local timezone = 'UTC'`;
    await c`set local datestyle = 'ISO, YMD'`;
    return fn(c as unknown as Sql);
  }) as Promise<T>;
}

const UTILISATEURS = ['id', 'email', 'email_verifie', 'cgu_version', 'cree_le'];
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
        lignes[table] = { source: ls.size, cible: lc.size };
        if (ls.size !== lc.size) {
          ecarts.push({
            table,
            cle: '*',
            champ: 'nombre de lignes',
            source: String(ls.size),
            cible: String(lc.size),
          });
        }
        return [ls, lc] as const;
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
          champ === 'mot_de_passe' && vs !== null && vc !== null && estBcrypt(vs) && !estBcrypt(vc),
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
        await lire(s, PAR_ENTREPRISE),
        await lire(c, PAR_ENTREPRISE),
        ecarts,
      );

      // Les tables de la cible que la source n'a pas : vides après le transfert.
      for (const table of ['sessions', 'verifications', 'entreprises_purgees']) {
        const n = await nombre(c, `select 1 from public.${table}`);
        lignes[table] = { source: 0, cible: n };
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
        ecarts.push({ table, cle: chemin, champ: 'objet', source: 'présent', cible: 'absent' });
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
          champ: 'objet',
          source: s ? 'présent' : 'absent',
          cible: c ? 'présent' : 'absent',
        });
        return;
      }
      const [hs, hc] = [sha256(s.octets), sha256(c.octets)];
      if (hs !== hc) ecarts.push({ table, cle: chemin, champ: 'sha256', source: hs, cible: hc });
      const [ts, tc] = [s.type ?? TYPE_PAR_DEFAUT, c.type ?? TYPE_PAR_DEFAUT];
      if (ts !== tc) ecarts.push({ table, cle: chemin, champ: 'type', source: ts, cible: tc });
    });
    const dansSource = new Set(source);
    for (const chemin of cible) {
      if (!dansSource.has(chemin)) {
        ecarts.push({ table, cle: chemin, champ: 'objet', source: 'absent', cible: 'présent' });
      }
    }
  }
  return compte;
}

export async function controler(deps: Deps): Promise<Controle> {
  const ecarts: Ecart[] = [];
  const { lignes, empreintesConverties } = await controlerBase(deps, ecarts);
  const fichiers = await controlerFichiers(deps, ecarts);
  ecarts.sort(
    (a, b) =>
      a.table.localeCompare(b.table) ||
      a.cle.localeCompare(b.cle) ||
      a.champ.localeCompare(b.champ),
  );
  return { ecarts, lignes, fichiers, empreintesConverties };
}
