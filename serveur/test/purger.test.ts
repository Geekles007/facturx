/**
 * La purge de nuit (`purger`, spec § 7 et § 12) contre la pile locale : les comptes échus (base,
 * utilisateur, sessions, fichiers), l'idempotence, les passes qui échouent et reprennent, et le ménage
 * des orphelins. Porté de `purge.test.ts` des Edge Functions (la partie `purger`) ; le reste de ce
 * fichier est dans `routes/suppression.test.ts`. Chaque test crée ses comptes ; la base et le stockage
 * sont ceux du fichier, la purge n'y trouve donc que ce que ces tests y ont mis.
 *
 * `maintenant` avance l'horloge des PDF orphelins : aucun test n'attend.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { aujourdhuiParis } from '../src/commun/dates.ts';
import { systeme } from '../src/db.ts';
import { purger } from '../src/purger.ts';
import type { Bucket, Stockage } from '../src/stockage.ts';
import { baseDeTest, configDeTest, nouvelleIp, urlDe } from './aide.ts';
import {
  app,
  arreter,
  base,
  brouillonDeTest,
  config,
  creerCompte,
  decaler,
  demarrer,
  lister,
  sql,
  stockage,
} from './routes/harnais.ts';
import { premier } from './routes/outils.ts';

beforeAll(() => demarrer());
afterAll(arreter);

type Compte = Awaited<ReturnType<typeof creerCompte>>;

const PDF = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const aujourdhui = (): string => aujourdhuiParis(new Date());
const heures = (n: number): number => n * 3_600_000;

/** Une passe de purge sur la base et le stockage du fichier. */
const passe = (maintenant = new Date(), s: Stockage = stockage()) =>
  purger({ sql: sql(), stockage: s }, maintenant);

/** Demande la suppression de l'entreprise il y a `jours` jours (le serveur n'a pas d'autre chemin que la route). */
async function antidater(entrepriseId: string, jours: number): Promise<void> {
  await base(
    (q) => q`
      update entreprises set suppression_demandee_le = now() - make_interval(days => ${jours})
       where id = ${entrepriseId}`,
  );
}

/** `suppression_demandee_le` de l'entreprise (`undefined` : l'entreprise n'existe plus). */
function dateDeSuppression(entrepriseId: string): Promise<Date | null | undefined> {
  return base(async (q) => {
    const ligne = premier(
      await q<{ d: Date | null }[]>`
        select suppression_demandee_le as d from entreprises where id = ${entrepriseId}`,
    );
    return ligne?.d;
  });
}

/** Les tables de `public` qui portent une `entreprise_id` : celles qu'une purge doit vider. */
function tablesDEntreprise(): Promise<string[]> {
  return base(async (q) => {
    const lignes = await q<{ table_name: string }[]>`
      select c.table_name from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema = 'public' and c.column_name = 'entreprise_id'
         and t.table_type = 'BASE TABLE'
       order by 1`;
    return lignes.map((ligne) => ligne.table_name);
  });
}

interface Etat {
  /** Nombre de lignes de l'entreprise, table par table (`entreprises` comprise). */
  lignes: Record<string, number>;
  /** Objets du dossier de l'entreprise dans les buckets `factures` et `fichiers`. */
  objets: { factures: number; fichiers: number };
}

/** Ce qu'il reste de l'entreprise : ses lignes et ses objets. */
async function etat(entrepriseId: string): Promise<Etat> {
  const tables = await tablesDEntreprise();
  const lignes = await base(async (q) => {
    const n: Record<string, number> = {};
    for (const table of tables) {
      const { c } = premier(
        await q.unsafe<{ c: number }[]>(
          `select count(*)::int as c from public.${table} where entreprise_id = $1`,
          [entrepriseId],
        ),
      );
      n[table] = c;
    }
    const { c } = premier(
      await q<
        { c: number }[]
      >`select count(*)::int as c from entreprises where id = ${entrepriseId}`,
    );
    n.entreprises = c;
    return n;
  });
  return {
    lignes,
    objets: {
      factures: (await lister('factures', `${entrepriseId}/`)).length,
      fichiers: (await lister('fichiers', `${entrepriseId}/`)).length,
    },
  };
}

/** L'état d'une entreprise sans plus rien : aucune ligne, aucun objet. */
async function etatVide(): Promise<Etat> {
  const lignes: Record<string, number> = { entreprises: 0 };
  for (const table of await tablesDEntreprise()) lignes[table] = 0;
  return { lignes, objets: { factures: 0, fichiers: 0 } };
}

/** Ce que l'authentification garde de l'utilisateur : lui, ses sessions, ses comptes, ses vérifications. */
async function traces(compte: Compte) {
  return await base(async (q) => {
    const compter = async (requete: Promise<{ n: number }[]>) => premier(await requete).n;
    return {
      utilisateur: await compter(
        q<{ n: number }[]>`select count(*)::int as n from utilisateurs where id = ${compte.userId}`,
      ),
      sessions: await compter(
        q<{ n: number }[]>`
          select count(*)::int as n from sessions where utilisateur_id = ${compte.userId}`,
      ),
      comptes: await compter(
        q<{ n: number }[]>`
          select count(*)::int as n from comptes_auth where utilisateur_id = ${compte.userId}`,
      ),
      verifications: await compter(
        q<{ n: number }[]>`
          select count(*)::int as n from verifications
           where valeur in (${compte.userId}, ${compte.email}) or identifiant = ${compte.email}`,
      ),
    };
  });
}

/** Les identifiants des pierres tombales (`entreprises_purgees`). */
const pierres = (): Promise<string[]> =>
  base(async (q) =>
    (await q<{ id: string }[]>`select id from entreprises_purgees`).map((l) => l.id),
  );

