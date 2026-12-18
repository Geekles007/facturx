/**
 * La lecture de l'activité de l'éditeur (`lireActivite`) contre la pile locale. Chaque fichier de test a
 * sa base : les assertions portent pourtant sur des écarts ou sur les entreprises créées par le test.
 * `maintenant` est passé en paramètre, loin de l'heure réelle.
 */
import { randomUUID } from 'node:crypto';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lireActivite } from '../../src/operateur/activite.ts';
import { ADMIN, baseDeTest, creerUtilisateur, detruireBases, urlDe } from '../aide.ts';

const MAINTENANT = new Date('2027-01-01T10:00:00Z');

let sql: Sql;
let direct: Sql;

beforeAll(async () => {
  sql = await baseDeTest();
  const nom = new URL(urlDe(sql)).pathname.slice(1);
  direct = postgres(`${ADMIN}/${nom}`, { max: 1, onnotice: () => {} });
}, 60_000);

afterAll(async () => {
  await direct.end({ timeout: 5 });
  await detruireBases();
}, 30_000);

interface Compte {
  userId: string;
  entrepriseId: string;
}

/** Un compte et son entreprise (créée par le déclencheur d'inscription), nommée `nom`. */
async function creerCompte(nom: string, cree = '2027-01-01T08:00:00Z'): Promise<Compte> {
  const userId = await creerUtilisateur(sql, `${randomUUID()}@exemple.fr`);
  const [m] = await direct`select entreprise_id from membres where user_id = ${userId}`;
  const entrepriseId = m?.entreprise_id as string;
  await direct`
    update entreprises set profil = jsonb_set(profil, '{seller,name}', to_jsonb(${nom}::text))
     where id = ${entrepriseId}`;
  await direct`update utilisateurs set cree_le = ${cree}::timestamptz where id = ${userId}`;
  return { userId, entrepriseId };
}

async function facture(c: Compte, emiseLe: string, origine = 'emise'): Promise<void> {
  const id = randomUUID();
  await direct`
    insert into factures (id, entreprise_id, numero, type_code, date_emission, client_nom, devise,
                          ht, ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                          origine, emise_le, emise_par)
    values (${id}, ${c.entrepriseId}, ${`F-${id.slice(0, 8)}`}, '380', '2027-01-01', 'Client', 'EUR',
            100, 120, 120, '{}', '{}', '{}', ${`${c.entrepriseId}/${id}.pdf`}, '0',
            ${origine}, ${emiseLe}::timestamptz, ${c.userId})`;
}

async function abonnement(
  c: Compte,
  offre: string,
  statut: string,
  modifie: string,
): Promise<void> {
  await direct`
    insert into abonnements (entreprise_id, offre, statut, periode_debut, periode_fin,
                             fournisseur_abonnement_id, modifie_le)
    values (${c.entrepriseId}, ${offre}, ${statut}, '2026-12-01', '2027-01-01',
            ${randomUUID()}, ${modifie}::timestamptz)`;
}

const lire = (maintenant = MAINTENANT) => lireActivite(sql, maintenant);

