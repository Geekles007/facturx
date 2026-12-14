/**
 * L'Edge Function `emettre` contre la pile locale (spec § 7, § 11, § 13 et § 14). Chaque test crée
 * ses comptes ; la date du jour est celle de Paris, comme pour la fonction.
 *
 * Avec `VERAPDF=1`, le PDF du cas nominal passe aussi par veraPDF (`scripts/verapdf`, Docker).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Invoice, IsoDate } from 'facturx-sdk';
import { extractInvoice } from 'facturx-sdk/pdf';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { toPortableJson } from '../../../site-src/shared/portable.ts';
import { aujourdhuiParis } from '../../src/routes/regles.ts';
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
  deposerFichier,
  factureDeTest,
  lister,
  NUMERO_PROPOSE,
  telecharger,
} from './harnais.ts';
import { premier } from './outils.ts';

beforeAll(() => demarrer());
afterAll(arreter);

type Compte = Awaited<ReturnType<typeof creerCompte>>;
// biome-ignore lint/suspicious/noExplicitAny: corps de réponse JSON, lu champ par champ par les assertions
type Corps = Record<string, any>;

const aujourdhui = () => aujourdhuiParis(new Date());

/**
 * Émet `facture` depuis un brouillon neuf de l'entreprise (ou `options.brouillon`), avec l'apparence
 * par défaut ; rend le statut, le corps de la réponse et le brouillon employé.
 */
async function emettre(
  compte: Compte,
  facture: Invoice = factureDeTest(),
  options: {
    brouillon?: { id: string; version: number };
    appearance?: Record<string, unknown>;
    enTetes?: Record<string, string>;
    clientId?: string;
  } = {},
): Promise<{ status: number; corps: Corps; brouillon: { id: string; version: number } }> {
  const brouillon = options.brouillon ?? (await brouillonDeTest(compte.entrepriseId));
  const reponse = await appeler(
    'emettre',
    compte.cookie,
    {
      brouillonId: brouillon.id,
      version: brouillon.version,
      invoice: facture,
      appearance: options.appearance ?? apparenceDeTest(),
      clientId: options.clientId,
    },
    options.enTetes,
  );
  return { status: reponse.status, corps: await reponse.json(), brouillon };
}

function numerotation(entrepriseId: string): Promise<{ prochain: number; annee: number }> {
  return base(async (sql) => {
    const n = premier(
      await sql<{ prochain: number; annee: number }[]>`
      select prochain, annee from numerotation where entreprise_id = ${entrepriseId}`,
    );
    return { prochain: n.prochain, annee: n.annee };
  });
}

function nombreDeFactures(entrepriseId: string): Promise<number> {
  return base(async (sql) => {
    const n = premier(
      await sql<{ n: number }[]>`
      select count(*)::int as n from factures where entreprise_id = ${entrepriseId}`,
    );
    return n.n;
  });
}

/**
 * Des factures émises aujourd'hui, écrites directement en base sous ces numéros (sans PDF déposé) :
 * de quoi remplir l'heure ou occuper un numéro.
 */
function insererFactures(compte: Compte, numeros: string[]): Promise<unknown> {
  return base(
    (sql) => sql`
      insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                            ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                            origine, emise_par)
      select ${compte.entrepriseId}, n, '380', (now() at time zone 'Europe/Paris')::date, 'Client',
             'EUR', 100, 120, 120, '{}', '{}', '{}',
             ${compte.entrepriseId}::text || '/ecrite-' || n || '.pdf', '0', 'emise', ${compte.userId}
        from jsonb_array_elements_text(${JSON.stringify(numeros)}::text::jsonb) n`,
  );
}

/** Les noms (`BaseFont`) des polices embarquées dans un PDF. */
async function policesDuPdf(pdf: Uint8Array): Promise<string[]> {
  const document = await PDFDocument.load(pdf);
  const noms: string[] = [];
  for (const [, objet] of document.context.enumerateIndirectObjects()) {
    if (objet instanceof PDFDict && objet.get(PDFName.of('Type')) === PDFName.of('Font')) {
      noms.push(String(objet.get(PDFName.of('BaseFont'))));
    }
  }
  return noms;
}

function brouillonExiste(id: string): Promise<boolean> {
  return base(async (sql) => {
    const lignes = await sql`select 1 from brouillons where id = ${id}`;
    return lignes.length === 1;
  });
}