/** Un stockage dont les objets paraissent plus vieux de `heuresDe(chemin)` heures. */
function vieilli(heuresDe: (chemin: string) => number): Stockage {
  const reel = stockage();
  return {
    ...reel,
    async *lister(b, p) {
      for await (const o of reel.lister(b, p)) {
        yield { ...o, modifieLe: new Date(o.modifieLe.getTime() - heures(heuresDe(o.chemin))) };
      }
    },
  };
}

const SANS_TRACE = { utilisateur: 0, sessions: 0, comptes: 0, verifications: 0 };

/** Pose les lignes de `verifications` que Better Auth laisse à un compte (voir `purger.ts`). */
async function poserVerifications(compte: Compte): Promise<void> {
  await base(
    (q) => q`
      insert into verifications (identifiant, valeur, expire_le)
      values (${`reset-password:${crypto.randomUUID()}`}, ${compte.userId}, now() + interval '1 hour'),
             (${`delete-account-${crypto.randomUUID()}`}, ${compte.userId}, now() + interval '1 day'),
             (${compte.email}, '123456', now() + interval '1 hour')`,
  );
}

/** Le compte peut-il encore se connecter avec son mot de passe ? */
async function seConnecte(compte: Compte): Promise<boolean> {
  const reponse = await app().request('/serveur/auth/sign-in/email', {
    method: 'POST',
    headers: {
      origin: config().facturxOrigine,
      'x-real-ip': nouvelleIp(),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ email: compte.email, password: 'motdepasse-1' }),
  });
  return reponse.status === 200;
}

/** Dépose un objet du stockage de test. */
const deposer = (bucket: Bucket, chemin: string, octets = PDF) =>
  stockage().deposer(bucket, chemin, octets, 'application/octet-stream', { remplacer: true });

/** Une entreprise avec de quoi remplir chaque table, chaque bucket, et les lignes d'authentification. */
interface Garnie extends Compte {
  factureId: string;
  pdf: string;
  logo: string;
  fichierProfond: string;
}

/**
 * Un compte confirmé, dont l'entreprise a un SIREN et un nom (de quoi relancer), un client, un
 * produit, un brouillon, une facture en retard avec son PDF, un avoir qui la cite, un paiement, une
 * relance d'il y a dix jours, un logo et un fichier de sous-dossier : une ligne dans chaque table
 * (`etat` le vérifie), des objets dans les deux buckets, une session et des vérifications.
 */
async function entrepriseGarnie(): Promise<Garnie> {
  const compte = await creerCompte();
  const e = compte.entrepriseId;
  const factureId = crypto.randomUUID();
  const avoirId = crypto.randomUUID();
  const pdf = `${e}/${factureId}.pdf`;
  const logo = `${e}/logo-essai`;
  const fichierProfond = `${e}/dossier/profond.png`;
  const jour = aujourdhui();
  await base(async (q) => {
    await q`
      update entreprises
         set profil = jsonb_set(
               jsonb_set(profil, '{seller,siren}', to_jsonb(${'443061841'}::text)),
               '{seller,name}', to_jsonb(${'Atelier Exemple SAS'}::text))
       where id = ${e}`;
    await q`insert into clients (id, entreprise_id, party, nom) values ('c1', ${e}, '{}', 'Client')`;
    await q`insert into produits (id, entreprise_id, fiche, nom) values ('p1', ${e}, '{}', 'Produit')`;
    await q`
      insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
                            client_nom, devise, ht, ttc, net_a_payer, invoice, form, appearance,
                            pdf_chemin, sdk_version, facture_origine_id, origine, emise_par)
      values (${factureId}, ${e}, ${`F-${factureId.slice(0, 8)}`}, '380', ${decaler(jour, -60)}::date,
              ${decaler(jour, -10)}::date, 'Client Démo SARL', 'EUR', 100000, 120000, 120000,
              '{}', '{}', '{}', ${pdf}, '0', null, 'emise', ${compte.userId}),
             (${avoirId}, ${e}, ${`A-${avoirId.slice(0, 8)}`}, '381', ${decaler(jour, -30)}::date,
              null, 'Client Démo SARL', 'EUR', 4000, 5000, 5000,
              '{}', '{}', '{}', ${`${e}/${avoirId}.pdf`}, '0', ${factureId}, 'emise', ${compte.userId})`;
    const [cle] = await q<{ id: string }[]>`
      insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
      values (${e}, 'Compta', 'live', 'fx_live_abcd', ${Buffer.from(factureId)}, ${compte.userId})
      returning id`;
    if (!cle) throw new Error('clé de test non créée');
    await q`
      insert into compteurs_validations (entreprise_id, periode_debut, nombre)
      values (${e}, ${`${jour.slice(0, 7)}-01`}::date, 3)`;
    await q`
      insert into limites_api (cle_id, fenetre, debut, nombre)
      values (${cle.id}, 'minute', now(), 1)`;
    await q`
      insert into paiements (entreprise_id, facture_id, date, montant, moyen, cree_par)
      values (${e}, ${factureId}, ${jour}::date, 1000, 'virement', ${compte.userId})`;
    await q`
      insert into relances (entreprise_id, facture_id, niveau, envoyee_le, destinataire, objet, corps,
                            message_id, etat)
      values (${e}, ${factureId}, 1, now() - interval '10 days', 'compta@client-demo.fr', 'o', 'c',
              'consigne', 'envoyee')`;
  });
  await brouillonDeTest(e);
  await deposer('factures', pdf);
  await deposer('fichiers', logo, PNG);
  await deposer('fichiers', fichierProfond, PNG);
  await poserVerifications(compte);

  const garnie = { ...compte, factureId, pdf, logo, fichierProfond };
  // Le garnissage couvre chaque table et chaque bucket : « plus rien » vaut quelque chose.
  const avant = await etat(e);
  for (const [table, n] of Object.entries(avant.lignes))
    expect(n, `${table} : ${n} ligne`).toBeGreaterThan(0);
  expect(avant.objets).toEqual({ factures: 1, fichiers: 2 });
  const t = await traces(compte);
  expect(t.utilisateur).toBe(1);
  expect(t.sessions).toBeGreaterThan(0);
  expect(t.comptes).toBeGreaterThan(0);
  expect(t.verifications).toBe(3);
  return garnie;
}

