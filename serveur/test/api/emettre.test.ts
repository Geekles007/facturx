/**
 * `POST /v1/factures` en live (spec API § 6) : émission, idempotence, quota, profil, rapprochement du
 * client et paiement à l'émission, contre la pile locale.
 */
import { randomUUID } from 'node:crypto';
import { extractInvoice } from 'facturx-sdk/pdf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatNumber, nextRank } from '../../../site-src/shared/numerotation.ts';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { decaler } from '../aide.ts';
import { app, arreter, base, type Compte, creerCompte, demarrer } from '../routes/harnais.ts';
import { appelerApi, cleDe, profilComplet } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;

const aujourdhui = () => aujourdhuiParis(new Date());

/** Le corps d'exemple du § 6, daté d'aujourd'hui (Paris) ; `surcharge` en remplace des champs. */
const exemple = (surcharge: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'facture',
  date: aujourdhui(),
  devise: 'EUR',
  nature: 'services',
  langue: 'fr',
  client: {
    nom: 'Atelier Durand SARL',
    siren: '732829320',
    tva: 'FR44732829320',
    email: 'compta@atelier-durand.fr',
    adresse: { ligne1: '12 rue des Lilas', code_postal: '69003', ville: 'Lyon', pays: 'FR' },
  },
  lignes: [
    {
      libelle: 'Développement site vitrine',
      quantite: '1',
      unite: 'forfait',
      prix_unitaire_ht: '1200.00',
      tva: '20',
    },
    {
      libelle: 'Hébergement (12 mois)',
      quantite: '12',
      unite: 'mois',
      prix_unitaire_ht: '15.00',
      tva: '20',
    },
  ],
  reference_commande: 'CMD-2026-118',
  note: 'Merci pour votre confiance.',
  ...surcharge,
});

/** Un compte au profil complet et sa clé live. */
async function compteEtCle(): Promise<{ compte: Compte; cle: string }> {
  const compte = await creerCompte();
  await profilComplet(compte.entrepriseId);
  return { compte, cle: await cleDe(compte) };
}

/** `POST /v1/factures` avec `Idempotency-Key` (une clé neuve par défaut). */
async function emettre(
  cle: string,
  corps: unknown = exemple(),
  idempotence: string | null = randomUUID(),
  enTetes: Record<string, string> = {},
): Promise<{ status: number; corps: Corps }> {
  const r = await appelerApi('POST', '/v1/factures', cle, corps, {
    ...(idempotence === null ? {} : { 'idempotency-key': idempotence }),
    ...enTetes,
  });
  return { status: r.status, corps: (await r.json()) as Corps };
}

/** Un appel au corps brut (texte tel quel). */
async function emettreTexte(cle: string, texte: string): Promise<{ status: number; corps: Corps }> {
  const r = await app().request('/v1/factures', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cle}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: texte,
  });
  return { status: r.status, corps: (await r.json()) as Corps };
}

const factures = (entrepriseId: string) =>
  base(
    (q) => q<
      {
        id: string;
        numero: string;
        origine: string;
        cle_api_id: string | null;
        emise_par: string;
        client_id: string | null;
      }[]
    >`
      select id, numero, origine, cle_api_id, emise_par, client_id from factures
       where entreprise_id = ${entrepriseId} order by numero`,
  );

const clients = (entrepriseId: string) =>
  base(
    (q) => q<{ id: string; nom: string; email: string | null; party: Corps }[]>`
      select id, nom, email, party from clients where entreprise_id = ${entrepriseId}`,
  );

