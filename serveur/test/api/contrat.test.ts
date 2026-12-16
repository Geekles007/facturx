/** Le contrat JSON de `POST /v1/factures` et sa traduction en facture : pur, sans base. */
import { describe, expect, it } from 'vitest';
import type { Numbering } from '../../../site-src/shared/numerotation.ts';
import {
  type CompanyProfile,
  defaultAppearance,
  defaultCompany,
} from '../../../site-src/studio/library.ts';
import { lireDemande, traduire } from '../../src/api/contrat.ts';
import type { ApparenceEmise } from '../../src/commun/pdf.ts';

const AUJOURDHUI = '2026-12-14';

const numerotation: Numbering = { pattern: 'F-{AAAA}-{NNNN}', next: 42, yearly: true, year: 2026 };

/** Le profil d'une entreprise française : vendeur, un IBAN, échéance à 30 jours. */
function profil(): CompanyProfile {
  const p = defaultCompany();
  p.seller = {
    ...p.seller,
    name: 'Atelier Test SAS',
    siren: '443061841',
    address: {
      ...p.seller.address,
      line1: '1 rue de la Paix',
      postCode: '75002',
      city: 'Paris',
      countryCode: 'FR',
    },
  };
  p.paymentMeans = [
    { ...p.paymentMeans[0]!, typeCode: '58', iban: 'FR7630006000011234567890189', bic: 'AGRIFRPP' },
  ];
  p.defaults = { ...p.defaults, paymentDays: 30, vat: 'S:20', currency: 'EUR' };
  return p;
}

const apparence = (): ApparenceEmise => defaultAppearance() as ApparenceEmise;