/** Le PDF passe veraPDF en PDF/A-3b : code de sortie 0 et rapport conforme. */
function verapdf(pdf: Uint8Array): void {
  const dossier = mkdtempSync(join(tmpdir(), 'facturx-verapdf-'));
  try {
    // Lisible par l'utilisateur du conteneur Docker du shim.
    chmodSync(dossier, 0o755);
    const fichier = join(dossier, 'facture.pdf');
    writeFileSync(fichier, pdf);
    chmodSync(fichier, 0o644);
    const shim = fileURLToPath(new URL('../../../scripts/verapdf', import.meta.url));
    const sortie = spawnSync(shim, ['--flavour', '3b', fichier], { encoding: 'utf8' });
    const rapport = sortie.stdout;
    const fin = `${rapport.slice(-3000)}\n${sortie.stderr.slice(-1000)}`;
    expect(sortie.status, `veraPDF sort avec le code ${sortie.status} :\n${fin}`).toEqual(0);
    expect(rapport.includes('isCompliant="true"'), `veraPDF : non conforme.\n${fin}`).toBeTruthy();
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
}

// Un PNG de 1 × 1 pixel, RVBA.
const PNG_1PX = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

it('nominal : numéro attribué, facture enregistrée, brouillon supprimé, PDF Factur-X', async () => {
  const compte = await creerCompte();
  const facture = factureDeTest();
  facture.buyer = { ...facture.buyer, contact: { email: 'compta@client-demo.fr' } };

  const { status, corps, brouillon } = await emettre(compte, facture);
  expect(status).toEqual(201);
  const numero = `F-${aujourdhui().slice(0, 4)}-0001`;
  expect(corps.numero).toEqual(numero);
  expect(corps.id).toBeDefined();

  const ligne = premier(
    await base(
      (sql) => sql`
    select entreprise_id, numero, type_code, date_emission::text, date_echeance::text, client_nom,
           client_email, devise, ht::text, ttc::text, net_a_payer::text, pdf_chemin, sdk_version,
           brouillon_id, origine, emise_par, facture_origine_id, invoice ->> 'id' as invoice_id,
           invoice ->> 'remittanceInformation' as reference, form, appearance ->> 'font' as police
      from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne).toEqual({
    entreprise_id: compte.entrepriseId,
    numero,
    type_code: '380',
    date_emission: facture.issueDate,
    date_echeance: facture.paymentTerms.dueDate,
    client_nom: 'Client Démo SARL',
    client_email: 'compta@client-demo.fr',
    devise: 'EUR',
    ht: String(facture.totals.taxExclusiveAmount),
    ttc: String(facture.totals.taxInclusiveAmount),
    net_a_payer: String(facture.totals.amountDueForPayment),
    pdf_chemin: `${compte.entrepriseId}/${corps.id}.pdf`,
    sdk_version: ligne.sdk_version,
    brouillon_id: brouillon.id,
    origine: 'emise',
    emise_par: compte.userId,
    facture_origine_id: null,
    invoice_id: numero,
    reference: numero,
    // Le formulaire du brouillon et l'apparence reçue, en objets JSON.
    form: { id: NUMERO_PROPOSE },
    police: 'geist',
  });
  expect(/^\d+\.\d+\.\d+/.test(ligne.sdk_version)).toBeTruthy();
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(2);
  expect(await brouillonExiste(brouillon.id)).toEqual(false);

  const pdf = await telecharger('factures', ligne.pdf_chemin);
  const extrait = await extractInvoice(pdf);
  expect(extrait?.invoice.id).toEqual(numero);
  expect(extrait?.invoice.remittanceInformation).toEqual(numero);
  if (process.env.VERAPDF === '1') verapdf(pdf);
});

it('rejeu : le même brouillon rend la même facture, sans en émettre une seconde', async () => {
  const compte = await creerCompte();
  const facture = factureDeTest();
  const premier = await emettre(compte, facture);
  expect(premier.status).toEqual(201);

  const second = await emettre(compte, facture, { brouillon: premier.brouillon });
  expect(second.status).toEqual(200);
  expect(second.corps).toEqual(premier.corps);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(2);
});

it('double clic : deux appels simultanés du même brouillon, une seule facture', async () => {
  const compte = await creerCompte();
  const facture = factureDeTest();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  const [a, b] = await Promise.all([
    emettre(compte, facture, { brouillon }),
    emettre(compte, facture, { brouillon }),
  ]);
  // Le second a attendu le verrou de la numérotation, puis trouvé la facture du premier.
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect(a.corps).toEqual(b.corps);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(2);
});

it('version périmée : 409 BROUILLON_MODIFIE, rien d’émis', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  // Un enregistrement depuis un autre onglet : la version passe à 2.
  await base(
    (sql) =>
      sql`update brouillons set form = ${JSON.stringify({ id: 'autre onglet' })}::text::jsonb
           where id = ${brouillon.id}`,
  );

  const { status, corps } = await emettre(compte, factureDeTest(), { brouillon });
  expect(status).toEqual(409);
  expect(corps.code).toEqual('BROUILLON_MODIFIE');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('le brouillon d’une autre entreprise ne s’émet pas : 409, rien n’est touché', async () => {
  const titulaire = await creerCompte();
  const autre = await creerCompte();
  const brouillon = await brouillonDeTest(titulaire.entrepriseId);

  const { status, corps } = await emettre(autre, factureDeTest(), { brouillon });
  expect(status).toEqual(409);
  expect(corps.code).toEqual('BROUILLON_MODIFIE');
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
  expect(await nombreDeFactures(autre.entrepriseId)).toEqual(0);
  expect((await numerotation(autre.entrepriseId)).prochain).toEqual(1);
});

it('date future : 409 DATE avec la borne admise, aucun numéro consommé', async () => {
  const compte = await creerCompte();
  const demain = decaler(aujourdhui(), 1);
  const { status, corps, brouillon } = await emettre(compte, factureDeTest(1, demain));
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DATE');
  // Aucune facture encore : la borne basse est le 1er janvier de la numérotation (annuelle par
  // défaut), l'année d'inscription.
  expect(corps.details).toEqual({ min: `${aujourdhui().slice(0, 4)}-01-01`, max: aujourdhui() });
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('date antérieure à la dernière facture : 409 DATE avec min et max', async () => {
  const compte = await creerCompte();
  expect((await emettre(compte, factureDeTest())).status).toEqual(201);

  const hier = decaler(aujourdhui(), -1);
  const { status, corps } = await emettre(compte, factureDeTest(1, hier));
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DATE');
  expect(corps.details).toEqual({ min: aujourdhui(), max: aujourdhui() });
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(2);
});

it('anomalies : 422 ANOMALIES avec les Issue du SDK, aucun numéro consommé', async () => {
  const compte = await creerCompte();
  // Ni échéance, ni moyen de paiement, ni conditions : les conditions structurées suffiraient
  // sinon à BR-CO-25, et la facture serait valide.
  const facture = { ...factureDeTest(), paymentTerms: {} } as Invoice;
  delete facture.paymentMeans;

  const { status, corps, brouillon } = await emettre(compte, facture);
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(Array.isArray(corps.details) && corps.details.length > 0).toBeTruthy();
  for (const issue of corps.details) {
    expect(typeof issue.code).toEqual('string');
    expect(typeof issue.path).toEqual('string');
  }
  expect(
    corps.details.some((i: Corps) => i.code === 'BR-CO-25' && i.path === 'paymentTerms'),
  ).toBeTruthy();
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('émissions simultanées : cinq numéros distincts et consécutifs', async () => {
  const compte = await creerCompte();
  const reponses = await Promise.all(Array.from({ length: 5 }, () => emettre(compte)));
  expect(reponses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  const annee = aujourdhui().slice(0, 4);
  expect(reponses.map((r) => r.corps.numero).sort()).toEqual(
    [1, 2, 3, 4, 5].map((n) => `F-${annee}-000${n}`),
  );
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(6);
});

it('première facture de l’année : F-2027-0001 après F-2026-0137', async () => {
  const compte = await creerCompte();
  // La numérotation reprise à 137 en 2026 (l'année ne change que sous le drapeau de l'émission).
  await base((sql) =>
    sql.begin(async (tx) => {
      await tx`set local facturx.emission = 'on'`;
      await tx`update numerotation set annee = 2026, prochain = 137
                where entreprise_id = ${compte.entrepriseId}`;
    }),
  );

  const decembre = await emettre(compte, factureDeTest(1, '2026-12-31'), {
    enTetes: { 'x-facturx-aujourdhui': '2026-12-31' },
  });
  expect(decembre.status).toEqual(201);
  expect(decembre.corps.numero).toEqual('F-2026-0137');
  expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 138, annee: 2026 });

  // Le 2 janvier est admis après une facture du 31 décembre, et le rang repart à 1.
  const janvier = await emettre(compte, factureDeTest(1, '2027-01-02'), {
    enTetes: { 'x-facturx-aujourdhui': '2027-01-02' },
  });
  expect(janvier.status).toEqual(201);
  expect(janvier.corps.numero).toEqual('F-2027-0001');
  expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 2, annee: 2027 });
});

it('numérotation annuelle : pas de facture datée avant le 1er janvier de son année', async () => {
  const compte = await creerCompte();
  // Un compte dont la numérotation est déjà en 2027, sans facture encore (Ruling 30). Admise, une
  // facture du 30 décembre prendrait F-2026-0001, et la série 2027 commencerait à 0002.
  await base((sql) =>
    sql.begin(async (tx) => {
      await tx`set local facturx.emission = 'on'`;
      await tx`update numerotation set annee = 2027 where entreprise_id = ${compte.entrepriseId}`;
    }),
  );

  const { status, corps, brouillon } = await emettre(compte, factureDeTest(1, '2026-12-30'), {
    enTetes: { 'x-facturx-aujourdhui': '2027-01-03' },
  });
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DATE');
  expect(corps.details).toEqual({ min: '2027-01-01', max: '2027-01-03' });
  expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 1, annee: 2027 });
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('avoir : la facture citée doit être de l’entreprise, puis facture_origine_id', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  const etrangere = await emettre(autre, factureDeTest());
  expect(etrangere.status).toEqual(201);

  const avoirDe = (numero: string): Invoice => ({
    ...factureDeTest(),
    typeCode: '381',
    references: { precedingInvoices: [{ id: numero, issueDate: aujourdhui() as IsoDate }] },
  });

  // Le numéro existe, mais dans une autre entreprise.
  const refus = await emettre(compte, avoirDe(etrangere.corps.numero));
  expect(refus.status).toEqual(422);
  expect(refus.corps.code).toEqual('ANOMALIES');
  expect(refus.corps.details[0].path).toEqual('references.precedingInvoices[0].id');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);

  // La même chaîne de numéro, émise cette fois par l'entreprise elle-même.
  const propre = await emettre(compte, factureDeTest());
  expect(propre.corps.numero).toEqual(etrangere.corps.numero);
  const avoir = await emettre(compte, avoirDe(propre.corps.numero));
  expect(avoir.status).toEqual(201);
  const ligne = premier(
    await base(
      (sql) => sql`
    select type_code, facture_origine_id from factures where id = ${avoir.corps.id}`,
    ),
  );
  expect(ligne).toEqual({ type_code: '381', facture_origine_id: propre.corps.id });
});

it('avoir dans une autre devise que la facture citée : 422 AVOIR_DEVISE, aucun numéro consommé', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  // Une facture en EUR de l'entreprise, et le même numéro, en USD, dans une autre entreprise.
  await insererFactures(compte, ['AD-EUR-1']);
  await base(
    (sql) => sql`
      insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                            ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                            origine, emise_par)
      values (${autre.entrepriseId}, 'AD-USD-1', '380', (now() at time zone 'Europe/Paris')::date,
              'Client', 'USD', 100, 120, 120, '{}', '{}', '{}',
              ${autre.entrepriseId}::text || '/ecrite.pdf', '0', 'emise', ${autre.userId})`,
  );
  const avoirEn = (devise: string, numero: string): Invoice => ({
    ...factureDeTest(),
    typeCode: '381',
    currency: devise,
    references: { precedingInvoices: [{ id: numero, issueDate: aujourdhui() as IsoDate }] },
  });

  const { status, corps, brouillon } = await emettre(compte, avoirEn('USD', 'AD-EUR-1'));
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details.length).toEqual(1);
  expect(corps.details[0].code).toEqual('AVOIR_DEVISE');
  expect(corps.details[0].path).toEqual('currency');
  expect(corps.details[0].message.includes('AD-EUR-1')).toBeTruthy();
  // Rien d'émis, rien de consommé, le brouillon intact.
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);

  // Un avoir qui cite le numéro d'une autre entreprise : la devise de celle-ci ne transparaît pas, la
  // facture est inconnue (ORIGINE), comme si le numéro n'existait nulle part.
  const etrangere = await emettre(compte, avoirEn('EUR', 'AD-USD-1'));
  expect(etrangere.status).toEqual(422);
  expect(etrangere.corps.details.map((i: Corps) => i.code)).toEqual(['ORIGINE']);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('avoir qui cite 70 000 factures : la devise se contrôle en une requête, sans limite de paramètres', async () => {
  const compte = await creerCompte();
  await insererFactures(compte, ['AD-EUR-1']);
  // Une liste dépliée (`in (…)`) compterait un paramètre par numéro : Postgres n'en admet que
  // 65 535 par requête, et ce serait un 500.
  const citees = Array.from({ length: 70_000 }, (_, i) => ({
    id: i === 69_999 ? 'AD-EUR-1' : `X-${i}`,
    issueDate: aujourdhui() as IsoDate,
  }));
  const avoir: Invoice = {
    ...factureDeTest(),
    typeCode: '381',
    currency: 'USD',
    references: { precedingInvoices: citees },
  };
  const { status, corps } = await emettre(compte, avoir);
  expect(status).toEqual(422);
  expect(corps.details[0].code).toEqual('AVOIR_DEVISE');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('adresse non confirmée : 403 NON_CONFIRME', async () => {
  const compte = await creerCompte();
  // La session reste valable ; c'est l'adresse qui ne l'est plus (la base des comptes le dit).
  await base(
    (sql) => sql`update utilisateurs set email_verifie = false where id = ${compte.userId}`,
  );

  const { status, corps } = await emettre(compte);
  expect(status).toEqual(403);
  expect(corps.code).toEqual('NON_CONFIRME');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('sans jeton, ou avec un jeton refusé : 401 SESSION', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  const corps = {
    brouillonId: brouillon.id,
    version: brouillon.version,
    invoice: factureDeTest(),
    appearance: apparenceDeTest(),
  };
  // Sans cookie, avec un cookie qui n'est pas une session, avec un jeton de session altéré.
  const temoin = compte.cookie.replace(/=[^;]*/, (v) => `${v.slice(0, -4)}AAAA`);
  for (const cookie of [
    '',
    'facturx_connecte=1',
    '__Secure-facturx.session_token=faux.faux',
    temoin,
  ]) {
    const reponse = await appeler('emettre', cookie, corps);
    expect(reponse.status).toEqual(401);
    const erreur = await reponse.json();
    expect(erreur.code).toEqual('SESSION');
    expect(typeof erreur.message).toEqual('string');
  }
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('logo invalide : un fichier qui n’est pas un PNG donne 422 FICHIER', async () => {
  const compte = await creerCompte();
  await deposerFichier(
    `${compte.entrepriseId}/logo-faux`,
    new TextEncoder().encode('pas un PNG'),
    'image/png',
  );
  const appearance = {
    ...apparenceDeTest(),
    logo: { key: 'logo-faux', type: 'png', position: 'left', height: 44, name: 'logo.png' },
  };

  const { status, corps, brouillon } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('FICHIER');
  expect(corps.details[0].path).toEqual('appearance.logo');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('logo PNG de l’entreprise : la facture est émise avec lui', async () => {
  const compte = await creerCompte();
  await deposerFichier(`${compte.entrepriseId}/logo-vrai`, PNG_1PX, 'image/png');
  const appearance = {
    ...apparenceDeTest(),
    logo: { key: 'logo-vrai', type: 'png', position: 'right', height: 30, name: 'logo.png' },
  };

  const { status, corps } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(201);
  const pdf = await telecharger('factures', `${compte.entrepriseId}/${corps.id}.pdf`);
  expect((await extractInvoice(pdf))?.invoice.id).toEqual(corps.numero);
});

it('le logo d’une autre entreprise ne se lit pas par un chemin relatif : 422 FICHIER', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  await deposerFichier(`${autre.entrepriseId}/logo-vrai`, PNG_1PX, 'image/png');
  // Le client de service passe outre la RLS : la clé doit rester dans le dossier de l'entreprise.
  const appearance = {
    ...apparenceDeTest(),
    logo: {
      key: `../${autre.entrepriseId}/logo-vrai`,
      type: 'png',
      position: 'left',
      height: 44,
      name: 'logo.png',
    },
  };

  const { status, corps } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(422);
  expect(corps.details[0].code).toEqual('FICHIER');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('libellés : seuls ceux que le Studio laisse renommer s’appliquent', async () => {
  const compte = await creerCompte();
  // `page` est une fonction de la pagination, `invoice` la table des titres : une chaîne à leur
  // place casserait le rendu. Le libellé du vendeur, lui, se renomme.
  const appearance = {
    ...apparenceDeTest(),
    labels: { page: 'Page', invoice: 'Titre', seller: 'Prestataire' },
  };
  const { status } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(201);
});

it('un caractère absent de la police : 422, et non une erreur du serveur', async () => {
  const compte = await creerCompte();
  const facture = factureDeTest();
  facture.lines = [{ ...premier(facture.lines), name: 'Licorne 🦄' }];

  const { status, corps, brouillon } = await emettre(compte, facture);
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('GLYPH_MISSING');
  expect(corps.details[0].path).toEqual('appearance.font');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('limite : la 61e émission de l’heure rend 429 LIMITE sans consommer de numéro', async () => {
  const compte = await creerCompte();
  // 60 émissions dans l'heure, écrites directement : bien plus rapide que 60 appels.
  await insererFactures(
    compte,
    Array.from({ length: 60 }, (_, i) => `L-${i + 1}`),
  );

  const { status, corps, brouillon } = await emettre(compte);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  const reessayer = Date.parse(corps.details.reessayerApres);
  expect(reessayer > Date.now() && reessayer <= Date.now() + 3_600_000).toBeTruthy();
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(60);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('client de la facture : retenu s’il est de l’entreprise, null sinon, sans erreur', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  for (const [entrepriseId, id] of [
    [compte.entrepriseId, 'u-client-propre'],
    [autre.entrepriseId, 'u-client-autre'],
  ] as [string, string][]) {
    await base(
      (sql) => sql`insert into clients (id, entreprise_id, party, nom)
                   values (${id}, ${entrepriseId}, '{}'::jsonb, 'Client Démo SARL')`,
    );
  }

  // Un client de l'entreprise, un uid inconnu, le client d'une autre entreprise.
  const cas: [string, string | null][] = [
    ['u-client-propre', 'u-client-propre'],
    ['u-inconnu', null],
    ['u-client-autre', null],
  ];
  for (const [clientId, attendu] of cas) {
    const { status, corps } = await emettre(compte, factureDeTest(), { clientId });
    expect(status).toEqual(201);
    const ligne = premier(
      await base((sql) => sql`select client_id from factures where id = ${corps.id}`),
    );
    expect(ligne.client_id).toEqual(attendu);
  }
});

it('jeton valide d’un compte qui n’est membre d’aucune entreprise : 403 DROITS', async () => {
  const compte = await creerCompte();
  await base((sql) => sql`delete from membres where user_id = ${compte.userId}`);

  const { status, corps } = await emettre(compte);
  expect(status).toEqual(403);
  expect(corps.code).toEqual('DROITS');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

// Avant le Ruling 55, ce cas rendait 409 `DOUBLON` (« relevez le prochain numéro ») : le numéro
// attribué est désormais le premier libre, et la numérotation repart après lui.
it('numéro déjà présent dans l’entreprise : le premier numéro libre est attribué', async () => {
  const compte = await creerCompte();
  // Le numéro que la numérotation attribuerait, déjà pris (import, gabarit changé).
  const annee = aujourdhui().slice(0, 4);
  await insererFactures(compte, [`F-${annee}-0001`]);

  const { status, corps } = await emettre(compte);
  expect(status).toEqual(201);
  expect(corps.numero).toEqual(`F-${annee}-0002`);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(3);
});

/**
 * Des factures importées, datées de `date`, sous les numéros `F-<annee>-<rang>` de `premier` à
 * `dernier` (une seule requête) : ce que l'import des données locales laisse dans le compte.
 */
function importerRangs(
  compte: Compte,
  annee: number,
  premier: number,
  dernier: number,
  date: string,
): Promise<unknown> {
  return base(
    (sql) => sql`
      insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                            ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                            origine, emise_par)
      select ${compte.entrepriseId},
             'F-' || ${annee}::text || '-' || lpad(i::text, greatest(4, length(i::text)), '0'),
             '380', ${date}::date, 'Client', 'EUR', 100, 120, 120, '{}', '{}', '{}',
             ${compte.entrepriseId}::text || '/importee-' || i || '.pdf', '0', 'importee',
             ${compte.userId}
        from generate_series(${premier}::int, ${dernier}::int) i`,
  );
}

/** Une numérotation encore en 2026 (l'année ne change que sous le drapeau de l'émission). */
function numerotationEn2026(compte: Compte): Promise<unknown> {
  return base((sql) =>
    sql.begin(async (tx) => {
      await tx`set local facturx.emission = 'on'`;
      await tx`update numerotation set annee = 2026, prochain = 1
                where entreprise_id = ${compte.entrepriseId}`;
    }),
  );
}

it('année du serveur en retard sur les factures importées : le numéro suivant les importées (Ruling 55)', async () => {
  const compte = await creerCompte();
  await numerotationEn2026(compte);
  // Importées en 2027 avant toute émission : la numérotation du serveur est restée en 2026, et la
  // première émission de 2027 repart à 1 (remise à zéro annuelle).
  await importerRangs(compte, 2027, 1, 3, '2027-01-05');

  const { status, corps } = await emettre(compte, factureDeTest(1, '2027-01-06'), {
    enTetes: { 'x-facturx-aujourdhui': '2027-01-06' },
  });
  expect(status).toEqual(201);
  expect(corps.numero).toEqual('F-2027-0004');
  expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 5, annee: 2027 });
});

it('numéros pris au-delà d’un lot de recherche : le premier libre, plus loin', async () => {
  const compte = await creerCompte();
  await numerotationEn2026(compte);
  await importerRangs(compte, 2027, 1, 150, '2027-01-05');

  const { status, corps } = await emettre(compte, factureDeTest(1, '2027-01-06'), {
    enTetes: { 'x-facturx-aujourdhui': '2027-01-06' },
  });
  expect(status).toEqual(201);
  expect(corps.numero).toEqual('F-2027-0151');
  expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 152, annee: 2027 });
});

it('borne de la recherche épuisée : 409 DOUBLON, aucun numéro consommé', async () => {
  const compte = await creerCompte();
  await numerotationEn2026(compte);
  // 100 lots de 100 rangs, tous pris.
  await importerRangs(compte, 2027, 1, 10_000, '2027-01-05');
  try {
    const { status, corps, brouillon } = await emettre(compte, factureDeTest(1, '2027-01-06'), {
      enTetes: { 'x-facturx-aujourdhui': '2027-01-06' },
    });
    expect(status).toEqual(409);
    expect(corps.code).toEqual('DOUBLON');
    expect(corps.details).toEqual({ numero: 'F-2027-0001', compteur: true });
    expect(await numerotation(compte.entrepriseId)).toEqual({ prochain: 1, annee: 2026 });
    expect(await brouillonExiste(brouillon.id)).toEqual(true);
  } finally {
    // Dix mille lignes de test ne restent pas sur la pile : la transaction de purge les efface.
    await base((sql) =>
      sql.begin(async (tx) => {
        await tx`set local facturx.purge = 'on'`;
        await tx`delete from factures where entreprise_id = ${compte.entrepriseId}`;
      }),
    );
  }
});

it('gabarit sans compteur, son numéro pris : 409 DOUBLON, `compteur: false`', async () => {
  const compte = await creerCompte();
  // Un gabarit sans `{N…}` ne donne qu'un numéro : la première émission le prend.
  await base(
    (sql) =>
      sql`update numerotation set gabarit = 'UNIQUE' where entreprise_id = ${compte.entrepriseId}`,
  );
  const premiere = await emettre(compte);
  expect(premiere.status).toEqual(201);
  expect(premiere.corps.numero).toEqual('UNIQUE');

  const { status, corps, brouillon } = await emettre(compte);
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DOUBLON');
  expect(corps.details).toEqual({ numero: 'UNIQUE', compteur: false });
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('corps qui n’est pas du JSON : 422 ANOMALIES, Issue CORPS', async () => {
  const compte = await creerCompte();
  const reponse = await appelerTexte('emettre', compte.cookie, 'pas du JSON');
  expect(reponse.status).toEqual(422);
  const corps = await reponse.json();
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('CORPS');
});

it('corps de plus de 10 Mio : 413 ANOMALIES, Issue CORPS', async () => {
  const compte = await creerCompte();
  const reponse = await appelerTexte('emettre', compte.cookie, 'x'.repeat(10 * 1024 * 1024 + 1));
  expect(reponse.status).toEqual(413);
  const corps = await reponse.json();
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('CORPS');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('référence de paiement distincte du numéro proposé : laissée telle quelle', async () => {
  const compte = await creerCompte();
  const facture = { ...factureDeTest(), remittanceInformation: 'CLIENT-REF-42' };

  const { status, corps } = await emettre(compte, facture);
  expect(status).toEqual(201);
  const ligne = premier(
    await base(
      (sql) => sql`
    select invoice ->> 'id' as numero, invoice ->> 'remittanceInformation' as reference
      from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne).toEqual({ numero: corps.numero, reference: 'CLIENT-REF-42' });
});