describe('POST /v1/factures : émission', () => {
  it('nominal : 201, numéro de la numérotation, PDF signé Factur-X, ligne origine api', async () => {
    const { compte, cle } = await compteEtCle();
    const [n] = await base(
      (q) => q<{ gabarit: string; prochain: number; annuelle: boolean; annee: number }[]>`
        select gabarit, prochain, annuelle, annee from numerotation
         where entreprise_id = ${compte.entrepriseId}`,
    );
    if (!n) throw new Error('numérotation absente');
    const jour = aujourdhui();
    const attendu = formatNumber(
      n.gabarit,
      nextRank({ pattern: n.gabarit, next: n.prochain, yearly: n.annuelle, year: n.annee }, jour),
      jour,
    );
    const avant = Date.now();
    const { status, corps } = await emettre(cle);
    expect(status).toBe(201);
    expect(corps).toMatchObject({
      numero: attendu,
      type: 'facture',
      date: jour,
      devise: 'EUR',
      total_ht: '1380.00',
      total_tva: '276.00',
      total_ttc: '1656.00',
      net_a_payer: '1656.00',
      mode: 'live',
    });
    expect(typeof corps.echeance).toBe('string');
    expect(corps.paiement).toBeUndefined();
    const expire = Date.parse(corps.pdf.expire_le);
    expect(corps.pdf.expire_le).toMatch(/Z$/);
    expect(expire - avant).toBeGreaterThanOrEqual(3_600_000 - 1000);
    expect(expire - Date.now()).toBeLessThanOrEqual(3_600_000 + 1000);

    const pdf = await fetch(corps.pdf.url);
    expect(pdf.status).toBe(200);
    const octets = new Uint8Array(await pdf.arrayBuffer());
    expect(new TextDecoder('latin1').decode(octets.slice(0, 5))).toBe('%PDF-');
    expect(new TextDecoder('latin1').decode(octets)).toContain('factur-x.xml');
    expect((await extractInvoice(octets))?.invoice.id).toBe(attendu);

    const lignes = await factures(compte.entrepriseId);
    expect(lignes).toHaveLength(1);
    const [ligne] = lignes;
    expect(ligne?.id).toBe(corps.id);
    expect(ligne?.origine).toBe('api');
    expect(ligne?.emise_par).toBe(compte.userId);
    const [cleLigne] = await base(
      (q) =>
        q<{ id: string }[]>`select id from cles_api where entreprise_id = ${compte.entrepriseId}`,
    );
    expect(ligne?.cle_api_id).toBe(cleLigne?.id);
  });

  it('sans Idempotency-Key : 400 CORPS, champ Idempotency-Key', async () => {
    const { compte, cle } = await compteEtCle();
    const { status, corps } = await emettre(cle, exemple(), null);
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'Idempotency-Key' });
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
  });

  it('clé d’idempotence de 256 caractères : 400', async () => {
    const { cle } = await compteEtCle();
    const { status, corps } = await emettre(cle, exemple(), 'a'.repeat(256));
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'Idempotency-Key' });
    expect((await emettre(cle, exemple(), 'a'.repeat(255))).status).toBe(201);
  });

  it('corps illisible : 400 CORPS', async () => {
    const { cle } = await compteEtCle();
    const { status, corps } = await emettreTexte(cle, '{"type": "facture",');
    expect(status).toBe(400);
    expect(corps.code).toBe('CORPS');
  });

  it('corps hors contrat : 400 CORPS avec le champ', async () => {
    const { cle } = await compteEtCle();
    const lignes = [{ ...(exemple().lignes as Corps[])[0], prix_unitaire_ht: 120 }];
    const { status, corps } = await emettre(cle, exemple({ lignes }));
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'lignes.0.prix_unitaire_ht' });
  });

  it('corps de plus de 10 Mio : 413 TAILLE', async () => {
    const { cle } = await compteEtCle();
    const { status, corps } = await emettreTexte(cle, ' '.repeat(10 * 1024 * 1024 + 1));
    expect(status).toBe(413);
    expect(corps.code).toBe('TAILLE');
  });

  it('SIREN vide : 403 PROFIL', async () => {
    const compte = await creerCompte();
    const cle = await cleDe(compte);
    const { status, corps } = await emettre(cle);
    expect(status).toBe(403);
    expect(corps.code).toBe('PROFIL');
  });
});