/** Le corps d'exemple du § 6 de la spec. */
const exemple = () => ({
  type: 'facture',
  date: '2026-12-14',
  echeance: '2027-01-13',
  devise: 'EUR',
  nature: 'services',
  langue: 'fr',
  client: {
    nom: 'Atelier Durand SARL',
    siren: '123456789',
    tva: 'FR12123456789',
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
});

function lire(corps: unknown) {
  const r = lireDemande(corps);
  if (!r.ok) throw new Error(`refusé : ${r.champ} — ${r.message}`);
  return r.demande;
}

function traduit(corps: unknown, app: ApparenceEmise | null = apparence()) {
  const r = traduire(lire(corps), profil(), numerotation, app, AUJOURDHUI);
  if (!r.ok) throw new Error(`anomalies : ${JSON.stringify(r.anomalies)}`);
  return r.t;
}

describe('contrat de POST /v1/factures', () => {
  it("l'exemple de la spec", () => {
    const t = traduit(exemple());
    expect(t.invoice.typeCode).toBe('380');
    expect(t.invoice.lines).toHaveLength(2);
    expect(t.invoice.totals.taxExclusiveAmount).toBe(138000);
    expect(t.invoice.totals.taxTotalAmount).toBe(27600);
    expect(t.invoice.totals.taxInclusiveAmount).toBe(165600);
    expect(t.invoice.seller.siren).toBe('443061841');
    expect(t.invoice.seller.name).toBe('Atelier Test SAS');
    expect(t.invoice.buyer.name).toBe('Atelier Durand SARL');
    expect(t.invoice.buyer.address.postCode).toBe('69003');
    expect(t.invoice.references?.purchaseOrder).toBe('CMD-2026-118');
    expect(t.invoice.notes?.[0]?.text).toBe('Merci pour votre confiance.');
    expect(t.invoice.paymentTerms?.dueDate).toBe('2027-01-13');
    expect(t.form.id).toBe('F-2026-0042');
    expect(t.acheteur.name).toBe('Atelier Durand SARL');
  });

  it('montants hors contrat', () => {
    for (const prix of [120, '120.005', '1e3']) {
      const corps = exemple();
      (corps.lignes[0] as { prix_unitaire_ht: unknown }).prix_unitaire_ht = prix;
      const r = lireDemande(corps);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.champ).toBe('lignes.0.prix_unitaire_ht');
    }
  });

  it('champ inconnu', () => {
    const r = lireDemande({ ...exemple(), client_id: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.champ).toBe('client_id');
  });

  it('valeurs par défaut', () => {
    const { date, echeance, devise, type, ...reste } = exemple();
    const t = traduit(reste);
    expect(t.invoice.issueDate).toBe(AUJOURDHUI);
    expect(t.invoice.paymentTerms?.dueDate).toBe('2027-01-13');
    expect(t.invoice.currency).toBe('EUR');
    expect(t.invoice.typeCode).toBe('380');
  });

  it('unités', () => {
    const unite = (u: string) => {
      const corps = exemple();
      corps.lignes[0]!.unite = u;
      return corps;
    };
    expect(traduit(unite('forfait')).invoice.lines[0]?.unitCode).toBe('C62');
    expect(traduit(unite('mois')).invoice.lines[0]?.unitCode).toBe('MON');
    expect(traduit(unite('HUR')).invoice.lines[0]?.unitCode).toBe('HUR');
    const r = traduire(lire(unite('pièce')), profil(), numerotation, apparence(), AUJOURDHUI);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.anomalies[0]?.path).toBe('lignes.0.unite');
  });

  it('TVA', () => {
    const tva = (v: unknown) => {
      const corps = exemple();
      (corps.lignes[0] as { tva: unknown }).tva = v;
      return corps;
    };
    expect(traduit(tva('5.5')).form.lines[0]?.vat).toBe('S:5.5');
    expect(traduit(tva('0')).invoice.lines[0]?.tax.category).toBe('Z');
    const t = traduit(tva({ categorie: 'E', motif: 'Article 261 du CGI' }));
    expect(t.invoice.lines[0]?.tax.category).toBe('E');
    expect(t.form.exemptions.E.reason).toBe('Article 261 du CGI');
    expect(lireDemande(tva('7')).ok).toBe(false);
  });

  it('avoir', () => {
    const sans = lireDemande({ ...exemple(), type: 'avoir' });
    expect(sans.ok).toBe(false);
    if (!sans.ok) expect(sans.champ).toBe('facture_origine');
    const t = traduit({ ...exemple(), type: 'avoir', facture_origine: 'F-2026-0010' });
    expect(t.invoice.typeCode).toBe('381');
    expect(t.invoice.references?.precedingInvoices?.[0]?.id).toBe('F-2026-0010');
    // facture_origine n'a de sens que sur un avoir
    const inutile = lireDemande({ ...exemple(), facture_origine: 'F-2026-0010' });
    expect(inutile.ok).toBe(false);
  });

  it('nature', () => {
    expect(traduit({ ...exemple(), nature: 'biens' }).invoice.operationCategory).toBe('goods');
    expect(traduit({ ...exemple(), nature: 'mixte' }).invoice.operationCategory).toBe('mixed');
  });

  it('langue', () => {
    const app = { ...apparence(), language: 'fr' as const };
    expect(traduit({ ...exemple(), langue: 'en' }, app).appearance.language).toBe('en');
    expect(traduit(exemple(), app).appearance.language).toBe('fr');
    const { langue, ...sans } = exemple();
    expect(traduit(sans, { ...app, language: 'en' }).appearance.language).toBe('en');
    expect(traduit(sans, null).appearance.language).toBe('fr');
  });

  it('adresse électronique par défaut : le SIREN en 0225', () => {
    const t = traduit(exemple());
    expect(t.invoice.buyer.electronicAddress).toEqual({ value: '123456789', scheme: '0225' });
    expect(t.invoice.buyer.consumer).not.toBe(true);
    const { siren, ...sansSiren } = exemple().client;
    expect(traduit({ ...exemple(), client: sansSiren }).invoice.buyer.electronicAddress).toBe(
      undefined,
    );
  });

  it('adresse électronique du vendeur par défaut : son SIREN en 0225', () => {
    expect(traduit(exemple()).invoice.seller.electronicAddress).toEqual({
      value: '443061841',
      scheme: '0225',
    });
    // Une adresse déjà au profil est gardée telle quelle.
    const p = profil();
    p.seller.electronicAddress = { value: '443061841_COMPTA', scheme: '0225' };
    const r = traduire(lire(exemple()), p, numerotation, apparence(), AUJOURDHUI);
    if (!r.ok) throw new Error('anomalies');
    expect(r.t.invoice.seller.electronicAddress).toEqual({
      value: '443061841_COMPTA',
      scheme: '0225',
    });
  });

  it('adresse électronique explicite', () => {
    const avec = (adresse_electronique: unknown) => ({
      ...exemple(),
      client: { ...exemple().client, adresse_electronique },
    });
    const t = traduit(avec({ valeur: '123456789_COMPTA', schema: '0225' }));
    expect(t.invoice.buyer.electronicAddress).toEqual({
      value: '123456789_COMPTA',
      scheme: '0225',
    });
    expect(
      traduit(avec({ valeur: 'compta@exemple.be', schema: 'EM' })).invoice.buyer.electronicAddress,
    ).toEqual({ value: 'compta@exemple.be', scheme: 'EM' });
    const inconnu = lireDemande(avec({ valeur: 'x', schema: '9999' }));
    expect(inconnu.ok).toBe(false);
    if (!inconnu.ok) expect(inconnu.champ).toBe('client.adresse_electronique.schema');
    const vide = lireDemande(avec({ valeur: '', schema: 'EM' }));
    expect(vide.ok).toBe(false);
    if (!vide.ok) expect(vide.champ).toBe('client.adresse_electronique.valeur');
    const enTrop = lireDemande(avec({ valeur: 'x', schema: 'EM', autre: 1 }));
    expect(enTrop.ok).toBe(false);
  });

  it('particulier', () => {
    const { siren, tva, ...client } = exemple().client;
    const t = traduit({ ...exemple(), client: { ...client, particulier: true } });
    expect(t.invoice.buyer.consumer).toBe(true);
    expect(t.invoice.buyer.electronicAddress).toBe(undefined);
    expect(lireDemande({ ...exemple(), client: { ...client, particulier: 'oui' } }).ok).toBe(false);
  });

  it('paiement, dates et formats', () => {
    expect(lireDemande({ ...exemple(), paiement: { date: '2026-12-14', moyen: 'carte' } }).ok).toBe(
      true,
    );
    expect(
      lireDemande({ ...exemple(), paiement: { date: '2026-12-14', moyen: 'bitcoin' } }).ok,
    ).toBe(false);
    const r = lireDemande({ ...exemple(), date: '2026-02-30' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.champ).toBe('date');
    expect(lireDemande({ ...exemple(), lignes: [] }).ok).toBe(false);
    const q = exemple();
    q.lignes[0]!.quantite = '1.00005';
    expect(lireDemande(q).ok).toBe(false);
  });

  it('erreurs de construction avec le chemin du contrat', () => {
    // 1.2345 est admis par le contrat (2 décimales) mais le prix à 4 décimales du Studio le
    // serait aussi : on force une erreur de TVA impossible par un prix négatif (refusé au build).
    const corps = exemple();
    corps.lignes[1]!.prix_unitaire_ht = '-15.00';
    const r = traduire(lire(corps), profil(), numerotation, apparence(), AUJOURDHUI);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.anomalies[0]?.path).toBe('lignes.1.prix_unitaire_ht');
  });

  it('montant trop grand : une erreur du contrat, jamais une exception', () => {
    const corps = exemple();
    corps.lignes[0]!.quantite = '999999999';
    corps.lignes[0]!.prix_unitaire_ht = '999999999999.99';
    const r = traduire(lire(corps), profil(), numerotation, apparence(), AUJOURDHUI);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.anomalies[0]?.code).toBe('CORPS');
      expect(r.anomalies[0]?.path).toMatch(/^lignes(\.0\.|$)/);
    }
  });

  it('total du document trop grand : plusieurs lignes chacune sous la limite', () => {
    const corps = exemple();
    corps.lignes = Array.from({ length: 1000 }, () => ({
      libelle: 'x',
      quantite: '9999999',
      unite: 'C62',
      prix_unitaire_ht: '99999999999.99',
      tva: '20',
    }));
    const r = traduire(lire(corps), profil(), numerotation, apparence(), AUJOURDHUI);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.anomalies[0]?.path).toBe('lignes');
  });
});
