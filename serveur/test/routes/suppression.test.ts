/**
 * La route `compte/suppression` (spec § 12) et le refus d'émettre, d'importer et de relancer pendant le
 * délai de grâce, contre la pile locale. Ces tests viennent de `purge.test.ts` des Edge Functions
 * (`supprimer-compte` et « le refus pendant le délai ») ; ceux de la purge elle-même restent à la
 * tâche 8. Chaque test crée ses comptes ; la base est celle du fichier, aucune demande ne survit donc
 * au fichier.
 */
import type { Invoice } from 'facturx-sdk';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import {
  apparenceDeTest,
  appeler,
  appelerTexte,
  arreter,
  base,
  brouillonDeTest,
  creerCompte,
  decaler,
  demarrer,
  factureDeTest,
  lister,
  pdfFactureX,
  stockage,
} from './harnais.ts';
import { premier } from './outils.ts';

beforeAll(() => demarrer());
afterAll(arreter);

type Compte = Awaited<ReturnType<typeof creerCompte>>;
// biome-ignore lint/suspicious/noExplicitAny: corps de réponse JSON, lu champ par champ par les assertions
type Corps = Record<string, any>;

const aujourdhui = (): string => aujourdhuiParis(new Date());

/** Appelle `compte/suppression` comme le Studio. */
async function supprimerCompte(
  compte: Compte,
  action: unknown,
  supplement: Record<string, unknown> = {},
): Promise<{ status: number; corps: Corps }> {
  const reponse = await appeler('supprimer-compte', compte.cookie, { action, ...supplement });
  return { status: reponse.status, corps: await reponse.json() };
}

/** `suppression_demandee_le` de l'entreprise (`undefined` : l'entreprise n'existe plus). */
function dateDeSuppression(entrepriseId: string): Promise<Date | null | undefined> {
  return base(async (sql) => {
    const ligne = premier(
      await sql<{ d: Date | null }[]>`
      select suppression_demandee_le as d from entreprises where id = ${entrepriseId}`,
    );
    return ligne?.d;
  });
}

/** Antidate la demande de suppression de l'entreprise de `jours` jours. */
async function antidater(entrepriseId: string, jours: number): Promise<void> {
  await base(
    (sql) => sql`
      update entreprises set suppression_demandee_le = now() - make_interval(days => ${jours})
       where id = ${entrepriseId}`,
  );
}

it('compte/suppression : demander pose la date, une seconde demande ne la repousse pas, annuler l’efface', async () => {
  const compte = await creerCompte();
  const voisin = await creerCompte();
  expect(await dateDeSuppression(compte.entrepriseId)).toEqual(null);

  const premiere = await supprimerCompte(compte, 'demander');
  expect(premiere.status, JSON.stringify(premiere.corps)).toEqual(200);
  expect(Object.keys(premiere.corps)).toEqual(['suppressionDemandeeLe']);
  const posee = await dateDeSuppression(compte.entrepriseId);
  expect(posee).toBeDefined();
  expect(new Date(premiere.corps.suppressionDemandeeLe).getTime()).toEqual(posee?.getTime());
  expect(
    Date.now() - (posee as Date).getTime() < 60_000 &&
      (posee as Date).getTime() <= Date.now() + 1_000,
  ).toBeTruthy();

  // Antidatée de cinq jours, la demande reste à sa date : le délai ne se repousse pas.
  await antidater(compte.entrepriseId, 5);
  const ancienne = (await dateDeSuppression(compte.entrepriseId)) as Date;
  expect(ancienne).toBeDefined();
  const encore = await supprimerCompte(compte, 'demander');
  expect(encore.status).toEqual(200);
  expect(new Date(encore.corps.suppressionDemandeeLe).getTime()).toEqual(ancienne.getTime());
  expect((await dateDeSuppression(compte.entrepriseId))?.getTime()).toEqual(ancienne.getTime());

  // Annuler remet la date à nul, et se répète sans erreur.
  for (let i = 0; i < 2; i++) {
    const annulee = await supprimerCompte(compte, 'annuler');
    expect(annulee.status).toEqual(200);
    expect(annulee.corps).toEqual({ suppressionDemandeeLe: null });
    expect(await dateDeSuppression(compte.entrepriseId)).toEqual(null);
  }
  // L'entreprise voisine n'a jamais été touchée.
  expect(await dateDeSuppression(voisin.entrepriseId)).toEqual(null);
});

