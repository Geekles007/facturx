/**
 * La purge de nuit (spec § 7 et § 12), portée de l'Edge Function `purger` : une commande, sans route
 * HTTP, que `node dist/purger-cli.js` lance chaque nuit (tâche planifiée de Coolify, dans le conteneur
 * du serveur). Plus de secret ni de `pg_cron` : qui peut lancer la commande a déjà la base.
 *
 * Elle efface pour de bon, et deux choses seulement :
 *
 * 1. Les comptes échus. Pour chaque entreprise dont la suppression a été demandée il y a plus de 30
 *    jours (`DELAI_GRACE_JOURS`), en une seule transaction `systeme()` de purge (`facturx.purge`,
 *    spec § 6) :
 *    a. l'entreprise, par un `delete` qui redemande l'échéance (une demande retirée entre la liste et
 *       ce moment n'est pas purgée) et descend en cascade dans toutes ses tables, y compris celles que
 *       les déclencheurs figent hors purge ;
 *    b. ses utilisateurs, avec leurs `sessions` et `comptes_auth` (en cascade) et leurs `verifications`.
 *       Un utilisateur qui est aussi membre d'une autre entreprise n'est pas supprimé : il emporterait
 *       avec lui son appartenance à celle-là. v1 n'a qu'une entreprise par compte ; la garde ne coûte rien.
 *    Puis, la transaction validée, c. ses fichiers des deux buckets, sous `{entreprise}/…`.
 *    La base d'abord : si les fichiers étaient effacés avant, une transaction en échec laisserait une
 *    entreprise vivante sans ses fichiers. Dans cet ordre, l'échec est du bon côté : des fichiers sans
 *    entreprise.
 *
 * 2. Les orphelins, sans compte à désigner. Une entreprise supprimée n'est plus dans la liste des
 *    échues : si l'effacement de ses fichiers échoue après la validation, c'est ce balayage qui les
 *    retrouve la nuit suivante, de lui-même :
 *    - un objet de l'un des deux buckets dont le premier dossier est un identifiant qui n'est celui
 *      d'aucune entreprise est effacé ;
 *    - un PDF de `factures` qui n'est le `pdf_chemin` d'aucune facture et dont la dernière modification
 *      remonte à plus d'un jour (`AGE_ORPHELIN_JOURS`) est effacé. Un PDF est déposé avant la facture
 *      qui le désigne (`emettre`, `importer`) : s'il reste seul, l'enregistrement a échoué. Les traces du
 *      simulateur de `relancer` (`simule/…`), qui ne sont rattachées à rien, partent de même ;
 *    - rien ne s'efface dans `fichiers` hors d'un dossier d'entreprise disparue ; un PDF rattaché à une
 *      facture n'est jamais effacé, quel que soit son âge.
 *
 * Les `verifications` de Better Auth (1.7.30) ne portent pas l'adresse : l'identifiant d'une
 * réinitialisation est `reset-password:{jeton}` et sa valeur l'identifiant de l'utilisateur ; celui d'une
 * suppression de compte `delete-account-{jeton}`, de même valeur ; les confirmations d'adresse (inscription,
 * changement) sont des jetons signés, sans ligne. On efface donc les lignes dont la valeur est
 * l'identifiant de l'utilisateur ou son adresse, et celles dont l'identifiant est son adresse (les
 * greffons de code à usage unique rangent ainsi), ce qui couvre aussi un changement de pratique.
 *
 * Une erreur sur une entreprise ne bloque ni les autres ni les orphelins : elle est journalisée (son
 * identifiant, le nom et le code de l'erreur, aucune donnée personnelle), comptée dans `echecs`, et la
 * passe continue ; la commande sort alors en erreur. Ce qui n'a pas pu être fait l'est la nuit suivante.
 * Les passes se rejouent sans dommage, y compris deux à la fois : chaque étape est idempotente.
 */
import type { Sql } from 'postgres';
import { echue } from './commun/suppression.ts';
import { systeme } from './db.ts';
import type { Bucket, Stockage } from './stockage.ts';

/** Âge à partir duquel un PDF sans facture est un orphelin (spec § 7), en jours. */
const AGE_ORPHELIN_JOURS = 1;

/** Objets examinés (ou effacés) par lot. */
const LOT = 100;

/**
 * Combien de temps la suppression d'une entreprise attend une ligne que quelqu'un tient (une relance
 * en cours d'envoi tient la facture et l'entreprise par leurs clés étrangères), en secondes. Au-delà,
 * l'entreprise est reprise la nuit suivante.
 */