describe('POST /v1/factures : idempotence', () => {
  it('rejeu : même clé, même corps, 200 et la même facture', async () => {
    const { compte, cle } = await compteEtCle();
    const k = randomUUID();
    const premier = await emettre(cle, exemple(), k);
    expect(premier.status).toBe(201);
    const second = await emettre(cle, exemple(), k);
    expect(second.status).toBe(200);
    expect(second.corps.id).toBe(premier.corps.id);
    expect(second.corps.numero).toBe(premier.corps.numero);
    expect(second.corps.total_ttc).toBe('1656.00');
    expect((await fetch(second.corps.pdf.url)).status).toBe(200);
    expect(await factures(compte.entrepriseId)).toHaveLength(1);
  });

  it('même clé, autre corps : 409 IDEMPOTENCE', async () => {
    const { compte, cle } = await compteEtCle();
    const k = randomUUID();
    expect((await emettre(cle, exemple(), k)).status).toBe(201);
    const { status, corps } = await emettre(cle, exemple({ note: 'Autre note.' }), k);
    expect(status).toBe(409);
    expect(corps.code).toBe('IDEMPOTENCE');
    expect(await factures(compte.entrepriseId)).toHaveLength(1);
  });

  it('idempotence : deux appels simultanés', async () => {
    const { compte, cle } = await compteEtCle();
    const k = randomUUID();
    const [a, b] = await Promise.all([emettre(cle, exemple(), k), emettre(cle, exemple(), k)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.corps.numero).toBe(b.corps.numero);
    expect(a.corps.id).toBe(b.corps.id);
    expect(await factures(compte.entrepriseId)).toHaveLength(1);
  });
});

describe('POST /v1/factures : quota', () => {
  /** Le quota de Découverte (`OFFRES.decouverte.factures`). */
  const QUOTA = 1000;

  /**
   * Remplit le mois de `n` factures `api` de plus, copies de la dernière émise sous des numéros
   * `REMPLI-…` : émettre 1 000 factures une à une rendrait le test trop long.
   */
  async function remplir(entrepriseId: string, n: number): Promise<void> {
    await base(
      (q) => q`
        insert into factures
        select (jsonb_populate_record(
          null::factures,
          to_jsonb(f) || jsonb_build_object(
            'id', gen_random_uuid(),
            'numero', 'REMPLI-' || g,
            'brouillon_id', null,
            'cle_idempotence', null
          )
        )).*
          from (select * from factures where entreprise_id = ${entrepriseId}
                 order by emise_le desc limit 1) f,
               generate_series(1, ${n}) g`,
    );
  }

  it('quota : la 1 000e émission passe, la 1 001e 402 QUOTA', async () => {
    const { compte, cle } = await compteEtCle();
    expect((await emettre(cle)).status).toBe(201);
    await remplir(compte.entrepriseId, QUOTA - 2);
    expect((await emettre(cle)).status).toBe(201);
    const { status, corps } = await emettre(cle);
    expect(status).toBe(402);
    expect(corps).toMatchObject({ code: 'QUOTA', details: { quota: QUOTA, consommees: QUOTA } });
    const lu = (await (await appelerApi('GET', '/v1/compte', cle)).json()) as Corps;
    expect(lu.factures).toEqual({ quota: QUOTA, consommees: QUOTA });
  });

  it('quota sous concurrence : 11 appels pour 10 places, numéros sans trou', async () => {
    const { compte, cle } = await compteEtCle();
    expect((await emettre(cle)).status).toBe(201);
    await remplir(compte.entrepriseId, QUOTA - 11);
    const [avant] = await base(
      (q) => q<{ prochain: number }[]>`
        select prochain from numerotation where entreprise_id = ${compte.entrepriseId}`,
    );
    const reponses = await Promise.all(Array.from({ length: 11 }, () => emettre(cle)));
    const statuts = reponses.map((r) => r.status).sort();
    expect(statuts).toEqual([...Array(10).fill(201), 402]);
    const [n] = await base(
      (q) => q<{ prochain: number }[]>`
        select prochain from numerotation where entreprise_id = ${compte.entrepriseId}`,
    );
    expect((n?.prochain as number) - (avant?.prochain as number)).toBe(10);
    const emises = (await factures(compte.entrepriseId)).filter(
      (l) => !String(l.numero).startsWith('REMPLI-'),
    );
    expect(emises).toHaveLength(11);
    // Les numéros de la numérotation, consécutifs : prochain a avancé de 10 exactement.
    const jour = aujourdhui();
    const [g] = await base(
      (q) => q<{ gabarit: string }[]>`
        select gabarit from numerotation where entreprise_id = ${compte.entrepriseId}`,
    );
    const attendus = Array.from({ length: 11 }, (_, i) =>
      formatNumber(g?.gabarit as string, (n?.prochain as number) - 11 + i, jour),
    ).sort();
    expect(emises.map((l) => l.numero).sort()).toEqual(attendus);
  });
});

describe('POST /v1/factures : refus du cœur', () => {
  it('date future : 409 DATE', async () => {
    const { cle } = await compteEtCle();
    const { status, corps } = await emettre(cle, exemple({ date: decaler(aujourdhui(), 1) }));
    expect(status).toBe(409);
    expect(corps.code).toBe('DATE');
  });

  it('date antérieure à la dernière facture : 409 DATE avec details.min', async () => {
    const { cle } = await compteEtCle();
    expect((await emettre(cle)).status).toBe(201);
    const { status, corps } = await emettre(cle, exemple({ date: decaler(aujourdhui(), -1) }));
    expect(status).toBe(409);
    expect(corps.code).toBe('DATE');
    expect(corps.details.min).toBe(aujourdhui());
  });

  it('facture invalide : 422 ANOMALIES avec anomalies[]', async () => {
    const { compte, cle } = await compteEtCle();
    // Livraison intracommunautaire (K) à un acheteur sans numéro de TVA : BR-IC-02.
    const corpsK = exemple({
      client: {
        nom: 'Kunde GmbH',
        adresse: { ligne1: 'Hauptstraße 1', code_postal: '10115', ville: 'Berlin', pays: 'DE' },
      },
      lignes: [
        {
          libelle: 'Machine',
          quantite: '1',
          prix_unitaire_ht: '100.00',
          tva: { categorie: 'K', motif: 'Livraison intracommunautaire' },
        },
      ],
    });
    const { status, corps } = await emettre(cle, corpsK);
    expect(status).toBe(422);
    expect(corps.code).toBe('ANOMALIES');
    expect(Array.isArray(corps.anomalies)).toBe(true);
    expect(corps.anomalies.length).toBeGreaterThan(0);
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
  });

  it('avoir : 201 sur une facture émise, 422 ORIGINE sur un numéro inconnu', async () => {
    const { cle } = await compteEtCle();
    const facture = await emettre(cle);
    expect(facture.status).toBe(201);
    const avoir = await emettre(
      cle,
      exemple({ type: 'avoir', facture_origine: facture.corps.numero }),
    );
    expect(avoir.status).toBe(201);
    expect(avoir.corps.type).toBe('avoir');
    const inconnu = await emettre(cle, exemple({ type: 'avoir', facture_origine: 'F-INCONNUE' }));
    expect(inconnu.status).toBe(422);
    expect(inconnu.corps).toMatchObject({
      code: 'ORIGINE',
      anomalies: [{ code: 'ORIGINE', path: 'facture_origine' }],
    });
  });
});

describe('POST /v1/factures : client rapproché', () => {
  it('deux factures au même SIREN : un seul client, coordonnées de la dernière', async () => {
    const { compte, cle } = await compteEtCle();
    expect((await emettre(cle)).status).toBe(201);
    const autre = exemple({
      client: {
        nom: 'Atelier Durand',
        siren: '732829320',
        email: 'factures@atelier-durand.fr',
        adresse: { ligne1: '3 quai Perrache', code_postal: '69002', ville: 'Lyon', pays: 'FR' },
      },
    });
    expect((await emettre(cle, autre)).status).toBe(201);
    const liste = await clients(compte.entrepriseId);
    expect(liste).toHaveLength(1);
    expect(liste[0]).toMatchObject({ nom: 'Atelier Durand', email: 'factures@atelier-durand.fr' });
    expect(liste[0]?.party.address.line1).toBe('3 quai Perrache');
    const lignes = await factures(compte.entrepriseId);
    expect(new Set(lignes.map((l) => l.client_id))).toEqual(new Set([liste[0]?.id]));
  });

  it('sans SIREN, même nom et adresse (casse et espaces de bord) : un seul client', async () => {
    // Un acheteur établi hors de France : le SIREN ne lui est pas demandé (BR-FR-11).
    const { compte, cle } = await compteEtCle();
    const sans = (nom: string, ligne1: string) =>
      exemple({
        client: {
          nom,
          email: 'contact@cafe-du-port.be',
          adresse_electronique: { valeur: 'contact@cafe-du-port.be', schema: 'EM' },
          adresse: { ligne1, code_postal: '1000', ville: 'Bruxelles', pays: 'BE' },
        },
      });
    expect((await emettre(cle, sans('Café du Port', '12 rue des Lilas'))).status).toBe(201);
    expect((await emettre(cle, sans(' café du port ', '12 RUE DES LILAS'))).status).toBe(201);
    expect(await clients(compte.entrepriseId)).toHaveLength(1);
    expect((await emettre(cle, sans('Café du Port', '14 rue des Lilas'))).status).toBe(201);
    expect(await clients(compte.entrepriseId)).toHaveLength(2);
  });
});

describe('POST /v1/factures : acheteur', () => {
  it('acheteur professionnel français sans SIREN : 422 ANOMALIES (règle BR-FR)', async () => {
    const { compte, cle } = await compteEtCle();
    const { siren, tva, ...client } = exemple().client as Corps;
    const { status, corps } = await emettre(cle, exemple({ client }));
    expect(status).toBe(422);
    expect(corps.code).toBe('ANOMALIES');
    expect(corps.anomalies.some((a: Corps) => /^BR-FR-1[12]$/.test(a.code))).toBe(true);
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
  });

  it('particulier sans SIREN : 201', async () => {
    const { cle } = await compteEtCle();
    const { siren, tva, ...client } = exemple().client as Corps;
    const { status } = await emettre(cle, exemple({ client: { ...client, particulier: true } }));
    expect(status).toBe(201);
  });

  it('SIREN du profil saisi avec des espaces : 201, adresse du vendeur en 0225 sur les 9 chiffres', async () => {
    const { compte, cle } = await compteEtCle();
    await base(
      (q) => q`
        update entreprises
           set profil = jsonb_set(profil, '{seller,siren}', '" 443 061 841 "')
         where id = ${compte.entrepriseId}`,
    );
    const { status, corps } = await emettre(cle);
    expect(status).toBe(201);
    const [ligne] = await base(
      (q) => q<{ adresse: Corps }[]>`
        select invoice #> '{seller,electronicAddress}' as adresse from factures where id = ${corps.id}`,
    );
    expect(ligne?.adresse).toEqual({ value: '443061841', scheme: '0225' });
  });

  it('SIREN de l’acheteur avec des espaces : refusé par le contrat (400 CORPS, client.siren)', async () => {
    const { cle } = await compteEtCle();
    const client = { ...(exemple().client as Corps), siren: '732 829 320' };
    const { status, corps } = await emettre(cle, exemple({ client }));
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'client.siren' });
  });

  it('client du Studio au SIREN saisi avec des espaces : retrouvé', async () => {
    const { compte, cle } = await compteEtCle();
    await base(
      (q) => q`
        insert into clients (id, entreprise_id, party, nom)
        values ('studio-1', ${compte.entrepriseId},
                ${JSON.stringify({ name: 'Atelier Durand', siren: '732 829 320' })}::text::jsonb,
                'Atelier Durand')`,
    );
    expect((await emettre(cle)).status).toBe(201);
    const liste = await clients(compte.entrepriseId);
    expect(liste.map((c) => c.id)).toEqual(['studio-1']);
    expect(liste[0]?.nom).toBe('Atelier Durand SARL');
  });
});

