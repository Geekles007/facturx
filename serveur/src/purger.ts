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
 *    a. l'entreprise (et sa pierre tombale, voir 2), par un `delete` qui redemande l'échéance (une demande retirée entre la liste et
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
 * 2. Les fichiers, sans compte à désigner. Une entreprise supprimée n'est plus dans la liste des
 *    échues : si l'effacement de ses fichiers échoue après la validation, elle ne se retrouve que par sa
 *    pierre tombale (`entreprises_purgees`, migration 0002), posée dans la transaction qui la supprime.
 *    Ce balayage n'est pas un port de l'Edge Function : celle-ci n'efface que des PDF sans facture. Il
 *    n'efface jamais parce que la base « ne connaît pas » un dossier (une base vide, mauvaise ou
 *    restaurée d'une sauvegarde ancienne viderait les buckets) :
 *    - le dossier d'une pierre tombale est vidé dans les deux buckets ; la pierre n'est retirée qu'une
 *      fois les deux dossiers confirmés vides. Un dossier d'une entreprise absente de la base, sans
 *      pierre, n'est pas touché ;
 *    - un PDF de `factures` qui n'est le `pdf_chemin` d'aucune facture, dont l'entreprise existe et dont
 *      la dernière modification a plus d'un jour (`AGE_ORPHELIN_JOURS`) et moins de sept
 *      (`AGE_SUSPECT_JOURS`) est effacé. Un PDF est déposé avant la facture qui le désigne (`emettre`,
 *      `importer`) : s'il reste seul, l'enregistrement a échoué. Au-delà de sept jours, un PDF sans
 *      facture est suspect (base restaurée en arrière, par exemple) : il est compté (`suspects`), jamais
 *      effacé. Les traces du simulateur de `relancer` (`simule/…`) ne sont d'aucune entreprise : elles
 *      restent ;
 *    - rien ne s'efface dans `fichiers` hors du dossier d'une pierre tombale ;
 *    - disjoncteur : sans une seule ligne dans `entreprises`, aucun balayage n'a lieu, la passe compte
 *      un échec et le journal dit pourquoi.
 *
 * 3. Les limites de débit de Better Auth (`limites_debit`), dont la clé porte l'adresse IP
 *    (`<ip>|<chemin>`) : une ligne dont la dernière requête date de plus d'un jour
 *    (`AGE_LIMITE_JOURS`) est effacée. Les fenêtres de Better Auth se comptent en secondes ou en
 *    minutes : une ligne plus vieille ne limite plus rien, elle ne garderait que l'adresse.
 *
 * 4. Les sessions et les vérifications de Better Auth expirées (`expire_le < now()`) : une session
 *    expirée garderait sans fin l'adresse IP et le navigateur. Une session dure au plus 60 jours sans
 *    visite (`auth/index.ts`) ; elle s'efface donc à la première passe qui suit son échéance.
 *
 * Les `verifications` de Better Auth (1.7.30) ne portent pas l'adresse : l'identifiant d'une
 * réinitialisation est `reset-password:{jeton}` et sa valeur l'identifiant de l'utilisateur ; celui d'une
 * suppression de compte `delete-account-{jeton}`, de même valeur ; les confirmations d'adresse (inscription,
 * changement) sont des jetons signés, sans ligne. On efface donc les lignes dont la valeur est
 * l'identifiant de l'utilisateur ou son adresse, et celles dont l'identifiant est son adresse (les
 * greffons de code à usage unique rangent ainsi), ce qui couvre aussi un changement de pratique.
 *
 * Une passe ciblée (`{ entreprise }`, `purger-cli --entreprise <id>`) ne fait que 1, pour cette seule
 * entreprise si elle est échue : ni balayage des fichiers, ni limites de débit, ni sessions
 * expirées. Elle sert au compte de test de la bascule (docs/compte.md, 12.4, 4), qui doit disparaître
 * sans que la passe touche aux comptes repris de Supabase (un compte échu de la copie y serait purgé,
 * et le contrôle qui suit le compterait comme un écart).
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

/** Au-delà, un PDF sans facture est suspect, jamais effacé (voir l'en-tête), en jours. */
const AGE_SUSPECT_JOURS = 7;