it('police importée : lue dans fichiers et embarquée ; absente, 422 FICHIER', async () => {
  const compte = await creerCompte();
  // Inter, que l'apparence ne désigne pas : la police du PDF ne peut venir que du fichier importé.
  const inter = new Uint8Array(
    readFileSync(fileURLToPath(new URL('../../polices/inter-regular.ttf', import.meta.url))),
  );
  await deposerFichier(`${compte.entrepriseId}/font-importee`, inter, 'font/ttf');
  const appearance = {
    ...apparenceDeTest(),
    font: 'custom',
    customFont: { regularKey: 'font-importee', name: 'Inter importée' },
  };

  const { status, corps } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(201);
  const polices = await policesDuPdf(
    await telecharger('factures', `${compte.entrepriseId}/${corps.id}.pdf`),
  );
  expect(
    polices.length > 0 && polices.every((nom) => nom.includes('Inter')),
    String(polices),
  ).toBeTruthy();

  const absente = await emettre(compte, factureDeTest(), {
    appearance: { ...appearance, customFont: { regularKey: 'font-absente', name: 'Absente' } },
  });
  expect(absente.status).toEqual(422);
  expect(absente.corps.details[0].code).toEqual('FICHIER');
  expect(absente.corps.details[0].path).toEqual('appearance.customFont');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(2);
});

