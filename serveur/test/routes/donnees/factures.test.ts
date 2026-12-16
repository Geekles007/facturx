/**
 * Les factures (lecture, PDF), le suivi, le tableau de bord, les paiements, les relances et l'export :
 * aller-retour, règles de la base, et isolation de deux entreprises, dont « facture d'une autre
 * entreprise : 404 » au même corps qu'un UUID inexistant.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aujourdhuiParis } from '../../../src/commun/dates.ts';
import { arreter, base, decaler, demarrer, stockage } from '../harnais.ts';
import { brut, deuxComptes, ecrireFacture, ecrireRelance, lire, lu, requete } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

const PDF = new TextEncoder().encode('%PDF-1.4 essai');
const aujourdhui = () => aujourdhuiParis(new Date());
const FACTURES = '/serveur/donnees/factures';

describe('factures', () => {
  it('liste et lit ses factures, toutes les colonnes ou celles que l’on demande', async () => {
    const [a] = await deuxComptes();
    const f1 = await ecrireFacture(a, { numero: 'F-A1', emission: '2026-01-10' });
    const brouillon = randomUUID();
    const f2 = await ecrireFacture(a, { numero: 'F-A2', emission: '2026-01-11', brouillon });

    const liste = await lu(await lire(a, FACTURES));
    expect(liste.statut).toEqual(200);
    expect(liste.corps.lignes.map((l: { id: string }) => l.id)).toEqual([f1, f2]);
    expect(Object.keys(liste.corps.lignes[0]).sort()).toEqual(
      [
        'appearance',
        'brouillon_id',
        'client_email',
        'client_id',
        'client_nom',
        'date_echeance',
        'date_emission',
        'devise',
        'emise_le',
        'emise_par',
        'entreprise_id',
        'facture_origine_id',
        'form',
        'ht',
        'id',
        'invoice',
        'net_a_payer',
        'numero',
        'origine',
        'pdf_chemin',
        'sdk_version',
        'ttc',
        'type_code',
      ].sort(),
    );
    // Comme PostgREST : des montants en nombres, des dates en texte ISO, du jsonb tel quel.
    expect(liste.corps.lignes[0]).toMatchObject({
      numero: 'F-A1',
      ttc: 120000,
      net_a_payer: 120000,
      date_emission: '2026-01-10',
      invoice: { x: 1 },
      origine: 'emise',
    });
    expect(liste.corps.lignes[0].emise_le).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const unique = await lu(await lire(a, `${FACTURES}/${f2}`));
    expect(unique.corps).toEqual(liste.corps.lignes[1]);

    const colonnes = await lu(await lire(a, `${FACTURES}?colonnes=id,numero,ttc`));
    expect(colonnes.corps.lignes[0]).toEqual({ id: f1, numero: 'F-A1', ttc: 120000 });
    expect((await lu(await lire(a, `${FACTURES}/${f2}?colonnes=numero`))).corps).toEqual({
      numero: 'F-A2',
    });
    expect((await lu(await lire(a, `${FACTURES}?colonnes=id,mot_de_passe`))).statut).toEqual(400);

    const duBrouillon = await lu(
      await lire(a, `${FACTURES}?brouillon_id=${brouillon}&colonnes=id,numero`),
    );
    expect(duBrouillon.corps.lignes).toEqual([{ id: f2, numero: 'F-A2' }]);
    expect((await lu(await lire(a, `${FACTURES}?brouillon_id=nope`))).statut).toEqual(400);
  });

  it('facture d’une autre entreprise : 404, au corps identique à celui d’un UUID inexistant', async () => {
    const [a, b] = await deuxComptes();
    const idB = await ecrireFacture(b, { numero: 'F-B1' });
    const inexistant = randomUUID();
    for (const suffixe of ['', '/pdf', '/paiements', '/relances']) {
      const autre = await brut(await lire(a, `${FACTURES}/${idB}${suffixe}`));
      const vide = await brut(await lire(a, `${FACTURES}/${inexistant}${suffixe}`));
      expect(autre.statut, suffixe).toEqual(404);
      expect(autre, suffixe).toEqual(vide);
      expect(JSON.parse(autre.texte)).toEqual({ code: 'INTROUVABLE', message: 'Introuvable.' });
    }
    // Ni dans la liste de A, ni dans son suivi, ni dans son export.
    expect((await lu(await lire(a, FACTURES))).corps.lignes).toEqual([]);
    expect((await lu(await lire(a, '/serveur/donnees/suivi'))).corps.lignes).toEqual([]);
    expect(
      (await lu(await lire(a, `/serveur/donnees/suivi?facture_id=${idB}`))).corps.lignes,
    ).toEqual([]);
    expect((await lu(await lire(a, '/serveur/donnees/export/factures'))).corps.lignes).toEqual([]);
    // Un identifiant mal formé est une erreur de requête, pas un 500 ni un 404.
    expect((await lu(await lire(a, `${FACTURES}/pas-un-uuid`))).statut).toEqual(400);
    expect((await lu(await lire(a, `${FACTURES}/pas-un-uuid/pdf`))).corps.code).toEqual('CORPS');
  });

  it('PDF : une URL de 60 secondes ; 404 si la facture est invisible ou le fichier absent', async () => {
    const [a, b] = await deuxComptes();
    const id = await ecrireFacture(a);
    // Pas encore déposé.
    const absent = await lu(await lire(a, `${FACTURES}/${id}/pdf`));
    expect(absent.statut).toEqual(404);
    expect(absent.corps).toMatchObject({
      code: 'INTROUVABLE',
      details: { raison: 'PDF_INDISPONIBLE' },
    });

    await stockage().deposer('factures', `${a.entrepriseId}/${id}.pdf`, PDF, 'application/pdf', {
      remplacer: true,
    });
    const avant = Date.now();
    const { statut, corps } = await lu(await lire(a, `${FACTURES}/${id}/pdf`));
    expect(statut).toEqual(200);
    expect(Object.keys(corps).sort()).toEqual(['expire_le', 'url']);
    const delai = Date.parse(corps.expire_le) - avant;
    expect(delai).toBeGreaterThan(55_000);
    expect(delai).toBeLessThanOrEqual(61_000);
    expect(new URL(corps.url).searchParams.get('X-Amz-Expires')).toEqual('60');
    const fichier = await fetch(corps.url);
    expect(fichier.status).toEqual(200);
    expect(new Uint8Array(await fichier.arrayBuffer())).toEqual(PDF);

    // B ne signe pas le PDF de A, même déposé.
    const autre = await brut(await lire(b, `${FACTURES}/${id}/pdf`));
    const vide = await brut(await lire(b, `${FACTURES}/${randomUUID()}/pdf`));
    expect(autre.statut).toEqual(404);
    expect(autre).toEqual(vide);
  });
});

describe('suivi et tableau de bord', () => {
  it('rend la vue avec ses filtres, ses ordres et sa pagination', async () => {
    const [a, b] = await deuxComptes();
    const jour = aujourdhui();
    const retard = await ecrireFacture(a, {
      numero: 'F-1',
      emission: decaler(jour, -40),
      echeance: decaler(jour, -10),
    });
    const proche = await ecrireFacture(a, {
      numero: 'F-2',
      emission: decaler(jour, -5),
      echeance: decaler(jour, 5),
    });
    const loin = await ecrireFacture(a, {
      numero: 'F-3',
      emission: decaler(jour, -1),
      echeance: decaler(jour, 60),
    });
    await ecrireFacture(a, {
      numero: 'AV-1',
      typeCode: '381',
      ttc: 20000,
      emission: decaler(jour, -1),
      origine: loin,
    });
    await ecrireFacture(b, {
      numero: 'F-B',
      emission: decaler(jour, -3),
      echeance: decaler(jour, -2),
    });

    const tout = await lu(await lire(a, '/serveur/donnees/suivi'));
    expect(tout.statut).toEqual(200);
    // Les avoirs n'y sont pas, la facture de B non plus ; la plus récemment émise d'abord.
    expect(tout.corps.lignes.map((l: { numero: string }) => l.numero)).toEqual([
      'F-3',
      'F-2',
      'F-1',
    ]);
    expect(tout.corps.lignes[2]).toMatchObject({
      facture_id: retard,
      entreprise_id: a.entrepriseId,
      statut: 'en_retard',
      jours_retard: 10,
      reste_du: 120000,
      avoirs: 0,
    });
    expect(tout.corps.lignes[0]).toMatchObject({
      facture_id: loin,
      avoirs: 20000,
      reste_du: 100000,
    });
    expect(tout.corps.suivant).toBeUndefined();

    const enRetard = await lu(
      await lire(a, '/serveur/donnees/suivi?statut=en_retard&ordre=retard'),
    );
    expect(enRetard.corps.lignes.map((l: { facture_id: string }) => l.facture_id)).toEqual([
      retard,
    ]);
    const aPayer = await lu(
      await lire(a, '/serveur/donnees/suivi?statut=a_payer,payee_en_partie&ordre=echeance'),
    );
    expect(aPayer.corps.lignes.map((l: { facture_id: string }) => l.facture_id)).toEqual([
      proche,
      loin,
    ]);
    const proches = await lu(
      await lire(
        a,
        `/serveur/donnees/suivi?echeance_debut=${jour}&echeance_fin=${decaler(jour, 15)}&ordre=echeance`,
      ),
    );
    expect(proches.corps.lignes.map((l: { facture_id: string }) => l.facture_id)).toEqual([proche]);
    const periode = await lu(
      await lire(a, `/serveur/donnees/suivi?debut=${decaler(jour, -6)}&fin=${decaler(jour, -2)}`),
    );
    expect(periode.corps.lignes.map((l: { numero: string }) => l.numero)).toEqual(['F-2']);
    const client = await lu(await lire(a, '/serveur/donnees/suivi?client_id=c1'));
    expect(client.corps.lignes).toHaveLength(3);
    expect(
      (await lu(await lire(a, '/serveur/donnees/suivi?client_id=autre'))).corps.lignes,
    ).toEqual([]);
    for (const mauvais of [
      'statut=perdue',
      'debut=hier',
      'ordre=hasard',
      'facture_id=x',
      'depuis=zz',
    ]) {
      expect(
        (await lu(await lire(a, `/serveur/donnees/suivi?${mauvais}`))).statut,
        mauvais,
      ).toEqual(400);
    }
  });

  it('pagine par rang au-delà de 1 000 lignes', async () => {
    const [a] = await deuxComptes();
    await base(
      (sql) => sql`
        insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                              ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                              origine, emise_par)
        select ${a.entrepriseId}, 'F-' || lpad(n::text, 5, '0'), '380', '2026-01-01', 'c', 'EUR', 1, 1, 1,
               '{}', '{}', '{}', 'x', '0', 'emise', ${a.userId}
          from generate_series(1, 1002) n`,
    );
    const premiere = await lu(await lire(a, '/serveur/donnees/suivi'));
    expect(premiere.corps.lignes).toHaveLength(1000);
    const seconde = await lu(
      await lire(a, `/serveur/donnees/suivi?depuis=${encodeURIComponent(premiere.corps.suivant)}`),
    );
    expect(seconde.corps.lignes).toHaveLength(2);
    expect(seconde.corps.suivant).toBeUndefined();
    const vus = new Set(
      [...premiere.corps.lignes, ...seconde.corps.lignes].map(
        (l: { facture_id: string }) => l.facture_id,
      ),
    );
    expect(vus.size).toEqual(1002);
    // L'export des factures se pagine aussi, par clé.
    const export1 = await lu(await lire(a, '/serveur/donnees/export/factures'));
    expect(export1.corps.lignes).toHaveLength(1000);
    const export2 = await lu(
      await lire(
        a,
        `/serveur/donnees/export/factures?depuis=${encodeURIComponent(export1.corps.suivant)}`,
      ),
    );
    expect(export2.corps.lignes).toHaveLength(2);
  });

  it('tableau : une ligne par devise, bornes obligatoires et lisibles', async () => {
    const [a, b] = await deuxComptes();
    const jour = aujourdhui();
    await ecrireFacture(a, { emission: jour, ttc: 120000, echeance: decaler(jour, 30) });
    await ecrireFacture(a, {
      emission: jour,
      devise: 'USD',
      ttc: 60000,
      echeance: decaler(jour, -3),
    });
    await ecrireFacture(b, { emission: jour, ttc: 999900 });
    const { statut, corps } = await lu(
      await lire(a, `/serveur/donnees/tableau?debut=${jour}&fin=${jour}`),
    );
    expect(statut).toEqual(200);
    expect(corps.lignes).toEqual([
      {
        devise: 'EUR',
        facture_ht: 100000,
        encaisse: 0,
        reste_a_encaisser: 120000,
        retard_montant: 0,
        retard_nombre: 0,
      },
      {
        devise: 'USD',
        facture_ht: 50000,
        encaisse: 0,
        reste_a_encaisser: 60000,
        retard_montant: 60000,
        retard_nombre: 1,
      },
    ]);
    for (const q of [
      '',
      '?debut=2026-01-01',
      '?debut=2026-13-40&fin=2026-01-01',
      '?debut=x&fin=y',
    ]) {
      expect((await lu(await lire(a, `/serveur/donnees/tableau${q}`))).statut, q).toEqual(400);
    }
  });
});

describe('paiements', () => {
  it('aller-retour : enregistrer, lister, voir le suivi bouger, annuler', async () => {
    const [a] = await deuxComptes();
    const jour = aujourdhui();
    const id = await ecrireFacture(a, {
      emission: decaler(jour, -20),
      echeance: decaler(jour, 10),
    });
    const chemin = `${FACTURES}/${id}/paiements`;

    const cree = await lu(
      await requete(a, 'POST', chemin, {
        date: decaler(jour, -1),
        montant: 50000,
        moyen: 'virement',
        note: '  acompte ',
      }),
    );
    expect(cree.statut).toEqual(201);
    expect(cree.corps).toMatchObject({
      facture_id: id,
      entreprise_id: a.entrepriseId,
      date: decaler(jour, -1),
      montant: 50000,
      moyen: 'virement',
      note: 'acompte',
      annule_le: null,
      cree_par: a.userId,
    });
    const suivi = await lu(await lire(a, `/serveur/donnees/suivi?facture_id=${id}`));
    expect(suivi.corps.lignes[0]).toMatchObject({
      encaisse: 50000,
      reste_du: 70000,
      statut: 'payee_en_partie',
    });

    const liste = await lu(await lire(a, chemin));
    expect(liste.corps.lignes).toHaveLength(1);
    expect(liste.corps.lignes[0].id).toEqual(cree.corps.id);

    const annule = await lu(
      await requete(a, 'POST', `/serveur/donnees/paiements/${cree.corps.id}/annulation`),
    );
    expect(annule.statut).toEqual(200);
    expect(annule.corps.id).toEqual(cree.corps.id);
    expect(Date.now() - Date.parse(annule.corps.annule_le)).toBeLessThan(60_000);
    const relu = (await lu(await lire(a, chemin))).corps.lignes[0];
    expect(relu.annule_le).toEqual(annule.corps.annule_le);
    expect(
      (await lu(await lire(a, `/serveur/donnees/suivi?facture_id=${id}`))).corps.lignes[0],
    ).toMatchObject({
      encaisse: 0,
      statut: 'a_payer',
    });
    // Déjà annulé : 409, la date ne bouge pas.
    const encore = await lu(
      await requete(a, 'POST', `/serveur/donnees/paiements/${cree.corps.id}/annulation`),
    );
    expect(encore.statut).toEqual(409);
    expect(encore.corps).toMatchObject({ code: 'REGLE', details: { message: 'DEJA_ANNULE' } });
    expect((await lu(await lire(a, chemin))).corps.lignes[0].annule_le).toEqual(
      annule.corps.annule_le,
    );
  });

  it('les règles de la base : au-delà du reste dû 409, un avoir ou une date future 422', async () => {
    const [a] = await deuxComptes();
    const jour = aujourdhui();
    const id = await ecrireFacture(a, { emission: decaler(jour, -20) });
    const avoir = await ecrireFacture(a, { typeCode: '381', emission: decaler(jour, -2) });
    const chemin = `${FACTURES}/${id}/paiements`;
    const paiement = { date: jour, moyen: 'carte' };

    await requete(a, 'POST', chemin, { ...paiement, montant: 100000 });
    const exces = await lu(await requete(a, 'POST', chemin, { ...paiement, montant: 20001 }));
    expect(exces.statut).toEqual(409);
    expect(exces.corps).toMatchObject({
      code: 'REGLE',
      details: { message: 'PAIEMENT_EXCESSIF', sqlstate: 'P0001' },
    });
    // Le reste exact passe.
    expect((await requete(a, 'POST', chemin, { ...paiement, montant: 20000 })).status).toEqual(201);

    const futur = await lu(
      await requete(a, 'POST', chemin, { date: decaler(jour, 2), montant: 1, moyen: 'carte' }),
    );
    expect([futur.statut, futur.corps.code, futur.corps.details.message]).toEqual([
      422,
      'REGLE',
      'PAIEMENT_DATE',
    ]);
    const surAvoir = await lu(
      await requete(a, 'POST', `${FACTURES}/${avoir}/paiements`, { ...paiement, montant: 1 }),
    );
    expect([surAvoir.statut, surAvoir.corps.code, surAvoir.corps.details.message]).toEqual([
      422,
      'REGLE',
      'PAIEMENT_AVOIR',
    ]);
    // Rien de refusé n'a été écrit.
    expect((await lu(await lire(a, chemin))).corps.lignes).toHaveLength(2);
  });

  it('un paiement mal formé : 400 CORPS', async () => {
    const [a] = await deuxComptes();
    const id = await ecrireFacture(a);
    const chemin = `${FACTURES}/${id}/paiements`;
    const ok = { date: '2026-01-20', montant: 100, moyen: 'virement' };
    for (const corps of [
      { ...ok, montant: 0 },
      { ...ok, montant: -5 },
      { ...ok, montant: 1.5 },
      { ...ok, montant: '100' },
      { ...ok, moyen: 'bitcoin' },
      { ...ok, date: '20/01/2026' },
      { ...ok, date: '2026-02-30' },
      { ...ok, note: 3 },
      { ...ok, entreprise_id: a.entrepriseId },
      { ...ok, cree_par: a.userId },
      { ...ok, annule_le: '2026-01-01T00:00:00Z' },
      { montant: 100, moyen: 'virement' },
    ]) {
      const { statut, corps: reponse } = await lu(await requete(a, 'POST', chemin, corps));
      expect([statut, reponse.code], JSON.stringify(corps)).toEqual([400, 'CORPS']);
    }
  });

  it('isolation : ni payer, ni lire, ni annuler chez l’autre entreprise', async () => {
    const [a, b] = await deuxComptes();
    const jour = aujourdhui();
    const idB = await ecrireFacture(b, { emission: decaler(jour, -5) });
    const paiementB = await lu(
      await requete(b, 'POST', `${FACTURES}/${idB}/paiements`, {
        date: jour,
        montant: 1000,
        moyen: 'autre',
      }),
    );
    expect(paiementB.statut).toEqual(201);
    const corps = { date: jour, montant: 1000, moyen: 'autre' };

    // Payer la facture de B comme A : le même 404 qu'une facture inexistante.
    const autre = await brut(await requete(a, 'POST', `${FACTURES}/${idB}/paiements`, corps));
    const vide = await brut(
      await requete(a, 'POST', `${FACTURES}/${randomUUID()}/paiements`, corps),
    );
    expect(autre.statut).toEqual(404);
    expect(autre).toEqual(vide);

    // Annuler le paiement de B comme A.
    const annuleB = await brut(
      await requete(a, 'POST', `/serveur/donnees/paiements/${paiementB.corps.id}/annulation`),
    );
    const annuleVide = await brut(
      await requete(a, 'POST', `/serveur/donnees/paiements/${randomUUID()}/annulation`),
    );
    expect(annuleB.statut).toEqual(404);
    expect(annuleB).toEqual(annuleVide);

    // Le paiement de B est intact, et la facture de B n'a reçu que le sien.
    const chezB = (await lu(await lire(b, `${FACTURES}/${idB}/paiements`))).corps.lignes;
    expect(chezB).toHaveLength(1);
    expect(chezB[0].annule_le).toBeNull();
    // Un identifiant mal formé : 400.
    expect((await requete(a, 'POST', '/serveur/donnees/paiements/zzz/annulation')).status).toEqual(
      400,
    );
  });
});

describe('relances', () => {
  it('liste les relances de la facture, la plus récente d’abord ; isolation', async () => {
    const [a, b] = await deuxComptes();
    const id = await ecrireFacture(a);
    const idB = await ecrireFacture(b);
    await ecrireRelance(a, id, 1);
    await base((sql) => sql`select pg_sleep(0.05)`);
    await ecrireRelance(a, id, 2);
    await ecrireRelance(b, idB, 1);

    const liste = await lu(await lire(a, `${FACTURES}/${id}/relances`));
    expect(liste.statut).toEqual(200);
    expect(liste.corps.lignes.map((l: { niveau: number }) => l.niveau)).toEqual([2, 1]);
    expect(liste.corps.lignes[0]).toMatchObject({
      facture_id: id,
      destinataire: 'client@exemple.fr',
      objet: 'Relance',
      message_id: 'm-1',
      etat: 'envoyee',
    });
    const autre = await brut(await lire(a, `${FACTURES}/${idB}/relances`));
    const vide = await brut(await lire(a, `${FACTURES}/${randomUUID()}/relances`));
    expect(autre.statut).toEqual(404);
    expect(autre).toEqual(vide);
  });
});

describe('export', () => {
  it('chaque table rend les lignes de l’entreprise, et d’elle seule', async () => {
    const [a, b] = await deuxComptes();
    const jour = aujourdhui();
    const idA = await ecrireFacture(a, { emission: decaler(jour, -3) });
    const idB = await ecrireFacture(b, { emission: decaler(jour, -3) });
    await requete(a, 'POST', `${FACTURES}/${idA}/paiements`, {
      date: jour,
      montant: 100,
      moyen: 'autre',
    });
    await requete(b, 'POST', `${FACTURES}/${idB}/paiements`, {
      date: jour,
      montant: 200,
      moyen: 'autre',
    });
    await ecrireRelance(a, idA);
    await ecrireRelance(b, idB);
    await requete(a, 'PUT', '/serveur/donnees/clients/c-a', { party: {}, nom: 'A' });
    await requete(a, 'PUT', '/serveur/donnees/produits/p-a', { fiche: {}, nom: 'A' });
    await requete(a, 'POST', `/serveur/donnees/brouillons/${randomUUID()}`, {
      form: { id: 'x' },
      appearance: null,
    });
    await requete(b, 'POST', `/serveur/donnees/brouillons/${randomUUID()}`, {
      form: { id: 'y' },
      appearance: null,
    });

    const nombre = async (table: string) => {
      const { statut, corps } = await lu(await lire(a, `/serveur/donnees/export/${table}`));
      expect(statut, table).toEqual(200);
      return corps.lignes as Record<string, unknown>[];
    };
    for (const table of [
      'factures',
      'paiements',
      'relances',
      'brouillons',
      'clients',
      'produits',
    ]) {
      const lignes = await nombre(table);
      expect(lignes, table).toHaveLength(1);
      expect(lignes[0]?.entreprise_id, table).toEqual(a.entrepriseId);
    }
    expect((await nombre('paiements'))[0]).toMatchObject({ montant: 100, cree_par: a.userId });
    const entreprises = await nombre('entreprises');
    expect(entreprises).toHaveLength(1);
    expect(entreprises[0]?.id).toEqual(a.entrepriseId);
    expect(entreprises[0]).toHaveProperty('suppression_demandee_le', null);
    expect(await nombre('numerotation')).toMatchObject([{ entreprise_id: a.entrepriseId }]);
    expect(await nombre('membres')).toMatchObject([
      { entreprise_id: a.entrepriseId, user_id: a.userId, cgu_version: '2026-11' },
    ]);

    for (const inconnue of [
      'utilisateurs',
      'sessions',
      'comptes_auth',
      'verifications',
      'pg_catalog',
      'constructor',
      '__proto__',
    ]) {
      const { statut, corps } = await lu(await lire(a, `/serveur/donnees/export/${inconnue}`));
      expect([statut, corps.code], inconnue).toEqual([404, 'INTROUVABLE']);
    }
  });
});