/** Demande la suppression (la date, comme la route) puis l'antidate : l'entreprise est échue. */
async function echoir(compte: Compte, jours = 31): Promise<void> {
  await antidater(compte.entrepriseId, jours);
}

/**
 * Exécute `f` pendant qu'un déclencheur, propre au test, fait échouer toute suppression des lignes de
 * `table` qui satisfont `quand` (une condition sur `old`, écrite avec des identifiants du test).
 */
async function avecRefus<T>(
  table: 'public.utilisateurs' | 'public.entreprises',
  quand: string,
  f: () => Promise<T>,
): Promise<T> {
  const nom = `essai_refus_purge_${crypto.randomUUID().replaceAll('-', '')}`;
  await base(async (q) => {
    await q.unsafe(`
      create or replace function public.essai_refus_purge() returns trigger language plpgsql as $f$
      begin raise exception 'essai: la base refuse cette suppression'; end $f$`);
    await q.unsafe(`
      create trigger ${nom} before delete on ${table}
      for each row when (${quand}) execute function public.essai_refus_purge()`);
  });
  try {
    return await f();
  } finally {
    await base(async (q) => {
      await q.unsafe(`drop trigger if exists ${nom} on ${table}`);
      await q.unsafe('drop function if exists public.essai_refus_purge()');
    });
  }
}

/** Un stockage dont l'effacement échoue pour les chemins qui satisfont `refuse`. */
function stockageEnPanne(refuse: (chemin: string) => boolean): Stockage {
  const reel = stockage();
  return {
    ...reel,
    lister: (b, p) => reel.lister(b, p),
    async supprimer(bucket, chemins) {
      if (chemins.some(refuse)) throw new Error('essai: le stockage refuse cet effacement');
      await reel.supprimer(bucket, chemins);
    },
  };
}

/** Attend qu'un processus de la base patiente derrière la transaction du test, de processus `pid`. */
async function attendreLeBlocage(pid: number): Promise<void> {
  const limite = Date.now() + 20_000;
  for (;;) {
    const { n } = premier(
      await base(
        (q) => q<{ n: number }[]>`
          select count(*)::int as n from pg_stat_activity a
           where ${pid}::int = any(pg_blocking_pids(a.pid))`,
      ),
    );
    if (n > 0) return;
    if (Date.now() > limite) throw new Error('aucun processus n’attend la transaction du test');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Exécute `f` pendant que la transaction du test tient `for update` l'entreprise (`f` rend un objet). */
async function avecEntrepriseTenue<T extends object>(
  entrepriseId: string,
  f: (pid: number, q: Sql) => Promise<T>,
): Promise<T> {
  let resultat: T | undefined;
  await base((q) =>
    q.begin(async (tx) => {
      await tx`select 1 from public.entreprises where id = ${entrepriseId} for update`;
      const { pid } = premier(await tx<{ pid: number }[]>`select pg_backend_pid() as pid`);
      resultat = await f(pid, tx as unknown as Sql);
    }),
  );
  return resultat as T;
}

// ---------------------------------------------------------------------------------------------
// Les comptes échus
// ---------------------------------------------------------------------------------------------

it('purger : compte échu, plus d’utilisateur, de session ni de fichier ; le voisin garde tout', async () => {
  const echue = await entrepriseGarnie();
  const voisine = await entrepriseGarnie();
  await echoir(echue);
  const avantVoisine = await etat(voisine.entrepriseId);
  const tracesVoisine = await traces(voisine);

  const bilan = await passe();
  expect(bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(echue.entrepriseId)).toEqual(await etatVide());
  expect(await traces(echue)).toEqual(SANS_TRACE);
  expect(await seConnecte(echue)).toBe(false);

  expect(await etat(voisine.entrepriseId)).toEqual(avantVoisine);
  expect(await traces(voisine)).toEqual(tracesVoisine);
  expect(await seConnecte(voisine)).toBe(true);
});

it('purger : repassée aussitôt, elle ne trouve plus rien ({ orphelins: 0, comptes: 0 })', async () => {
  const echue = await entrepriseGarnie();
  await echoir(echue, 40);
  expect((await passe()).comptes).toBe(1);
  expect(await passe()).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 0 });
});

it('purger : une demande de moins de 30 jours ou sans demande n’est jamais purgée', async () => {
  const dansLeDelai = await entrepriseGarnie();
  const sansDemande = await entrepriseGarnie();
  await echoir(dansLeDelai, 29);
  const avant = [await etat(dansLeDelai.entrepriseId), await etat(sansDemande.entrepriseId)];
  expect(await passe()).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 0 });
  expect([await etat(dansLeDelai.entrepriseId), await etat(sansDemande.entrepriseId)]).toEqual(
    avant,
  );
  expect((await traces(dansLeDelai)).utilisateur).toBe(1);
});