it('compte/suppression : la demande vaut pour l’entreprise du jeton, pas pour une autre', async () => {
  const compte = await creerCompte();
  const voisin = await creerCompte();
  // Une entreprise lue dans le corps ne compte pas : seule celle du compte est visée.
  const reponse = await supprimerCompte(compte, 'demander', { entrepriseId: voisin.entrepriseId });
  expect(reponse.status).toEqual(200);
  expect(await dateDeSuppression(compte.entrepriseId)).toBeDefined();
  expect(await dateDeSuppression(compte.entrepriseId)).not.toEqual(null);
  expect(await dateDeSuppression(voisin.entrepriseId)).toEqual(null);
});

it('compte/suppression : corps invalide 422 ANOMALIES, sans session 401 SESSION, rien n’est changé', async () => {
  const compte = await creerCompte();
  for (const corps of [{}, { action: 'supprimer' }, { action: 1 }, { action: null }, []]) {
    const reponse = await appeler('supprimer-compte', compte.cookie, corps);
    const lu: Corps = await reponse.json();
    expect(reponse.status, JSON.stringify(corps)).toEqual(422);
    expect(lu.code).toEqual('ANOMALIES');
    expect(lu.details[0].code).toEqual('CORPS');
  }
  const pasDuJson = await appelerTexte('supprimer-compte', compte.cookie, 'pas du json');
  expect(pasDuJson.status).toEqual(422);
  await pasDuJson.body?.cancel();
  expect(await dateDeSuppression(compte.entrepriseId)).toEqual(null);

  const temoin = compte.cookie.replace(/=[^;]*/, (v) => `${v.slice(0, -4)}AAAA`);
  for (const cookie of ['', temoin]) {
    const reponse = await appeler('supprimer-compte', cookie, { action: 'demander' });
    expect(reponse.status).toEqual(401);
    expect(((await reponse.json()) as Corps).code).toEqual('SESSION');
  }
  expect(await dateDeSuppression(compte.entrepriseId)).toEqual(null);
});

it('compte/suppression : annuler refuse la limite des 30 jours, ni avant ni après, et sans demande il répond null', async () => {
  const compte = await creerCompte();
  // Sans demande : rien à annuler, la réponse est la même.
  const sansDemande = await supprimerCompte(compte, 'annuler');
  expect(sansDemande.status).toEqual(200);
  expect(sansDemande.corps).toEqual({ suppressionDemandeeLe: null });

  await supprimerCompte(compte, 'demander');
  // Une heure avant la limite : annulable. Une heure après : non.
  await base(
    (sql) => sql`
      update entreprises set suppression_demandee_le = now() - interval '30 days' + interval '1 hour'
       where id = ${compte.entrepriseId}`,
  );
  const avant = await supprimerCompte(compte, 'annuler');
  expect(avant.status, JSON.stringify(avant.corps)).toEqual(200);
  await supprimerCompte(compte, 'demander');
  await base(
    (sql) => sql`
      update entreprises set suppression_demandee_le = now() - interval '30 days' - interval '1 hour'
       where id = ${compte.entrepriseId}`,
  );
  const apres = await supprimerCompte(compte, 'annuler');
  expect(apres.status, JSON.stringify(apres.corps)).toEqual(409);
  expect(apres.corps.code).toEqual('SUPPRESSION');
  expect(typeof apres.corps.details.suppressionDemandeeLe).toEqual('string');
  expect(await dateDeSuppression(compte.entrepriseId)).not.toEqual(null);
});

/** Le refus 403 `SUPPRESSION`, ou échoue. */
function estRefuse(status: number, corps: Corps): void {
  expect(status, JSON.stringify(corps)).toEqual(403);
  expect(corps.code).toEqual('SUPPRESSION');
  expect(corps.message).toMatch(/suppression du compte/);
}

/** Le nombre de lignes de `table` pour l'entreprise. */
function lignes(table: 'factures' | 'brouillons' | 'relances', entrepriseId: string) {
  return base(async (sql) => {
    const { n } = premier(
      await sql.unsafe<{ n: number }[]>(
        `select count(*)::int as n from public.${table} where entreprise_id = $1`,
        [entrepriseId],
      ),
    );
    return n;
  });
}

it('emettre : refusé pendant le délai (403 SUPPRESSION), rien n’est consommé ; après annuler, il émet', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  const emettre = async () => {
    const reponse = await appeler('emettre', compte.cookie, {
      brouillonId: brouillon.id,
      version: brouillon.version,
      invoice: factureDeTest(),
      appearance: apparenceDeTest(),
    });
    return { status: reponse.status, corps: (await reponse.json()) as Corps };
  };
  const prochain = () =>
    base(async (sql) => {
      const n = premier(
        await sql<{ prochain: number }[]>`
        select prochain from numerotation where entreprise_id = ${compte.entrepriseId}`,
      );
      return n?.prochain;
    });

  expect((await supprimerCompte(compte, 'demander')).status).toEqual(200);
  const { status, corps } = await emettre();
  estRefuse(status, corps);
  // Aucun numéro consommé, ni facture, ni PDF ; le brouillon est intact.
  expect(await prochain()).toEqual(1);
  expect(await lignes('factures', compte.entrepriseId)).toEqual(0);
  expect(await lister('factures', `${compte.entrepriseId}/`)).toEqual([]);
  expect(await lignes('brouillons', compte.entrepriseId)).toEqual(1);

  expect((await supprimerCompte(compte, 'annuler')).status).toEqual(200);
  const apres = await emettre();
  expect(apres.status, JSON.stringify(apres.corps)).toEqual(201);
  expect(await prochain()).toEqual(2);
});