it('logo de plus de 1 Mo : le bucket l’accepte, l’émission le refuse (422 FICHIER)', async () => {
  const compte = await creerCompte();
  // 1,5 Mio, signature PNG en tête : seul le plafond du logo le refuse (le bucket admet 2 Mio).
  const lourd = new Uint8Array(1.5 * 1024 * 1024);
  lourd.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await deposerFichier(`${compte.entrepriseId}/logo-lourd`, lourd, 'image/png');
  const appearance = {
    ...apparenceDeTest(),
    logo: { key: 'logo-lourd', type: 'png', position: 'left', height: 44, name: 'logo.png' },
  };

  const { status, corps } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(422);
  expect(corps.details[0].code).toEqual('FICHIER');
  expect(corps.details[0].path).toEqual('appearance.logo');
  expect(corps.details[0].message.includes('1 Mo'), corps.details[0].message).toBeTruthy();
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

/**
 * Un PNG réduit à sa signature, à son en-tête IHDR et à IEND (`emettre` en parcourt les blocs) : il
 * le refuse avant de le décoder. `blocs` s'insère entre les deux (type, données ; CRC nul).
 */
function pngEntete(
  largeur: number,
  hauteur: number,
  blocs: { type: string; donnees: number[] }[] = [],
): Uint8Array {
  const bloc = (type: string, donnees: number[]) => {
    const o = new Uint8Array(12 + donnees.length);
    new DataView(o.buffer).setUint32(0, donnees.length);
    o.set(new TextEncoder().encode(type), 4);
    o.set(donnees, 8);
    return [...o];
  };
  const entete = new Uint8Array(13);
  const v = new DataView(entete.buffer);
  v.setUint32(0, largeur);
  v.setUint32(4, hauteur);
  entete.set([8, 6, 0, 0, 0], 8);
  return Uint8Array.from([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...bloc('IHDR', [...entete]),
    ...blocs.flatMap((b) => bloc(b.type, b.donnees)),
    ...bloc('IEND', []),
  ]);
}

it('logo de 4000 × 4000 pixels sous 1 Mo : 422 FICHIER avant le rendu, dimensions et plafond dits', async () => {
  const compte = await creerCompte();
  // Quelques octets, mais 64 millions de pixels à décoder : la mémoire d'un rendu n'y suffirait pas.
  await deposerFichier(`${compte.entrepriseId}/logo-grand`, pngEntete(4000, 4000), 'image/png');
  const appearance = {
    ...apparenceDeTest(),
    logo: { key: 'logo-grand', type: 'png', position: 'left', height: 44, name: 'logo.png' },
  };

  const { status, corps, brouillon } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('FICHIER');
  expect(corps.details[0].path).toEqual('appearance.logo');
  expect(corps.details[0].details).toEqual({
    largeur: 4000,
    hauteur: 4000,
    plafond: { largeur: 2000, hauteur: 2000 },
  });
  expect(corps.details[0].message.includes('2000 × 2000'), corps.details[0].message).toBeTruthy();
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('logo PNG à l’en-tête illisible : 422 FICHIER, comme un fichier qui n’est pas un PNG', async () => {
  const compte = await creerCompte();
  const tronque = pngEntete(300, 120).subarray(0, 20);
  await deposerFichier(`${compte.entrepriseId}/logo-tronque`, tronque, 'image/png');
  const appearance = {
    ...apparenceDeTest(),
    logo: { key: 'logo-tronque', type: 'png', position: 'left', height: 44, name: 'logo.png' },
  };

  const { status, corps } = await emettre(compte, factureDeTest(), { appearance });
  expect(status).toEqual(422);
  expect(corps.details[0].code).toEqual('FICHIER');
  expect(corps.details[0].path).toEqual('appearance.logo');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
});

it('logo PNG au second IHDR, ou animé : 422 FICHIER avant le rendu, rien de consommé', async () => {
  const compte = await creerCompte();
  const u32 = (n: number) => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  // Le décodeur de pdf-lib garde le dernier IHDR, et décode chaque image d'une animation à la taille
  // de son fcTL : le premier IHDR ne dit rien de la mémoire du rendu.
  const cas = {
    'logo-deux-ihdr': pngEntete(100, 100, [
      { type: 'IHDR', donnees: [...u32(40_000), ...u32(40_000), 8, 6, 0, 0, 0] },
    ]),
    'logo-anime': pngEntete(100, 100, [
      { type: 'acTL', donnees: [...u32(1), ...u32(0)] },
      {
        type: 'fcTL',
        donnees: [...u32(0), ...u32(40_000), ...u32(40_000), ...new Array(14).fill(0)],
      },
      { type: 'fdAT', donnees: [...u32(1), 0x78, 0x9c, 1, 2, 3] },
    ]),
  };
  for (const [cle, octets] of Object.entries(cas)) {
    await deposerFichier(`${compte.entrepriseId}/${cle}`, octets, 'image/png');
    const appearance = {
      ...apparenceDeTest(),
      logo: { key: cle, type: 'png', position: 'left', height: 44, name: 'logo.png' },
    };
    const { status, corps, brouillon } = await emettre(compte, factureDeTest(), { appearance });
    expect(status, cle).toEqual(422);
    expect(corps.details[0].code, cle).toEqual('FICHIER');
    expect(corps.details[0].path, cle).toEqual('appearance.logo');
    // Le refus de `lireFichier`, qui nomme le fichier, et non l'échec du décodeur après coup : des
    // données d'image valides n'y auraient pas échoué, et la mémoire du rendu y serait passée.
    expect(
      corps.details[0].message.includes(`Le fichier ${cle} `),
      corps.details[0].message,
    ).toBeTruthy();
    expect(await brouillonExiste(brouillon.id), cle).toEqual(true);
  }
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
});

it('texte que jsonb refuse (caractère nul, demi-substitut isolé) : 422 CORPS, rien d’émis ni déposé', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  const nul = factureDeTest();
  nul.buyer = { ...nul.buyer, name: 'Client \u0000 SARL' };
  const cas: [string, Invoice, Record<string, unknown>, string][] = [
    ['caractère nul dans la facture', nul, apparenceDeTest(), 'buyer.name'],
    [
      'demi-substitut dans l’apparence',
      factureDeTest(),
      { ...apparenceDeTest(), footer: 'a\ud800' },
      'appearance.footer',
    ],
  ];
  for (const [nom, facture, appearance, chemin] of cas) {
    const { status, corps } = await emettre(compte, facture, { brouillon, appearance });
    expect(status, nom).toEqual(422);
    expect(corps.code, nom).toEqual('ANOMALIES');
    expect(corps.details[0].code, nom).toEqual('CORPS');
    expect(corps.details[0].path, nom).toEqual(chemin);
  }
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
  expect(await lister('factures', `${compte.entrepriseId}/`)).toEqual([]);
});

it('date de l’an 0 (émission ou échéance) : 422 FORMAT-DATE, et non une erreur du serveur', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  // `isValidIsoDate` lit l'an 0 comme 1900 ; Postgres refuse `0000-01-01`.
  const echeance = factureDeTest();
  echeance.paymentTerms = { ...echeance.paymentTerms, dueDate: '0000-01-01' as IsoDate };
  const emission = { ...factureDeTest(), issueDate: '0000-01-01' as IsoDate };
  for (const [nom, facture, chemin] of [
    ['échéance', echeance, 'paymentTerms.dueDate'],
    ['émission', emission, 'issueDate'],
  ] as const) {
    const { status, corps } = await emettre(compte, facture, { brouillon });
    expect(status, nom).toEqual(422);
    expect(corps.code, nom).toEqual('ANOMALIES');
    expect(corps.details[0].code, nom).toEqual('FORMAT-DATE');
    expect(corps.details[0].path, nom).toEqual(chemin);
  }
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
});

it('clientId avec un caractère nul : 422 CORPS, rien d’émis ni déposé', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);

  const { status, corps } = await emettre(compte, factureDeTest(), {
    brouillon,
    clientId: 'u-client\u0000',
  });
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('CORPS');
  expect(corps.details[0].path).toEqual('clientId');
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
  expect(await lister('factures', `${compte.entrepriseId}/`)).toEqual([]);
});