it('purger : un utilisateur qui est aussi membre d’une autre entreprise reste, avec cette entreprise', async () => {
  const echue = await entrepriseGarnie();
  const vivante = await entrepriseGarnie();
  // Le titulaire de l'entreprise échue est aussi membre de l'entreprise vivante.
  await base(
    (q) => q`
      insert into membres (entreprise_id, user_id, cgu_version)
      values (${vivante.entrepriseId}, ${echue.userId}, '2026-11')`,
  );
  const avantVivante = await etat(vivante.entrepriseId);
  expect(avantVivante.lignes.membres).toBe(2);
  await echoir(echue);

  const bilan = await passe();
  expect(bilan.comptes).toBe(1);
  expect(await etat(echue.entrepriseId)).toEqual(await etatVide());
  // Supprimer l'utilisateur aurait emporté son appartenance à l'entreprise vivante.
  expect((await traces(echue)).utilisateur).toBe(1);
  expect(await seConnecte(echue)).toBe(true);
  expect(await etat(vivante.entrepriseId)).toEqual(avantVivante);
  expect((await traces(vivante)).utilisateur).toBe(1);
});

it('compte/suppression : annuler après 30 jours est refusé (409 SUPPRESSION) et la passe purge tout ; à 29 jours il est accepté et la passe ne touche rien', async () => {
  const { appeler } = await import('./routes/harnais.ts');
  const tardive = await entrepriseGarnie();
  const dansLesTemps = await entrepriseGarnie();
  for (const compte of [tardive, dansLesTemps]) {
    const demande = await appeler('supprimer-compte', compte.cookie, { action: 'demander' });
    expect(demande.status).toBe(200);
  }
  await antidater(tardive.entrepriseId, 31);
  await antidater(dansLesTemps.entrepriseId, 29);
  const avantTardive = await etat(tardive.entrepriseId);
  const avantDansLesTemps = await etat(dansLesTemps.entrepriseId);
  const dateTardive = await dateDeSuppression(tardive.entrepriseId);

  // Passé le délai : refusé, avec la date de la demande ; rien ne change.
  const refus = await appeler('supprimer-compte', tardive.cookie, { action: 'annuler' });
  const corpsRefus = await refus.json();
  expect(refus.status, JSON.stringify(corpsRefus)).toBe(409);
  expect(corpsRefus.code).toBe('SUPPRESSION');
  expect((await dateDeSuppression(tardive.entrepriseId))?.getTime()).toBe(dateTardive?.getTime());
  expect(await etat(tardive.entrepriseId)).toEqual(avantTardive);

  // Dans le délai : accepté, la demande disparaît.
  const accepte = await appeler('supprimer-compte', dansLesTemps.cookie, { action: 'annuler' });
  expect(accepte.status).toBe(200);
  expect(await dateDeSuppression(dansLesTemps.entrepriseId)).toBe(null);

  // La passe purge la demande refusée, et ne touche pas à celle qui a été annulée.
  const bilan = await passe();
  expect(bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(tardive.entrepriseId)).toEqual(await etatVide());
  expect((await traces(tardive)).utilisateur).toBe(0);
  expect(await etat(dansLesTemps.entrepriseId)).toEqual(avantDansLesTemps);
  expect((await traces(dansLesTemps)).utilisateur).toBe(1);
});

it('purger : une demande retirée à la main avant l’effacement n’est pas purgée, celle qui attendait l’est', async () => {
  // La demande de `retiree`, déjà dans la liste lue au début de la passe, est retirée par SQL pendant
  // que la passe attend la ligne (tenue par le test) : l'effacement redemande l'échéance.
  const ancienne = await entrepriseGarnie();
  const retiree = await entrepriseGarnie();
  await echoir(ancienne, 40);
  await echoir(retiree, 35);
  const avant = await etat(retiree.entrepriseId);

  const { enCours } = await avecEntrepriseTenue(retiree.entrepriseId, async (pid, tx) => {
    const enCours = passe();
    enCours.catch(() => {});
    await attendreLeBlocage(pid);
    await tx`update entreprises set suppression_demandee_le = null where id = ${retiree.entrepriseId}`;
    return { enCours };
  });

  const bilan = await enCours;
  expect(bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(ancienne.entrepriseId)).toEqual(await etatVide());
  // L'autre n'a rien perdu : ni ses lignes, ni ses objets, ni son utilisateur.
  expect(await etat(retiree.entrepriseId)).toEqual(avant);
  expect((await traces(retiree)).utilisateur).toBe(1);
});

// ---------------------------------------------------------------------------------------------
// Une passe qui échoue reprend à la suivante
// ---------------------------------------------------------------------------------------------

it('purger : échec à la suppression en base, tout est resté (lignes, utilisateur, fichiers), une autre entreprise échue n’est pas bloquée, la passe suivante reprend', async () => {
  const bloquee = await entrepriseGarnie();
  const saine = await entrepriseGarnie();
  await echoir(bloquee);
  await echoir(saine);
  const avant = await etat(bloquee.entrepriseId);
  const tracesAvant = await traces(bloquee);
  const date = await dateDeSuppression(bloquee.entrepriseId);

  await avecRefus('public.entreprises', `old.id = '${bloquee.entrepriseId}'`, async () => {
    const bilan = await passe();
    expect(bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 1 });
    // Une seule transaction : le refus n'a laissé aucun état à demi, et les fichiers ne sont touchés
    // qu'après elle.
    expect(await etat(bloquee.entrepriseId)).toEqual(avant);
    expect(await traces(bloquee)).toEqual(tracesAvant);
    expect((await dateDeSuppression(bloquee.entrepriseId))?.getTime()).toBe(date?.getTime());
    // L'autre entreprise a été purgée jusqu'au bout.
    expect(await etat(saine.entrepriseId)).toEqual(await etatVide());
    expect(await traces(saine)).toEqual(SANS_TRACE);
  });

  const suite = await passe();
  expect(suite).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(bloquee.entrepriseId)).toEqual(await etatVide());
  expect(await traces(bloquee)).toEqual(SANS_TRACE);
});