const ATTENTE_VERROU = 5;

const BUCKETS: Bucket[] = ['factures', 'fichiers'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DepsPurge {
  sql: Sql;
  stockage: Stockage;
}

export interface BilanPurge {
  /** Entreprises supprimées par cette passe. */
  comptes: number;
  /** Objets sans maître effacés : PDF sans facture, restes de dossiers d'entreprises disparues. */
  orphelins: number;
  /** Étapes en échec (entreprise ou balayage) ; la commande sort en erreur si > 0. */
  echecs: number;
}

/** Une ligne de journal : l'événement, l'entreprise s'il y en a une, le nom et le code de l'erreur. */
function journaliser(evenement: string, e: unknown, entreprise?: string): void {
  const err = e as { name?: unknown; code?: unknown };
  console.error(
    JSON.stringify({
      purger: evenement,
      entreprise,
      erreur: { nom: err?.name, code: err?.code },
    }),
  );
}

/**
 * Efface tout le dossier `{entrepriseId}/` d'un bucket (à toute profondeur : un compte peut déposer
 * dans `fichiers` sous le nom qu'il veut), puis vérifie qu'il est vide. Le dossier se termine par `/` :
 * celui d'une autre entreprise ne commence jamais par le même texte.
 */
async function viderDossier(
  stockage: Stockage,
  bucket: Bucket,
  entrepriseId: string,
): Promise<number> {
  const dossier = `${entrepriseId}/`;
  let effaces = 0;
  let lot: string[] = [];
  const vider = async () => {
    if (lot.length === 0) return;
    await stockage.supprimer(bucket, lot);
    effaces += lot.length;
    lot = [];
  };
  for await (const objet of stockage.lister(bucket, dossier)) {
    lot.push(objet.chemin);
    if (lot.length >= LOT) await vider();
  }
  await vider();
  for await (const _ of stockage.lister(bucket, dossier)) {
    throw new Error(`des objets restent dans ${bucket}/${entrepriseId}/`);
  }
  return effaces;
}

/**
 * Supprime l'entreprise, ses utilisateurs et leurs lignes d'authentification en une transaction ;
 * rend `false` si l'entreprise n'est (plus) pas échue : demande retirée, ou déjà supprimée par une
 * passe simultanée. Lève si la base refuse ou si une ligne tenue fait attendre au-delà de
 * `ATTENTE_VERROU`.
 */
function supprimerEnBase(sql: Sql, id: string): Promise<boolean> {
  return systeme(sql, async (q) => {
    await q`select set_config('lock_timeout', ${`${ATTENTE_VERROU}s`}, true)`;
    await q`set local facturx.purge = 'on'`;
    // Les utilisateurs d'abord : leur appartenance disparaît avec l'entreprise.
    const utilisateurs = await q<{ id: string; email: string }[]>`
      select u.id, u.email
        from public.membres m join public.utilisateurs u on u.id = m.user_id
       where m.entreprise_id = ${id}
         and not exists (
           select 1 from public.membres autre
            where autre.user_id = m.user_id and autre.entreprise_id <> m.entreprise_id)`;
    // L'échéance est redemandée au moment même de l'effacement, sur la ligne verrouillée par lui.
    const supprimees = await q`
      delete from public.entreprises where id = ${id} and ${echue(q)} returning id`;
    if (supprimees.length === 0) return false;
    if (utilisateurs.length > 0) {
      const ids = utilisateurs.map((u) => u.id);
      const adresses = utilisateurs.map((u) => u.email);
      await q`
        delete from public.verifications
         where valeur = any(${ids}::text[]) or valeur = any(${adresses}::text[])
            or identifiant = any(${adresses}::text[])`;
      // `sessions` et `comptes_auth` descendent en cascade.
      await q`delete from public.utilisateurs where id = any(${ids}::uuid[])`;
    }
    return true;
  });
}

/** Parmi ces identifiants, ceux d'une entreprise qui existe. */
async function entreprisesExistantes(sql: Sql, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const lignes = await systeme(
    sql,
    (q) => q<{ id: string }[]>`select id from public.entreprises where id = any(${ids}::uuid[])`,
  );
  return new Set(lignes.map((l) => l.id));
}

/** Parmi ces chemins, ceux qui sont le `pdf_chemin` d'une facture. */
async function pdfRattaches(sql: Sql, chemins: string[]): Promise<Set<string>> {
  if (chemins.length === 0) return new Set();
  const lignes = await systeme(
    sql,
    (q) =>
      q<{ pdf_chemin: string }[]>`
        select pdf_chemin from public.factures where pdf_chemin = any(${chemins}::text[])`,
  );
  return new Set(lignes.map((l) => l.pdf_chemin));
}

/**
 * Le balayage d'un bucket, par lots dans l'ordre du stockage ; rend ce qui est effacé. Un lot dont
 * l'effacement échoue lève : l'appelant journalise et la passe suivante reprend.
 */
async function balayer(deps: DepsPurge, bucket: Bucket, maintenant: Date): Promise<number> {
  const limite = maintenant.getTime() - AGE_ORPHELIN_JOURS * 24 * 3_600_000;
  let effaces = 0;

  const examiner = async (lot: { chemin: string; modifieLe: Date }[]) => {
    const dossiers = lot.map((o) => o.chemin.split('/')[0] ?? '');
    const existantes = await entreprisesExistantes(deps.sql, [
      ...new Set(dossiers.filter((d) => UUID.test(d))),
    ]);
    // Les PDF qui ne sont pas d'une entreprise disparue : ceux-là doivent désigner une facture.
    const restants = lot.filter((_, i) => {
      const d = dossiers[i] as string;
      return !UUID.test(d) || existantes.has(d);
    });
    const rattaches =
      bucket === 'factures'
        ? await pdfRattaches(
            deps.sql,
            restants.map((o) => o.chemin),
          )
        : new Set<string>();
    const aEffacer = lot.filter((o, i) => {
      const d = dossiers[i] as string;
      // Le dossier d'une entreprise qui n'existe plus : tout part, quel que soit l'âge.
      if (UUID.test(d) && !existantes.has(d)) return true;
      // Un PDF sans facture, vieux d'un jour au moins ; rien d'autre dans `fichiers`.
      return bucket === 'factures' && !rattaches.has(o.chemin) && o.modifieLe.getTime() < limite;
    });
    if (aEffacer.length === 0) return;
    await deps.stockage.supprimer(
      bucket,
      aEffacer.map((o) => o.chemin),
    );
    effaces += aEffacer.length;
  };

  let lot: { chemin: string; modifieLe: Date }[] = [];
  for await (const objet of deps.stockage.lister(bucket, '')) {
    lot.push(objet);
    if (lot.length >= LOT) {
      await examiner(lot);
      lot = [];
    }
  }
  await examiner(lot);
  return effaces;
}

/**
 * Une passe de purge. `maintenant` ne sert qu'à l'âge des PDF orphelins (les tests l'avancent plutôt
 * que d'attendre) ; l'échéance des comptes est celle de la base.
 */
export async function purger(deps: DepsPurge, maintenant = new Date()): Promise<BilanPurge> {
  let echecs = 0;
  let comptes = 0;
  let orphelins = 0;

  let echues: { id: string }[] = [];
  try {
    echues = await systeme(
      deps.sql,
      (q) =>
        q<{ id: string }[]>`
          select id from public.entreprises where ${echue(q)}
           order by suppression_demandee_le, id`,
    );
  } catch (e) {
    echecs++;
    journaliser('liste des entreprises échues illisible', e);
  }
  for (const { id } of echues) {
    try {
      if (!(await supprimerEnBase(deps.sql, id))) continue;
    } catch (e) {
      echecs++;
      journaliser('entreprise non purgée, reprise à la prochaine passe', e, id);
      continue;
    }
    comptes++;
    // Validée : plus rien ne désigne l'entreprise, ses fichiers ne dépendent plus que d'eux-mêmes. S'ils
    // résistent, le balayage des orphelins ci-dessous (ou celui de la nuit suivante) les reprend.
    try {
      for (const bucket of BUCKETS) await viderDossier(deps.stockage, bucket, id);
    } catch (e) {
      echecs++;
      journaliser('fichiers non effacés, repris par le balayage des orphelins', e, id);
    }
  }

  // Après les comptes : les fichiers qu'une passe précédente a laissés partent cette nuit.
  for (const bucket of BUCKETS) {
    try {
      orphelins += await balayer(deps, bucket, maintenant);
    } catch (e) {
      echecs++;
      journaliser(`orphelins de ${bucket} non effacés, repris à la prochaine passe`, e);
    }
  }

  return { comptes, orphelins, echecs };
}