it('facture ou apparence imbriquées sur 3 000 niveaux : 422 CORPS, rien d’émis ni déposé', async () => {
  const compte = await creerCompte();
  const brouillon = await brouillonDeTest(compte.entrepriseId);
  // Le SDK laisse passer une propriété inconnue, et la facture enregistrée la porte : `toPortableJson`
  // lèverait en l'écrivant, après le dépôt du PDF (il lève au-delà de 2 700 niveaux environ). Le corps
  // s'écrit à la main : `toPortableJson` ne sait pas l'écrire non plus. La profondeur est plafonnée à
  // 64 niveaux avant le décodage (`lireObjetPortable`) : 422 au chemin vide, quel que soit le runtime.
  const profond = `${'['.repeat(3000)}${']'.repeat(3000)}`;
  const avec = (valeur: unknown) => {
    const texte = toPortableJson(valeur);
    return `${texte.slice(0, texte.lastIndexOf('}'))},"extra":${profond}}`;
  };
  const corps = (invoice: string, appearance: string) =>
    `{"brouillonId":"${brouillon.id}","version":${brouillon.version},"invoice":${invoice},"appearance":${appearance}}`;
  const cas: [string, string][] = [
    ['invoice', corps(avec(factureDeTest()), toPortableJson(apparenceDeTest()))],
    ['appearance', corps(toPortableJson(factureDeTest()), avec(apparenceDeTest()))],
  ];
  for (const [nom, texte] of cas) {
    const reponse = await appelerTexte('emettre', compte.cookie, texte);
    expect(reponse.status, nom).toEqual(422);
    const erreur = await reponse.json();
    expect(erreur.code, nom).toEqual('ANOMALIES');
    expect(erreur.details[0].code, nom).toEqual('CORPS');
    expect(erreur.details[0].path, nom).toEqual('');
  }
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
  expect(await lister('factures', `${compte.entrepriseId}/`)).toEqual([]);
});