it('purger : échec à la suppression de l’utilisateur, l’entreprise reste entière et la passe suivante reprend', async () => {
  const compte = await entrepriseGarnie();
  await echoir(compte);
  const avant = await etat(compte.entrepriseId);
  const tracesAvant = await traces(compte);

  await avecRefus('public.utilisateurs', `old.id = '${compte.userId}'`, async () => {
    expect(await passe()).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 1 });
    // L'entreprise est supprimée dans la même transaction que l'utilisateur : rien n'a bougé.
    expect(await etat(compte.entrepriseId)).toEqual(avant);
    expect(await traces(compte)).toEqual(tracesAvant);
  });

  expect(await passe()).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(compte.entrepriseId)).toEqual(await etatVide());
  expect(await traces(compte)).toEqual(SANS_TRACE);
});

it('purger : échec à l’effacement des fichiers après la base, le balayage de la passe suivante les retrouve', async () => {
  const compte = await entrepriseGarnie();
  await echoir(compte);
  const dossier = `${compte.entrepriseId}/`;

  const enPanne = stockageEnPanne((chemin) => chemin.startsWith(dossier));
  const bilan = await passe(new Date(), enPanne);
  // La base est faite (le compte est compté), les fichiers restent : un échec pour chaque bucket, par
  // l'effacement du compte puis par le balayage.
  expect(bilan.comptes).toBe(1);
  expect(bilan.echecs).toBeGreaterThan(0);
  const apres = await etat(compte.entrepriseId);
  expect(apres.lignes).toEqual((await etatVide()).lignes);
  expect(apres.objets).toEqual({ factures: 1, fichiers: 2 });
  expect(await traces(compte)).toEqual(SANS_TRACE);
  // La pierre tombale reste tant que les dossiers ne sont pas vides.
  expect(await pierres()).toContain(compte.entrepriseId);

  // L'entreprise n'est plus dans la liste des échues : sa pierre tombale ramène ses fichiers, même
  // tout récents.
  const suite = await passe();
  expect(suite).toEqual({ comptes: 0, orphelins: 3, suspects: 0, echecs: 0 });
  expect(await etat(compte.entrepriseId)).toEqual(await etatVide());
  expect(await pierres()).not.toContain(compte.entrepriseId);
  expect(await passe()).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 0 });
});

it('purger : une ligne tenue par une transaction fait attendre la suppression quelques secondes, pas davantage', async () => {
  const tenue = await entrepriseGarnie();
  const libre = await entrepriseGarnie();
  await echoir(tenue);
  await echoir(libre);
  const attente: { debut: number; fin: number; bilan?: Awaited<ReturnType<typeof passe>> } = {
    debut: 0,
    fin: 0,
  };
  // Le test tient l'entreprise comme le fait une relance en cours d'envoi (clé étrangère).
  await base((q) =>
    q.begin(async (tx) => {
      await tx`select 1 from public.entreprises where id = ${tenue.entrepriseId} for key share`;
      attente.debut = Date.now();
      // Sans délai du verrou, la passe attendrait ce test, qui l'attend : le garde-fou l'en sort.
      let minuteur: ReturnType<typeof setTimeout> | undefined;
      const garde = new Promise<never>((_, rejet) => {
        minuteur = setTimeout(
          () => rejet(new Error('la purge attend le verrou sans limite')),
          45_000,
        );
      });
      try {
        attente.bilan = await Promise.race([passe(), garde]);
      } finally {
        clearTimeout(minuteur);
      }
      attente.fin = Date.now();
    }),
  );
  // L'entreprise libre est purgée ; l'autre est reprise la nuit suivante.
  expect(attente.bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 1 });
  const duree = attente.fin - attente.debut;
  expect(duree, `${duree} ms`).toBeGreaterThanOrEqual(4_000);
  expect(duree, `${duree} ms`).toBeLessThan(30_000);
  expect((await etat(tenue.entrepriseId)).lignes.entreprises).toBe(1);
  expect(await etat(libre.entrepriseId)).toEqual(await etatVide());

  // La ligne rendue, la passe suivante achève.
  expect(await passe()).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(tenue.entrepriseId)).toEqual(await etatVide());
});

// ---------------------------------------------------------------------------------------------
// Les orphelins
// ---------------------------------------------------------------------------------------------

it('purger : PDF orphelin de 23 h gardé, de 25 h supprimé ; rattaché, récent ou hors de factures, il reste', async () => {
  const compte = await entrepriseGarnie();
  const dossier = compte.entrepriseId;
  const vingtTroisHeures = `${dossier}/orphelin-23-heures.pdf`;
  const vingtCinqHeures = `${dossier}/orphelin-25-heures.pdf`;
  const recent = `${dossier}/orphelin-recent.pdf`;
  await deposer('factures', vingtTroisHeures);
  await deposer('factures', vingtCinqHeures);
  await deposer('factures', recent);
  const existe = async (bucket: Bucket, chemin: string) =>
    (await stockage().lire(bucket, chemin)) !== undefined;

  // Les objets viennent d'être déposés : à 23 h d'avance ils ont 23 h, aucun n'est orphelin.
  const tot = await passe(new Date(Date.now() + heures(23)));
  expect(tot).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await existe('factures', vingtTroisHeures)).toBe(true);

  // À 25 h, tous ont 25 h. Le PDF de la facture, lui, est rattaché : il reste, comme un fichier de
  // l'utilisateur (autre bucket), quel que soit l'âge.
  const tard = await passe(new Date(Date.now() + heures(25)));
  expect(tard).toEqual({ comptes: 0, orphelins: 3, suspects: 0, echecs: 0 });
  expect(await existe('factures', vingtTroisHeures)).toBe(false);
  expect(await existe('factures', vingtCinqHeures)).toBe(false);
  expect(await existe('factures', recent)).toBe(false);
  expect(await existe('factures', compte.pdf)).toBe(true);
  expect(await existe('fichiers', compte.logo)).toBe(true);
  expect((await etat(compte.entrepriseId)).objets).toEqual({ factures: 1, fichiers: 2 });

  // Les orphelins de la passe sont partis : la suivante n'en trouve plus.
  expect(await passe(new Date(Date.now() + heures(25)))).toEqual({
    comptes: 0,
    orphelins: 0,
    suspects: 0,
    echecs: 0,
  });
});