/**
 * Âge au-delà duquel une ligne de `limites_debit` est effacée, en jours. `derniere_requete` est en
 * millisecondes depuis l'époque Unix (`Date.now()` de Better Auth).
 */
const AGE_LIMITE_JOURS = 1;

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
  /** Objets effacés par le balayage : PDF sans facture, restes de dossiers d'entreprises purgées. */
  orphelins: number;
  /** PDF sans facture de plus de sept jours : comptés, jamais effacés. */
  suspects: number;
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
    // La pierre tombale, dans la même transaction : l'entreprise ne disparaît pas sans elle.
    await q`insert into public.entreprises_purgees (id) values (${id}) on conflict do nothing`;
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

/** Parmi ces identifiants, ceux d'une entreprise qui existe. */
async function entreprisesExistantes(sql: Sql, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const lignes = await systeme(
    sql,
    (q) => q<{ id: string }[]>`select id from public.entreprises where id = any(${ids}::uuid[])`,
  );
  return new Set(lignes.map((l) => l.id));
}

/**
 * Les PDF de `factures` sans facture : effacés entre un et sept jours, comptés au-delà. Par lots dans
 * l'ordre du stockage. Un PDF dont le dossier n'est pas celui d'une entreprise qui existe n'est pas
 * touché.
 */
async function balayerPdf(
  deps: DepsPurge,
  maintenant: Date,
): Promise<{ effaces: number; suspects: number }> {
  const jour = 24 * 3_600_000;
  const trop_recent = maintenant.getTime() - AGE_ORPHELIN_JOURS * jour;
  const trop_vieux = maintenant.getTime() - AGE_SUSPECT_JOURS * jour;
  let effaces = 0;
  let suspects = 0;

  const examiner = async (lot: { chemin: string; modifieLe: Date }[]) => {
    // Seuls les objets assez vieux comptent : un récent peut précéder sa facture.
    const anciens = lot.filter((o) => o.modifieLe.getTime() < trop_recent);
    if (anciens.length === 0) return;
    const dossier = (chemin: string) => chemin.split('/')[0] ?? '';
    const existantes = await entreprisesExistantes(deps.sql, [
      ...new Set(anciens.map((o) => dossier(o.chemin)).filter((d) => UUID.test(d))),
    ]);
    const candidats = anciens.filter((o) => existantes.has(dossier(o.chemin)));
    const rattaches = await pdfRattaches(
      deps.sql,
      candidats.map((o) => o.chemin),
    );
    const sansFacture = candidats.filter((o) => !rattaches.has(o.chemin));
    suspects += sansFacture.filter((o) => o.modifieLe.getTime() <= trop_vieux).length;
    const aEffacer = sansFacture.filter((o) => o.modifieLe.getTime() > trop_vieux);
    if (aEffacer.length === 0) return;
    await deps.stockage.supprimer(
      'factures',
      aEffacer.map((o) => o.chemin),
    );
    effaces += aEffacer.length;
  };

  let lot: { chemin: string; modifieLe: Date }[] = [];
  for await (const objet of deps.stockage.lister('factures', '')) {
    lot.push(objet);
    if (lot.length >= LOT) {
      await examiner(lot);
      lot = [];
    }
  }
  await examiner(lot);
  return { effaces, suspects };
}

/**
 * Les dossiers des pierres tombales : vidés dans les deux buckets, puis la pierre est retirée quand les
 * deux sont confirmés vides. Rend le nombre d'objets effacés ; lève au premier dossier qui résiste
 * (après avoir essayé les autres).
 */
async function balayerDossiers(deps: DepsPurge): Promise<number> {
  const pierres = await systeme(
    deps.sql,
    (q) => q<{ id: string }[]>`select id from public.entreprises_purgees order by purgee_le, id`,
  );
  let effaces = 0;
  let echec: unknown;
  for (const { id } of pierres) {
    try {
      for (const bucket of BUCKETS) effaces += await viderDossier(deps.stockage, bucket, id);
      await systeme(deps.sql, (q) => q`delete from public.entreprises_purgees where id = ${id}`);
    } catch (e) {
      echec = e;
      journaliser('dossier d’une entreprise purgée non vidé, repris la nuit suivante', e, id);
    }
  }
  if (echec) throw echec;
  return effaces;
}