it('deux émissions simultanées : deux numéros consécutifs, sans doublon ni trou, et le quota horaire les compte', async () => {
  const compte = await creerCompte();
  const [a, b] = await Promise.all([emettre(compte), emettre(compte)]);
  expect([a.status, b.status]).toEqual([201, 201]);
  const annee = aujourdhui().slice(0, 4);
  expect([a.corps.numero, b.corps.numero].sort()).toEqual([`F-${annee}-0001`, `F-${annee}-0002`]);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(2);
  expect((await numerotation(compte.entrepriseId)).prochain).toEqual(3);

  // Le quota de 60 par heure compte les deux : 58 factures de plus le remplissent, la suivante est refusée.
  await insererFactures(
    compte,
    Array.from({ length: 58 }, (_, i) => `Q-${i + 1}`),
  );
  const { status, corps } = await emettre(compte);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(60);
});

it('émettre pour une autre entreprise est impossible : le brouillon d’une autre se refuse en 409 BROUILLON_MODIFIE, sans rien déposer', async () => {
  const titulaire = await creerCompte();
  const intruse = await creerCompte();
  const brouillon = await brouillonDeTest(titulaire.entrepriseId);

  const { status, corps } = await emettre(intruse, factureDeTest(), { brouillon });
  expect(status).toEqual(409);
  expect(corps.code).toEqual('BROUILLON_MODIFIE');
  // Le brouillon du titulaire est intact, et aucune des deux entreprises n'a de facture ni de PDF.
  expect(await brouillonExiste(brouillon.id)).toEqual(true);
  for (const e of [titulaire, intruse]) {
    expect(await nombreDeFactures(e.entrepriseId)).toEqual(0);
    expect((await numerotation(e.entrepriseId)).prochain).toEqual(1);
    expect(await lister('factures', `${e.entrepriseId}/`)).toEqual([]);
  }
});