it('importer : refusé pendant le délai (403 SUPPRESSION), rien n’est importé ; après annuler, il importe', async () => {
  const compte = await creerCompte();
  const numero = `LOCAL-${crypto.randomUUID().slice(0, 8)}`;
  const facture: Invoice = {
    ...factureDeTest(1, '2025-03-14'),
    id: numero,
    remittanceInformation: numero,
  };
  const pdf = await pdfFactureX(facture);
  const importer = async () => {
    const reponse = await appeler('importer', compte.cookie, {
      form: { id: numero },
      appearance: apparenceDeTest(),
      pdf,
    });
    return { status: reponse.status, corps: (await reponse.json()) as Corps };
  };

  expect((await supprimerCompte(compte, 'demander')).status).toEqual(200);
  const { status, corps } = await importer();
  estRefuse(status, corps);
  expect(await lignes('factures', compte.entrepriseId)).toEqual(0);
  expect(await lister('factures', `${compte.entrepriseId}/`)).toEqual([]);

  expect((await supprimerCompte(compte, 'annuler')).status).toEqual(200);
  const apres = await importer();
  expect(apres.status, JSON.stringify(apres.corps)).toEqual(201);
  expect(apres.corps.numero).toEqual(numero);
});

it('relancer : refusé pendant le délai (403 SUPPRESSION), rien ne part ; après annuler, il relance', async () => {
  const compte = await creerCompte();
  const e = compte.entrepriseId;
  const factureId = crypto.randomUUID();
  const pdf = `${e}/${factureId}.pdf`;
  // Une facture en retard avec son PDF, une relance d'il y a dix jours, le SIREN du vendeur.
  await base(async (sql) => {
    await sql`
      update entreprises
         set profil = jsonb_set(
               jsonb_set(profil, '{seller,siren}', to_jsonb(${'443061841'}::text)),
               '{seller,name}', to_jsonb(${'Atelier Exemple SAS'}::text))
       where id = ${e}`;
    await sql`
      insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
                            client_nom, devise, ht, ttc, net_a_payer, invoice, form, appearance,
                            pdf_chemin, sdk_version, origine, emise_par)
      values (${factureId}, ${e}, ${`F-${factureId.slice(0, 8)}`}, '380',
              ${decaler(aujourdhui(), -60)}::date, ${decaler(aujourdhui(), -10)}::date,
              'Client Démo SARL', 'EUR', 100000, 120000, 120000, '{}', '{}', '{}', ${pdf}, '0',
              'emise', ${compte.userId})`;
    await sql`
      insert into relances (entreprise_id, facture_id, niveau, envoyee_le, destinataire, objet, corps,
                            message_id, etat)
      values (${e}, ${factureId}, 1, now() - interval '10 days', 'compta@client-demo.fr', 'o', 'c',
              'consigne', 'envoyee')`;
  });
  await stockage().deposer(
    'factures',
    pdf,
    new TextEncoder().encode('%PDF-1.7\n%%EOF\n'),
    'application/pdf',
    { remplacer: true },
  );
  const relancer = async () => {
    const reponse = await appeler('relancer', compte.cookie, {
      factureId,
      destinataire: 'compta@client-demo.fr',
      objet: 'Relance',
      corps: 'Bonjour, la facture est en retard.',
    });
    return { status: reponse.status, corps: (await reponse.json()) as Corps };
  };

  expect((await supprimerCompte(compte, 'demander')).status).toEqual(200);
  const { status, corps } = await relancer();
  estRefuse(status, corps);
  // Pas de nouvelle ligne : la relance d'il y a dix jours est la seule.
  expect(await lignes('relances', e)).toEqual(1);

  expect((await supprimerCompte(compte, 'annuler')).status).toEqual(200);
  const apres = await relancer();
  expect(apres.status, JSON.stringify(apres.corps)).toEqual(201);
  expect(apres.corps.niveau).toEqual(2);
  expect(await lignes('relances', e)).toEqual(2);
});