/** Efface les limites de débit dont la dernière requête a plus de `AGE_LIMITE_JOURS` jours. */
async function effacerLimites(sql: Sql, maintenant: Date): Promise<void> {
  const seuil = maintenant.getTime() - AGE_LIMITE_JOURS * 24 * 3_600_000;
  await systeme(sql, async (q) => {
    await q`delete from public.limites_debit where derniere_requete < ${seuil}`;
    // Les fenêtres de l'API (minute, jour de clé test) : deux jours couvrent la plus longue.
    await q`delete from public.limites_api where debut < ${new Date(maintenant.getTime() - 2 * 24 * 3_600_000)}`;
  });
}

/**
 * Efface les sessions et les vérifications de Better Auth expirées : une session expirée ne s'ouvre
 * plus, mais garderait l'adresse IP et le navigateur ; une vérification expirée ne sert plus à rien.
 * L'échéance est celle de la base (`now()`), comme celle des comptes.
 */
async function effacerExpirees(sql: Sql): Promise<void> {
  await systeme(sql, async (q) => {
    await q`delete from public.sessions where expire_le < now()`;
    await q`delete from public.verifications where expire_le < now()`;
  });
}

/**
 * Une passe de purge. `maintenant` ne sert qu'à l'âge des PDF orphelins et des limites de débit (les
 * tests l'avancent plutôt que d'attendre) ; l'échéance des comptes est celle de la base.
 */
export async function purger(
  deps: DepsPurge,
  maintenant = new Date(),
  options: { entreprise?: string } = {},
): Promise<BilanPurge> {
  const cible = options.entreprise;
  if (cible !== undefined && !UUID.test(cible)) {
    throw new Error('purger : identifiant d’entreprise illisible');
  }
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
             ${cible === undefined ? q`` : q`and id = ${cible}`}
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
      // Les deux dossiers sont confirmés vides : la pierre tombale n'a plus de raison d'être.
      await systeme(deps.sql, (q) => q`delete from public.entreprises_purgees where id = ${id}`);
    } catch (e) {
      echecs++;
      journaliser('fichiers non effacés, repris par le balayage des dossiers', e, id);
    }
  }

  let suspects = 0;
  // Une passe ciblée s'arrête là : ni balayage, ni limites, ni sessions expirées (voir l'en-tête).
  if (cible !== undefined) return { comptes, orphelins, suspects, echecs };

  // Après les comptes : les fichiers qu'une passe précédente a laissés partent cette nuit.
  try {
    // Disjoncteur : sans entreprise, la base est vide, mauvaise ou rétablie à zéro ; aucun fichier ne
    // se juge d'après elle.
    const [compte] = await systeme(
      deps.sql,
      (q) => q<{ n: number }[]>`select count(*)::int as n from public.entreprises`,
    );
    if (!compte || compte.n === 0) {
      echecs++;
      console.error(
        JSON.stringify({ purger: 'aucune entreprise en base : balayage des fichiers suspendu' }),
      );
    } else {
      try {
        orphelins += await balayerDossiers(deps);
      } catch (e) {
        echecs++;
        journaliser('dossiers des entreprises purgées non vidés', e);
      }
      try {
        const pdf = await balayerPdf(deps, maintenant);
        orphelins += pdf.effaces;
        suspects = pdf.suspects;
      } catch (e) {
        echecs++;
        journaliser('PDF sans facture non effacés, repris à la prochaine passe', e);
      }
    }
  } catch (e) {
    echecs++;
    journaliser('balayage des fichiers impossible', e);
  }

  // Les limites de débit ne dépendent ni des comptes ni des fichiers : effacées même si le reste échoue.
  try {
    await effacerLimites(deps.sql, maintenant);
  } catch (e) {
    echecs++;
    journaliser('limites de débit non effacées, reprises à la prochaine passe', e);
  }

  // Les sessions et vérifications expirées, à part elles aussi.
  try {
    await effacerExpirees(deps.sql);
  } catch (e) {
    echecs++;
    journaliser(
      'sessions et vérifications expirées non effacées, reprises à la prochaine passe',
      e,
    );
  }

  return { comptes, orphelins, suspects, echecs };
}