describe('POST /v1/factures : paiement à l’émission', () => {
  it('paiement : une ligne du net à payer, cree_par auteur de la clé, facture payée', async () => {
    const { compte, cle } = await compteEtCle();
    const { status, corps } = await emettre(
      cle,
      exemple({ paiement: { date: aujourdhui(), moyen: 'carte' } }),
    );
    expect(status).toBe(201);
    const paiements = await base(
      (q) => q<{ montant: string; moyen: string; cree_par: string; date: string }[]>`
        select montant::text, moyen, cree_par, date::text from paiements
         where facture_id = ${corps.id}`,
    );
    expect(paiements).toEqual([
      { montant: '165600', moyen: 'carte', cree_par: compte.userId, date: aujourdhui() },
    ]);
    const [suivi] = await base(
      (q) => q<{ statut: string }[]>`
        select statut from suivi_factures where facture_id = ${corps.id}`,
    );
    expect(suivi?.statut).toBe('payee');
  });

  it('paiement partiel : le montant donné', async () => {
    const { cle } = await compteEtCle();
    const { status, corps } = await emettre(
      cle,
      exemple({ paiement: { date: aujourdhui(), moyen: 'virement', montant: '500.00' } }),
    );
    expect(status).toBe(201);
    const [suivi] = await base(
      (q) => q<{ statut: string; reste_du: string }[]>`
        select statut, reste_du::text from suivi_factures where facture_id = ${corps.id}`,
    );
    expect(suivi).toEqual({ statut: 'payee_en_partie', reste_du: '115600' });
  });

  it('paiement sur un avoir : 400 CORPS champ paiement', async () => {
    const { compte, cle } = await compteEtCle();
    const facture = await emettre(cle);
    const { status, corps } = await emettre(
      cle,
      exemple({
        type: 'avoir',
        facture_origine: facture.corps.numero,
        paiement: { date: aujourdhui(), moyen: 'carte' },
      }),
    );
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'paiement' });
    expect(await factures(compte.entrepriseId)).toHaveLength(1);
  });

  it('paiement daté avant la facture : 400', async () => {
    const { compte, cle } = await compteEtCle();
    const { status, corps } = await emettre(
      cle,
      exemple({ paiement: { date: decaler(aujourdhui(), -1), moyen: 'carte' } }),
    );
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'paiement.date' });
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
  });

  it('paiement supérieur au net à payer, nul ou négatif : 400', async () => {
    const { compte, cle } = await compteEtCle();
    for (const montant of ['1656.01', '0', '-5.00']) {
      const { status, corps } = await emettre(
        cle,
        exemple({ paiement: { date: aujourdhui(), moyen: 'carte', montant } }),
      );
      expect(status).toBe(400);
      expect(corps).toMatchObject({ code: 'CORPS', champ: 'paiement.montant' });
    }
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
  });

  it('refus de la base dans la transaction (date future pour elle) : 400, rien d’émis', async () => {
    const { compte, cle } = await compteEtCle();
    // Le jour imposé par l'en-tête de test laisse passer la facture et le contrôle de la route ;
    // le déclencheur des paiements, à l'horloge de la base, refuse un paiement daté de demain.
    const demain = decaler(aujourdhui(), 1);
    const { status, corps } = await emettre(
      cle,
      exemple({ date: demain, paiement: { date: demain, moyen: 'carte' } }),
      randomUUID(),
      { 'x-facturx-aujourdhui': demain },
    );
    expect(status).toBe(400);
    expect(corps).toMatchObject({ code: 'CORPS', champ: 'paiement' });
    expect(await factures(compte.entrepriseId)).toHaveLength(0);
    const [n] = await base(
      (q) => q<{ n: number }[]>`
        select count(*)::int as n from paiements where entreprise_id = ${compte.entrepriseId}`,
    );
    expect(n?.n).toBe(0);
  });
});