it('purger : plus d’une centaine d’orphelins sont tous effacés, par lots', async () => {
  const compte = await creerCompte();
  const dossier = `${compte.entrepriseId}/lot`;
  const noms = Array.from({ length: 250 }, (_, i) => `${dossier}/orphelin-${i}.pdf`);
  for (let i = 0; i < noms.length; i += 25) {
    await Promise.all(noms.slice(i, i + 25).map((nom) => deposer('factures', nom)));
  }
  const bilan = await passe(new Date(Date.now() + heures(72)));
  expect(bilan).toEqual({ comptes: 0, orphelins: 250, suspects: 0, echecs: 0 });
  expect((await etat(compte.entrepriseId)).objets.factures).toBe(0);
});

it('purger : un dossier d’entreprise absente de la base mais sans pierre tombale est gardé ; avec pierre tombale il est vidé et la pierre retirée', async () => {
  const vivante = await creerCompte();
  const inconnue = crypto.randomUUID();
  const purgee = crypto.randomUUID();
  for (const dossier of [inconnue, purgee]) {
    await deposer('factures', `${dossier}/recent.pdf`);
    await deposer('fichiers', `${dossier}/logo`, PNG);
    await deposer('fichiers', `${dossier}/dossier/profond.png`, PNG);
  }
  await deposer('factures', 'simule/trace.eml');
  await deposer('fichiers', 'divers/note.txt');
  await deposer('fichiers', `${vivante.entrepriseId}/logo`, PNG);
  await base((q) => q`insert into entreprises_purgees (id) values (${purgee})`);

  // Même à 30 jours d'avance, l'inconnue n'est pas touchée (ses PDF sont de toute façon sans entreprise).
  const bilan = await passe(new Date(Date.now() + heures(30 * 24)));
  expect(bilan).toEqual({ comptes: 0, orphelins: 3, suspects: 0, echecs: 0 });
  expect(await lister('factures', `${purgee}/`)).toEqual([]);
  expect(await lister('fichiers', `${purgee}/`)).toEqual([]);
  expect(await pierres()).not.toContain(purgee);
  expect(await lister('factures', `${inconnue}/`)).toHaveLength(1);
  expect(await lister('fichiers', `${inconnue}/`)).toHaveLength(2);
  expect(await lister('factures', 'simule/')).toEqual(['simule/trace.eml']);
  expect(await lister('fichiers', 'divers/')).toEqual(['divers/note.txt']);
  expect(await lister('fichiers', `${vivante.entrepriseId}/`)).toHaveLength(1);
});

it('purger : un PDF sans facture de 25 h est effacé, de 8 jours gardé et compté (suspect), de 23 h gardé', async () => {
  const compte = await creerCompte();
  const e = compte.entrepriseId;
  const ages = new Map([
    [`${e}/a-23h.pdf`, 23],
    [`${e}/a-25h.pdf`, 25],
    [`${e}/a-8j.pdf`, 8 * 24],
  ]);
  for (const chemin of ages.keys()) await deposer('factures', chemin);
  const vieux = vieilli((chemin) => ages.get(chemin) ?? 0);

  const bilan = await passe(new Date(), vieux);
  expect(bilan).toEqual({ comptes: 0, orphelins: 1, suspects: 1, echecs: 0 });
  expect(await stockage().lire('factures', `${e}/a-25h.pdf`)).toBeUndefined();
  expect(await stockage().lire('factures', `${e}/a-23h.pdf`)).toBeDefined();
  expect(await stockage().lire('factures', `${e}/a-8j.pdf`)).toBeDefined();
  // Le suspect reste compté à chaque passe, jamais effacé.
  expect(await passe(new Date(), vieux)).toEqual({
    comptes: 0,
    orphelins: 0,
    suspects: 1,
    echecs: 0,
  });
});

it('purger : sans aucune entreprise en base, rien n’est effacé dans aucun bucket et la passe est un échec', async () => {
  const vide = await baseDeTest();
  const dossier = crypto.randomUUID();
  await deposer('factures', `${dossier}/vieux.pdf`);
  await deposer('fichiers', `${dossier}/logo`, PNG);
  await deposer('fichiers', `${dossier}/dossier/profond.png`, PNG);
  // Une base vide qui porte pourtant la pierre tombale du dossier : sans entreprise, rien n'est jugé.
  await systeme(vide, (q) => q`insert into entreprises_purgees (id) values (${dossier})`);

  const bilan = await purger(
    { sql: vide, stockage: stockage() },
    new Date(Date.now() + heures(72)),
  );
  expect(bilan).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 1 });
  expect(await lister('factures', `${dossier}/`)).toHaveLength(1);
  expect(await lister('fichiers', `${dossier}/`)).toHaveLength(2);

  // La commande sort en erreur de même, et n'efface rien.
  const ko = lancerCommande(urlDe(vide));
  expect(ko.status, ko.stderr).toBe(1);
  expect(JSON.parse(ko.stdout.trim())).toEqual({
    comptes: 0,
    orphelins: 0,
    suspects: 0,
    echecs: 1,
  });
  expect(await lister('factures', `${dossier}/`)).toHaveLength(1);
});