describe('lireActivite', () => {
  it("compte les factures du jour, de la semaine et du mois à l'heure de Paris", async () => {
    const avant = await lire();
    const c = await creerCompte('Atelier Paris');
    // 23 h 30 UTC le 31 décembre : 00 h 30 le 1er janvier à Paris.
    await facture(c, '2026-12-31T23:30:00Z');
    // 22 h 30 UTC : 23 h 30 le 31 décembre à Paris, hors du jour et du mois de janvier.
    await facture(c, '2026-12-31T22:30:00Z');
    await facture(c, '2026-12-31T22:30:00Z', 'api');
    const apres = await lire();
    const delta = (p: 'jour' | 'semaine' | 'mois', k: 'factures' | 'facturesApi') =>
      apres.periodes[p][k] - avant.periodes[p][k];
    expect([delta('jour', 'factures'), delta('jour', 'facturesApi')]).toEqual([1, 0]);
    expect([delta('mois', 'factures'), delta('mois', 'facturesApi')]).toEqual([1, 0]);
    expect([delta('semaine', 'factures'), delta('semaine', 'facturesApi')]).toEqual([3, 1]);
    expect(apres.genereLe).toBe('2027-01-01T10:00:00.000Z');
  });

  it('compte les comptes et les clés par période', async () => {
    const avant = await lire();
    const c = await creerCompte('Clés Paris', '2026-12-31T23:30:00Z');
    await direct`
      insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par, cree_le)
      values (${c.entrepriseId}, 'k', 'live', 'fx_live_abcd', ${Buffer.from(randomUUID())},
              ${c.userId}, '2027-01-01T08:00:00Z')`;
    const apres = await lire();
    expect(apres.periodes.jour.comptes - avant.periodes.jour.comptes).toBe(1);
    expect(apres.periodes.jour.cles - avant.periodes.jour.cles).toBe(1);
    expect(apres.periodes.mois.cles - avant.periodes.mois.cles).toBe(1);
  });

  it('validations par mois seulement', async () => {
    const avant = await lire();
    const c = await creerCompte('Validations');
    await direct`
      insert into compteurs_validations (entreprise_id, periode_debut, nombre)
      values (${c.entrepriseId}, '2027-01-01', 7), (${c.entrepriseId}, '2026-12-01', 100)`;
    const apres = await lire();
    expect(apres.periodes.jour.validations).toBeNull();
    expect(apres.periodes.semaine.validations).toBeNull();
    expect((apres.periodes.mois.validations ?? 0) - (avant.periodes.mois.validations ?? 0)).toBe(7);
  });

  it('abonnements et alertes', async () => {
    const avant = await lire();
    const a = await creerCompte('Alerte Pro');
    const b = await creerCompte('Alerte Starter');
    const c = await creerCompte('Alerte Business');
    const d = await creerCompte('Alerte Suppression');
    await abonnement(a, 'pro', 'actif', '2027-01-01T06:00:00Z');
    await abonnement(b, 'starter', 'en_retard', '2027-01-01T07:00:00Z');
    await abonnement(c, 'business', 'suspendu', '2027-01-01T08:00:00Z');
    await direct`
      update entreprises set suppression_demandee_le = '2027-01-01T09:00:00Z' where id = ${d.entrepriseId}`;
    const apres = await lire();
    expect(apres.abonnements.pro - avant.abonnements.pro).toBe(1);
    expect(apres.abonnements.starter - avant.abonnements.starter).toBe(1);
    expect(apres.abonnements.business - avant.abonnements.business).toBe(0);
    expect(apres.abonnements.enRetard - avant.abonnements.enRetard).toBe(2);
    const mes = apres.alertes.filter((x) => x.entreprise.startsWith('Alerte '));
    expect(mes).toEqual([
      { type: 'suppression', entreprise: 'Alerte Suppression', depuis: '2027-01-01T09:00:00.000Z' },
      { type: 'suspendu', entreprise: 'Alerte Business', depuis: '2027-01-01T08:00:00.000Z' },
      { type: 'en_retard', entreprise: 'Alerte Starter', depuis: '2027-01-01T07:00:00.000Z' },
    ]);
  });

  it('fil regroupé, trié et borné', async () => {
    const c = await creerCompte('Atelier Test', '2027-01-01T05:00:00Z');
    await facture(c, '2027-01-01T09:05:00Z', 'api');
    await facture(c, '2027-01-01T09:20:00Z', 'api');
    await facture(c, '2027-01-01T09:40:00Z', 'api');
    await facture(c, '2027-01-01T09:41:00Z', 'importee');
    await facture(c, '2027-01-01T08:10:00Z', 'emise');
    await abonnement(c, 'pro', 'actif', '2027-01-01T07:00:00Z');
    await direct`
      insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par, cree_le, revoquee_le)
      values (${c.entrepriseId}, 'k', 'test', 'fx_test_abcd', ${Buffer.from(randomUUID())},
              ${c.userId}, '2027-01-01T06:00:00Z', '2027-01-01T06:30:00Z')`;
    // Hors fenêtre : 31 jours avant maintenant.
    await facture(c, '2026-11-30T09:00:00Z', 'api');
    const { fil } = await lire();
    const miens = fil.filter((e) => e.texte.includes('Atelier Test') || e.type === 'compte');
    const textes = miens.filter((e) => e.texte !== 'compte créé (en)').map((e) => e.texte);
    expect(textes).toEqual(
      expect.arrayContaining([
        "3 factures par l'API — Atelier Test",
        '1 facture importée — Atelier Test',
        '1 facture par le Studio — Atelier Test',
        'abonnement Pro actif — Atelier Test',
        'clé d’API révoquée — Atelier Test',
        'clé d’API créée (test) — Atelier Test',
      ]),
    );
    expect(textes.filter((t) => t.includes("par l'API"))).toHaveLength(1);
    const instants = fil.map((e) => e.le);
    expect(instants).toEqual([...instants].sort().reverse());
    expect(fil.length).toBeLessThanOrEqual(50);
    expect(fil.every((e) => e.le >= '2026-12-02T10:00:00.000Z')).toBe(true);
    expect(fil.every((e) => !e.texte.includes('@'))).toBe(true);
  });

  it('un compte sans langue ou en anglais, dans le fil', async () => {
    const c = await creerCompte('Langues', '2027-01-01T09:50:00Z');
    await direct`update utilisateurs set langue = 'en' where id = ${c.userId}`;
    const sans = await creerCompte('Sans langue', '2027-01-01T09:51:00Z');
    expect(sans.userId).toBeTruthy();
    const { fil } = await lire();
    const comptes = fil.filter((e) => e.type === 'compte').map((e) => e.texte);
    expect(comptes).toContain('compte créé (en)');
    expect(comptes).toContain('compte créé');
  });

  it('nom de repli', async () => {
    const c = await creerCompte('');
    await facture(c, '2027-01-01T09:55:00Z', 'api');
    const { fil } = await lire();
    expect(fil.map((e) => e.texte)).toContain("1 facture par l'API — Entreprise sans nom");
  });

  it('le fil compte 50 éléments au plus', async () => {
    const c = await creerCompte('Beaucoup');
    for (let h = 0; h < 60; h++) {
      await facture(c, new Date(Date.UTC(2026, 11, 20) + h * 3_600_000).toISOString(), 'api');
    }
    for (let k = 0; k < 60; k++) await creerCompte(`Foule ${k}`, '2027-01-01T09:00:00Z');
    expect((await lire()).fil).toHaveLength(50);
  });
});