/** Les `Set-Cookie` d'une réponse, par nom de cookie. */
function cookiesPoses(reponse: Response): Map<string, string> {
  return new Map(
    reponse.headers.getSetCookie().map((ligne) => [ligne.split('=')[0] as string, ligne]),
  );
}

it('session expirée : 401 SESSION, et la réponse efface le cookie témoin', async () => {
  const compte = await creerCompte();
  await base(
    (sql) =>
      sql`update sessions set expire_le = now() - interval '1 minute'
           where utilisateur_id = ${compte.userId}`,
  );
  const reponse = await appeler('emettre', `${compte.cookie}; facturx_connecte=1`, {});
  expect(reponse.status).toEqual(401);
  expect(((await reponse.json()) as Corps).code).toEqual('SESSION');
  expect(cookiesPoses(reponse).get('facturx_connecte')).toMatch(/^facturx_connecte=;.*Max-Age=0/);

  // Sans cookie témoin, il n'y a rien à effacer.
  const sans = await appeler('emettre', '', {});
  expect(sans.status).toEqual(401);
  expect(cookiesPoses(sans).has('facturx_connecte')).toEqual(false);
});

it('session ancienne : la réponse de la route porte le cookie prolongé par Better Auth', async () => {
  const compte = await creerCompte();
  // Une session de plus d'un jour (la durée de 60 jours en a 58 devant elle) est prolongée à l'usage.
  await base(
    (sql) =>
      sql`update sessions set expire_le = now() + interval '58 days'
           where utilisateur_id = ${compte.userId}`,
  );
  const reponse = await appeler('emettre', compte.cookie, {});
  // Le corps est refusé (422), la session, elle, est valide : le cookie prolongé part quand même.
  expect(reponse.status).toEqual(422);
  const poses = cookiesPoses(reponse);
  expect([...poses.keys()].some((nom) => nom.endsWith('facturx.session_token'))).toEqual(true);
  // Better Auth renouvelle aussi le témoin ; il ne l'efface pas.
  expect(poses.get('facturx_connecte') ?? '').not.toMatch(/Max-Age=0/);
});