it('purger ciblée (--entreprise) : seule cette entreprise échue est purgée ; une autre échue, un orphelin et une limite restent', async () => {
  const cible = await entrepriseGarnie();
  const autre = await entrepriseGarnie();
  await echoir(cible);
  await echoir(autre);
  const orphelin = `${autre.entrepriseId}/orphelin-cible.pdf`;
  await deposer('factures', orphelin);
  const maintenant = new Date(Date.now() + heures(25));
  const cle = `${nouvelleIp()}|/serveur/auth/sign-in/email`;
  await systeme(
    sql(),
    (q) => q`
      insert into limites_debit (cle, compte, derniere_requete)
      values (${cle}, 1, ${maintenant.getTime() - heures(30)})`,
  );
  const avantAutre = await etat(autre.entrepriseId);

  const bilan = await purger({ sql: sql(), stockage: stockage() }, maintenant, {
    entreprise: cible.entrepriseId,
  });
  expect(bilan).toEqual({ comptes: 1, orphelins: 0, suspects: 0, echecs: 0 });
  expect(await etat(cible.entrepriseId)).toEqual(await etatVide());
  expect(await traces(cible)).toEqual(SANS_TRACE);
  expect(await etat(autre.entrepriseId)).toEqual(avantAutre);
  expect(await dateDeSuppression(autre.entrepriseId)).toBeInstanceOf(Date);
  expect(await stockage().lire('factures', orphelin)).toBeDefined();
  const limites = await systeme(
    sql(),
    (q) => q<{ n: number }[]>`select count(*)::int as n from limites_debit where cle = ${cle}`,
  );
  expect(premier(limites).n).toBe(1);

  // La commande refuse un identifiant illisible, sans rien faire.
  const racine = fileURLToPath(new URL('..', import.meta.url));
  const refus = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      'src/purger-cli.ts',
      '--entreprise',
      'pas-un-id',
    ],
    { cwd: racine, encoding: 'utf8', env: { PATH: process.env.PATH } },
  );
  expect(refus.status).toBe(2);
  expect(refus.stdout).toBe('');

  // Une passe complète reprend l'autre.
  await purger({ sql: sql(), stockage: stockage() }, maintenant);
  expect(await etat(autre.entrepriseId)).toEqual(await etatVide());
});

it('purger ciblée (--entreprise) : une entreprise vivante, sans demande ou dans son délai de grâce, n’est pas touchée', async () => {
  const vivante = await entrepriseGarnie();
  const enGrace = await entrepriseGarnie();
  await antidater(enGrace.entrepriseId, 29);
  const avant = {
    vivante: { etat: await etat(vivante.entrepriseId), traces: await traces(vivante) },
    enGrace: { etat: await etat(enGrace.entrepriseId), traces: await traces(enGrace) },
  };
  expect(avant.vivante.etat.objets.factures).toBeGreaterThan(0);

  for (const compte of [vivante, enGrace]) {
    const bilan = await purger({ sql: sql(), stockage: stockage() }, new Date(), {
      entreprise: compte.entrepriseId,
    });
    expect(bilan).toEqual({ comptes: 0, orphelins: 0, suspects: 0, echecs: 0 });
  }
  expect(await etat(vivante.entrepriseId)).toEqual(avant.vivante.etat);
  expect(await traces(vivante)).toEqual(avant.vivante.traces);
  expect(await dateDeSuppression(vivante.entrepriseId)).toBeNull();
  expect(await etat(enGrace.entrepriseId)).toEqual(avant.enGrace.etat);
  expect(await traces(enGrace)).toEqual(avant.enGrace.traces);
  expect(await seConnecte(vivante)).toBe(true);
});

it('purger : une limite de débit de plus d’un jour est effacée (elle ne garde que l’adresse IP), une plus récente reste', async () => {
  const maintenant = new Date(Date.now() + heures(72));
  const ip = nouvelleIp();
  const vieille = `${ip}|/serveur/auth/sign-in/email`;
  const recente = `${ip}|/serveur/auth/sign-up/email`;
  await systeme(
    sql(),
    (q) => q`
      insert into limites_debit (cle, compte, derniere_requete) values
        (${vieille}, 1, ${maintenant.getTime() - heures(25)}),
        (${recente}, 1, ${maintenant.getTime() - heures(23)})`,
  );

  const bilan = await passe(maintenant);
  expect(bilan.echecs).toBe(0);
  const restantes = await systeme(
    sql(),
    (q) => q<{ cle: string }[]>`
      select cle from limites_debit where cle = any(${[vieille, recente]}::text[])`,
  );
  expect(restantes.map((l) => l.cle)).toEqual([recente]);
});

it('purger : les limites de l’API de plus de deux jours sont effacées, une plus récente reste', async () => {
  const entreprise = await entrepriseGarnie();
  const maintenant = new Date(Date.now() + heures(72));
  const [cle] = await systeme(
    sql(),
    (q) => q<{ id: string }[]>`
      insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
      values (${entreprise.entrepriseId}, 'purge', 'live', 'fx_live_purg',
              ${Buffer.from(crypto.getRandomValues(new Uint8Array(32)))}, ${entreprise.userId})
      returning id`,
  );
  const id = cle?.id as string;
  await systeme(
    sql(),
    (q) => q`
      insert into limites_api (cle_id, fenetre, debut, nombre) values
        (${id}, 'minute', ${new Date(maintenant.getTime() - heures(49))}, 5),
        (${id}, 'minute', ${new Date(maintenant.getTime() - heures(47))}, 5)`,
  );

  const bilan = await passe(maintenant);
  expect(bilan.echecs).toBe(0);
  const restantes = await systeme(
    sql(),
    (q) => q<{ debut: Date }[]>`select debut from limites_api where cle_id = ${id}`,
  );
  expect(restantes).toHaveLength(1);
  expect(premier(restantes).debut.getTime()).toBeGreaterThan(maintenant.getTime() - heures(48));
});

/** Une session et une vérification de `compte`, expirées (`expiree`) ou encore valables ; leurs ids. */
async function sessionEtVerification(
  userId: string,
  expiree: boolean,
): Promise<{ session: string; verification: string }> {
  const expire = expiree ? '-1 minute' : '1 day';
  const s = await systeme(
    sql(),
    (q) => q<{ id: string }[]>`
      insert into sessions (utilisateur_id, jeton, expire_le)
      values (${userId}, ${crypto.randomUUID()}, now() + ${expire}::interval) returning id`,
  );
  const v = await systeme(
    sql(),
    (q) => q<{ id: string }[]>`
      insert into verifications (identifiant, valeur, expire_le)
      values (${`reset-password:${crypto.randomUUID()}`}, ${userId}, now() + ${expire}::interval)
      returning id`,
  );
  return { session: premier(s).id, verification: premier(v).id };
}

async function restantes(ids: { session: string; verification: string }[]) {
  const sessions = await systeme(
    sql(),
    (q) => q<{ id: string }[]>`
      select id from sessions where id = any(${ids.map((i) => i.session)}::uuid[])`,
  );
  const verifications = await systeme(
    sql(),
    (q) => q<{ id: string }[]>`
      select id from verifications where id = any(${ids.map((i) => i.verification)}::uuid[])`,
  );
  return {
    sessions: sessions.map((l) => l.id).sort(),
    verifications: verifications.map((l) => l.id).sort(),
  };
}

it('purger : les sessions et vérifications expirées sont effacées, les valables restent', async () => {
  const compte = await creerCompte();
  const expirees = await sessionEtVerification(compte.userId, true);
  const valables = await sessionEtVerification(compte.userId, false);

  const bilan = await passe();
  expect(bilan.echecs).toBe(0);
  expect(await restantes([expirees, valables])).toEqual({
    sessions: [valables.session],
    verifications: [valables.verification],
  });
  expect(await seConnecte(compte)).toBe(true);
});

it('purger ciblée (--entreprise) : les sessions et vérifications expirées restent', async () => {
  const cible = await entrepriseGarnie();
  await echoir(cible);
  const temoin = await creerCompte();
  const expirees = await sessionEtVerification(temoin.userId, true);

  const bilan = await purger({ sql: sql(), stockage: stockage() }, new Date(), {
    entreprise: cible.entrepriseId,
  });
  expect(bilan.comptes).toBe(1);
  expect(await restantes([expirees])).toEqual({
    sessions: [expirees.session],
    verifications: [expirees.verification],
  });
});

// ---------------------------------------------------------------------------------------------
// La commande
// ---------------------------------------------------------------------------------------------

/** Lance `purger-cli.ts` comme la tâche planifiée : l'environnement du serveur, rien d'autre. */
function lancerCommande(databaseUrl: string) {
  const racine = fileURLToPath(new URL('..', import.meta.url));
  return spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', 'src/purger-cli.ts'],
    {
      cwd: racine,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: databaseUrl,
        FACTURX_ORIGINE: configDeTest.facturxOrigine,
        FACTURX_SECRET_AUTH: configDeTest.facturxSecretAuth,
        S3_ENDPOINT: configDeTest.s3Endpoint,
        S3_REGION: configDeTest.s3Region,
        S3_CLE: configDeTest.s3Cle,
        S3_SECRET: configDeTest.s3Secret,
        S3_BUCKET_FACTURES: configDeTest.s3BucketFactures,
        S3_BUCKET_FICHIERS: configDeTest.s3BucketFichiers,
        BREVO_API_KEY: configDeTest.brevoApiKey,
        COMPTE_EXPEDITEUR: configDeTest.compteExpediteur,
        RELANCES_EXPEDITEUR: configDeTest.relancesExpediteur,
      },
    },
  );
}

it('purger-cli : une ligne JSON de bilan, code 0 ; une base injoignable, code 1 sans secret ni adresse', async () => {
  const compte = await creerCompte();
  await echoir(compte);

  const ok = lancerCommande(urlDe(sql()));
  expect(ok.status, ok.stderr).toBe(0);
  const lignes = ok.stdout.trim().split('\n');
  expect(lignes).toHaveLength(1);
  expect(JSON.parse(lignes[0] as string)).toMatchObject({ comptes: 1, echecs: 0 });
  expect((await traces(compte)).utilisateur).toBe(0);

  const ko = lancerCommande('postgres://facturx_serveur:secret-a-ne-pas-fuir@127.0.0.1:1/absente');
  expect(ko.status).toBe(1);
  const sortie = `${ko.stdout}${ko.stderr}`;
  const bilanKo = JSON.parse(ko.stdout.trim().split('\n')[0] as string);
  expect(bilanKo).toMatchObject({ comptes: 0, orphelins: 0 });
  expect(bilanKo.echecs).toBeGreaterThan(0);
  expect(sortie).not.toContain('secret-a-ne-pas-fuir');
  expect(sortie).not.toContain(compte.email);
});
