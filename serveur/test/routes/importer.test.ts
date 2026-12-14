/**
 * La route `importer` contre la pile locale (plan, tâche 10 ; spec § 6, § 11 et § 13) : une
 * facture émise en local entre dans le compte, lue dans son PDF Factur-X. Chaque test crée ses
 * comptes ; les PDF sont une page blanche qui porte le XML d'une facture, ce que l'import lit seul.
 */
import { type Invoice, type InvoiceTypeCode, type IsoDate, toCiiXml } from 'facturx-sdk';
import { embedFacturX, extractInvoice } from 'facturx-sdk/pdf';
import { PDFDocument } from 'pdf-lib';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { toPortableJson } from '../../../site-src/shared/portable.ts';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import {
  apparenceDeTest,
  appeler,
  appelerTexte,
  arreter,
  base,
  creerCompte,
  decaler,
  demarrer,
  factureDeTest,
  lister,
  telecharger as telechargerDe,
} from './harnais.ts';
import { premier } from './outils.ts';

beforeAll(() => demarrer());
afterAll(arreter);

type Compte = Awaited<ReturnType<typeof creerCompte>>;
// biome-ignore lint/suspicious/noExplicitAny: corps de réponse JSON, lu champ par champ par les assertions
type Corps = Record<string, any>;

/** Une facture émise en local : un numéro de la numérotation du Studio, une date passée. */
function factureLocale(numero: string, issueDate = '2025-03-14', lignes = 1): Invoice {
  return {
    ...factureDeTest(lignes, issueDate),
    id: numero,
    remittanceInformation: numero,
  };
}

/** Une page blanche : l'import ne lit que le XML embarqué. */
async function pageBlanche(): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.addPage();
  return await document.save();
}

/** Le PDF de `facture`, avec son XML Factur-X embarqué. */
async function pdfDe(facture: Invoice): Promise<Uint8Array> {
  return await embedFacturX(await pageBlanche(), { invoice: facture });
}

/** Le PDF d'un XML quelconque, tel que le SDK l'embarque (il refuse ce qui n'est pas du XML). */
async function pdfDuXml(xml: string): Promise<Uint8Array> {
  return await embedFacturX(await pageBlanche(), { xml });
}

/**
 * Le formulaire du Studio : l'import le stocke sans le lire. Il contredit exprès la facture du PDF,
 * la seule source du numéro, de la date et des montants.
 */
const FORM = { id: 'FORM-NON-LU', buyer: { name: 'Autre client' }, totals: { ttc: 1 } };

/**
 * Importe `pdf` dans le compte, avec le formulaire et l'apparence du Studio. `enTetes` s'ajoute aux
 * en-têtes (`x-facturx-aujourdhui`, l'horloge des tests).
 */
async function importer(
  compte: Compte,
  pdf: Uint8Array,
  options: { form?: unknown; appearance?: unknown; enTetes?: Record<string, string> } = {},
): Promise<{ status: number; corps: Corps }> {
  const reponse = await appeler(
    'importer',
    compte.cookie,
    { form: options.form ?? FORM, appearance: options.appearance ?? apparenceDeTest(), pdf },
    options.enTetes,
  );
  return { status: reponse.status, corps: await reponse.json() };
}

/** Importe la facture `facture` (son PDF Factur-X). */
async function importerFacture(
  compte: Compte,
  facture: Invoice,
): Promise<{ status: number; corps: Corps }> {
  return await importer(compte, await pdfDe(facture));
}

function numerotation(
  entrepriseId: string,
): Promise<{ gabarit: string; prochain: number; annuelle: boolean; annee: number }> {
  return base(async (sql) => {
    const n = premier(
      await sql<{ gabarit: string; prochain: number; annuelle: boolean; annee: number }[]>`
      select gabarit, prochain, annuelle, annee from numerotation where entreprise_id = ${entrepriseId}`,
    );
    return n;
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

/** Les noms des PDF déposés dans le dossier de l'entreprise du bucket `factures`. */
async function pdfDeposes(entrepriseId: string): Promise<string[]> {
  const chemins = await lister('factures', `${entrepriseId}/`);
  return chemins.map((chemin) => chemin.slice(entrepriseId.length + 1));
}

const telecharger = (chemin: string): Promise<Uint8Array> => telechargerDe('factures', chemin);

/**
 * Des factures du compte écrites directement en base sous ces numéros (sans PDF déposé) : de quoi
 * occuper un numéro ou remplir l'heure. `origine` : `emise` par défaut ; `ilYA` : leur âge (un
 * intervalle SQL), nul par défaut. `q` est `sql` ou une transaction ouverte.
 */
async function ecrireFactures(
  q: Sql,
  compte: Compte,
  numeros: string[],
  options: { origine?: 'emise' | 'importee'; ilYA?: string } = {},
): Promise<void> {
  await q`
    insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                          ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                          origine, emise_le, emise_par)
    select ${compte.entrepriseId}, n, '380', '2025-03-01', 'Client', 'EUR', 100, 120, 120,
           '{}', '{}', '{}', ${compte.entrepriseId}::text || '/ecrite-' || n || '.pdf', '0',
           ${options.origine ?? 'emise'}, now() - ${options.ilYA ?? '0 seconds'}::interval,
           ${compte.userId}
      from jsonb_array_elements_text(${JSON.stringify(numeros)}::text::jsonb) n`;
}

/** Les numéros `L-1` à `L-<nombre>`, de quoi remplir une heure d'imports. */
const numerosDeRemplissage = (nombre: number): string[] =>
  Array.from({ length: nombre }, (_, i) => `L-${i + 1}`);

/**
 * Attend que l'import soit en attente d'un verrou que tient la transaction du test (le processus
 * `pid`, celui de `pg_backend_pid()` dans cette transaction) ; échoue au bout de trente secondes. Une
 * attente sur la numérotation d'un autre compte ne compte pas : seul `pg_blocking_pids` compte.
 */
async function attendreLeVerrou(pid: number): Promise<void> {
  for (let essai = 0; essai < 300; essai++) {
    const { attente } = premier(
      await base(
        (sql) => sql<{ attente: number }[]>`
      select count(*)::int as attente from pg_stat_activity
       where wait_event_type = 'Lock' and pg_blocking_pids(pid) @> array[${pid}]::int[]`,
      ),
    );
    if (attente > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `l’import n’attend pas, après 30 s, le verrou de la numérotation que tient la transaction ${pid}`,
  );
}

it('nominal : 201, facture lue dans le PDF, origine importee, numérotation intouchée', async () => {
  const compte = await creerCompte();
  const facture = factureLocale('F-2025-0042', '2025-03-14', 3);
  facture.buyer = { ...facture.buyer, contact: { email: 'compta@client-demo.fr' } };
  const pdf = await pdfDe(facture);
  const avant = await numerotation(compte.entrepriseId);

  const { status, corps } = await importer(compte, pdf);
  expect(status).toEqual(201);
  expect(corps.numero).toEqual('F-2025-0042');
  expect(corps.id).toBeDefined();
  expect(Object.keys(corps).sort()).toEqual(['id', 'numero']);

  const ligne = premier(
    await base(
      (sql) => sql`
    select entreprise_id, numero, type_code, date_emission::text, date_echeance::text, client_id,
           client_nom, client_email, devise, ht::text, ttc::text, net_a_payer::text, pdf_chemin,
           sdk_version, brouillon_id, origine, emise_par, facture_origine_id,
           invoice ->> 'id' as invoice_id, form, emise_le > now() - interval '1 minute' as recente
      from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne).toEqual({
    entreprise_id: compte.entrepriseId,
    numero: 'F-2025-0042',
    type_code: '380',
    // La date de la facture lue, et non celle du jour : l'import n'a aucune borne de date.
    date_emission: '2025-03-14',
    date_echeance: facture.paymentTerms.dueDate,
    client_id: null,
    client_nom: 'Client Démo SARL',
    client_email: 'compta@client-demo.fr',
    devise: 'EUR',
    // Les montants du PDF : le formulaire en annonçait d'autres.
    ht: String(facture.totals.taxExclusiveAmount),
    ttc: String(facture.totals.taxInclusiveAmount),
    net_a_payer: String(facture.totals.amountDueForPayment),
    pdf_chemin: `${compte.entrepriseId}/${corps.id}.pdf`,
    sdk_version: ligne.sdk_version,
    brouillon_id: null,
    origine: 'importee',
    emise_par: compte.userId,
    facture_origine_id: null,
    invoice_id: 'F-2025-0042',
    form: FORM,
    recente: true,
  });
  expect(/^\d+\.\d+\.\d+/.test(ligne.sdk_version)).toBeTruthy();
  expect(facture.totals.taxInclusiveAmount !== FORM.totals.ttc).toBeTruthy();

  // L'import ne touche pas à la numérotation (la reprise du Studio la règle, tâche 20).
  expect(await numerotation(compte.entrepriseId)).toEqual(avant);

  // Le PDF déposé est celui qu'on a envoyé, octet pour octet, et il redonne la facture.
  const depose = await telecharger(ligne.pdf_chemin);
  expect(depose).toEqual(pdf);
  const relue = (await extractInvoice(depose))?.invoice;
  expect(relue?.id).toEqual('F-2025-0042');
  expect(relue?.totals.taxInclusiveAmount).toEqual(facture.totals.taxInclusiveAmount);
});

it('form, appearance et facture sont stockés en objets jsonb, sans être lus', async () => {
  const compte = await creerCompte();
  // Une apparence qui renvoie à un logo et à une police que le serveur n'a pas : `emettre` la
  // refuserait, l'import la garde telle quelle.
  const appearance = {
    ...apparenceDeTest(),
    font: 'custom',
    logo: { key: 'logo-local', type: 'png', position: 'left', height: 44, name: 'logo.png' },
    customFont: { regularKey: 'font-locale', name: 'Locale' },
  };
  const { status, corps } = await importer(compte, await pdfDe(factureLocale('F-2025-0001')), {
    appearance,
  });
  expect(status).toEqual(201);

  const ligne = premier(
    await base(
      (sql) => sql`
    select jsonb_typeof(form) as form_type, jsonb_typeof(appearance) as appearance_type,
           jsonb_typeof(invoice) as invoice_type, form, appearance
      from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne.form_type).toEqual('object');
  expect(ligne.appearance_type).toEqual('object');
  expect(ligne.invoice_type).toEqual('object');
  expect(ligne.form).toEqual(FORM);
  expect(ligne.appearance).toEqual(appearance);
});

it('jsonb : l’écriture compacte stocke exactement ce que l’écriture indentée stockait', async () => {
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042', '2025-03-14', 3));
  const form = {
    note: 'é€🙂',
    lignes: [{ a: 1.5, b: null, c: [true, false] }],
    vide: {},
    'clé 🙂': 'x',
  };
  const appearance = { ...apparenceDeTest(), footer: 'Merci — é€\n"citation"\\' };
  const { status, corps } = await importer(compte, pdf, { form, appearance });
  expect(status).toEqual(201);

  // Ce que les trois colonnes auraient reçu de `toPortableJson` indenté, la sérialisation d'avant,
  // comparé par Postgres lui-même, en `jsonb`.
  const lue = (await extractInvoice(pdf, { validate: false }))?.invoice;
  const ligne = premier(
    await base(
      (sql) => sql`
    select invoice = ${toPortableJson(lue)}::text::jsonb as facture,
           form = ${toPortableJson(form)}::text::jsonb as formulaire,
           appearance = ${toPortableJson(appearance)}::text::jsonb as apparence
      from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne).toEqual({ facture: true, formulaire: true, apparence: true });
});

it('numéro déjà importé : 409 DOUBLON, une seule ligne, un seul PDF', async () => {
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042'));
  const premier = await importer(compte, pdf);
  expect(premier.status).toEqual(201);

  const second = await importer(compte, pdf);
  expect(second.status).toEqual(409);
  expect(second.corps.code).toEqual('DOUBLON');
  expect(second.corps.details).toEqual({ numero: 'F-2025-0042' });
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  // Le refus survient avant le dépôt : aucun PDF orphelin.
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([`${premier.corps.id}.pdf`]);
});

it('numéro déjà pris par une facture émise : 409 DOUBLON aussi', async () => {
  const compte = await creerCompte();
  await base((sql) => ecrireFactures(sql, compte, ['F-2025-0042']));

  const { status, corps } = await importerFacture(compte, factureLocale('F-2025-0042'));
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DOUBLON');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
});

it('l’import attend le verrou de la numérotation, puis voit le numéro validé entre-temps : 409', async () => {
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042'));
  let enCours: Promise<{ status: number; corps: Corps }> | undefined;
  try {
    await base((sql) =>
      sql.begin(async (tx) => {
        // Une émission, ou un autre import, tient le verrou de l'entreprise : l'import doit patienter,
        // et non contrôler le numéro sur ce que la base montre déjà.
        await tx`select 1 from numerotation where entreprise_id = ${compte.entrepriseId} for update`;
        const { pid } = premier(await tx<{ pid: number }[]>`select pg_backend_pid() as pid`);
        enCours = importer(compte, pdf);
        await attendreLeVerrou(pid);
        // Elle valide la facture de ce numéro, puis rend le verrou.
        await ecrireFactures(tx as unknown as Sql, compte, ['F-2025-0042']);
      }),
    );
  } finally {
    await enCours;
  }

  // Sans le verrou, l'import aurait contrôlé trop tôt, déposé son PDF, et buté sur la contrainte
  // d'unicité (500).
  const { status, corps } = (await enCours) ?? { status: 0, corps: {} };
  expect(status).toEqual(409);
  expect(corps.code).toEqual('DOUBLON');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('imports simultanés du même numéro : un 201, un 409, une seule ligne', async () => {
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042'));
  const [a, b] = await Promise.all([importer(compte, pdf), importer(compte, pdf)]);
  // Le même appel en double, tel qu'un double clic ou un réseau qui coupe le fait. Que les deux
  // requêtes se croisent dépend du hasard ; le test précédent fixe le croisement, et prouve le verrou.
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  expect([a.corps, b.corps].find((c) => c.code)?.code).toEqual('DOUBLON');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
});

it('imports simultanés de numéros distincts : tous acceptés', async () => {
  const compte = await creerCompte();
  const numeros = ['F-2025-0001', 'F-2025-0002', 'F-2025-0003'];
  const reponses = await Promise.all(
    numeros.map(async (numero) => importerFacture(compte, factureLocale(numero))),
  );
  expect(reponses.map((r) => r.status)).toEqual([201, 201, 201]);
  expect(reponses.map((r) => r.corps.numero).sort()).toEqual(numeros);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(3);
});

it('le même numéro dans une autre entreprise ne gêne pas et ne se voit pas : 201', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042'));

  const chezAutre = await importer(autre, pdf);
  expect(chezAutre.status).toEqual(201);
  // La recherche du numéro est celle de l'entreprise du compte : même numéro, même réponse qu'un
  // numéro libre, et chacun garde sa facture et son PDF.
  const chezSoi = await importer(compte, pdf);
  expect(chezSoi.status).toEqual(201);
  expect(chezSoi.corps.numero).toEqual('F-2025-0042');
  expect(chezSoi.corps.id !== chezAutre.corps.id).toBeTruthy();
  expect(await nombreDeFactures(autre.entrepriseId)).toEqual(1);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([`${chezSoi.corps.id}.pdf`]);
});

it('PDF sans Factur-X, qui n’en est pas un, ou au XML illisible : 422 ANOMALIES', async () => {
  const compte = await creerCompte();
  const cas: [string, Uint8Array][] = [
    ['page sans pièce Factur-X', await pageBlanche()],
    ['octets qui ne sont pas un PDF', new TextEncoder().encode('pas un PDF')],
    ['pièce qui n’est pas une facture CII', await pdfDuXml('<a><b/></a>')],
    ['pièce dont le XML est mal formé', await pdfDuXml('<a><b></a>')],
  ];
  for (const [nom, pdf] of cas) {
    const { status, corps } = await importer(compte, pdf);
    expect(status, nom).toEqual(422);
    expect(corps.code, nom).toEqual('ANOMALIES');
    expect(corps.details.length, nom).toEqual(1);
    expect(corps.details[0].code, nom).toEqual('FACTURX');
    expect(corps.details[0].path, nom).toEqual('pdf');
    expect(typeof corps.details[0].message, nom).toEqual('string');
  }
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('facture lue sans de quoi la ranger (numéro, type, devise, dates, textes) : 422, et non une erreur du serveur', async () => {
  const compte = await creerCompte();
  const xml = toCiiXml(factureLocale('F-2025-0042', '2025-03-14'));
  const numero = '<ram:ID>F-2025-0042</ram:ID><ram:TypeCode>';
  const emission = '<udt:DateTimeString format="102">20250314<';
  const echeance = '<udt:DateTimeString format="102">20250413<';
  const acheteur = '<ram:Name>Client Démo SARL</ram:Name>';
  // Le SDK lit sans valider : ces valeurs iraient jusqu'à la base, qui les refuserait (500).
  const cas = [
    { nom: 'sans numéro', de: numero, vers: '<ram:ID></ram:ID><ram:TypeCode>', champ: 'id' },
    {
      nom: 'numéro de plus de 35 caractères',
      de: numero,
      vers: `<ram:ID>${'F'.repeat(36)}</ram:ID><ram:TypeCode>`,
      champ: 'id',
    },
    {
      nom: 'devise en minuscules',
      de: '<ram:InvoiceCurrencyCode>EUR<',
      vers: '<ram:InvoiceCurrencyCode>eur<',
      champ: 'currency',
    },
    {
      nom: 'type qui n’est pas de trois chiffres',
      de: '<ram:TypeCode>380<',
      vers: '<ram:TypeCode>abc<',
      champ: 'typeCode',
    },
    {
      // Le lecteur rend alors une date vide.
      nom: 'sans date d’émission',
      de: `<ram:IssueDateTime>${emission.slice(0, -1)}</udt:DateTimeString></ram:IssueDateTime>`,
      vers: '',
      champ: 'issueDate',
    },
    // Le lecteur et `isValidIsoDate` lisent l'an 0 comme 1900 ; Postgres refuse `0000-01-01`.
    {
      nom: 'date d’émission de l’an 0',
      de: emission,
      vers: emission.replace('20250314', '00000101'),
      champ: 'issueDate',
    },
    {
      nom: 'échéance de l’an 0',
      de: echeance,
      vers: echeance.replace('20250413', '00000101'),
      champ: 'paymentTerms.dueDate',
    },
    // `&#0;` et `&#xD800;` : le XML les rend, ni `jsonb` ni `text` ne les admettent.
    {
      nom: 'nom de l’acheteur avec un caractère nul',
      de: acheteur,
      vers: '<ram:Name>Client &#0; SARL</ram:Name>',
      champ: 'buyer.name',
    },
    {
      nom: 'nom de l’acheteur avec un demi-substitut isolé',
      de: acheteur,
      vers: '<ram:Name>Client &#xD800; SARL</ram:Name>',
      champ: 'buyer.name',
    },
  ];
  for (const { nom, de, vers, champ } of cas) {
    expect(xml.includes(de), `${nom} : le XML de test n’a pas la forme attendue`).toBeTruthy();
    const { status, corps } = await importer(compte, await pdfDuXml(xml.replace(de, vers)));
    expect(status, nom).toEqual(422);
    expect(corps.code, nom).toEqual('ANOMALIES');
    expect(corps.details[0].code, nom).toEqual('FACTURX');
    expect(corps.details[0].path, nom).toEqual(`invoice.${champ}`);
  }
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('facture datée après aujourd’hui (Paris) : 422, anomalie DATE sur la date, rien d’importé', async () => {
  const compte = await creerCompte();
  // Une faute de frappe locale (2062 pour 2026) : importée, elle ferait refuser toute émission
  // (`emettre` n'admet pas de date antérieure à la dernière facture du compte).
  const demain = decaler(aujourdhuiParis(new Date()), 1);
  const { status, corps } = await importerFacture(compte, factureLocale('F-FUTUR-1', demain));
  expect(status).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details.length).toEqual(1);
  expect(corps.details[0].code).toEqual('DATE');
  expect(corps.details[0].path).toEqual('invoice.issueDate');
  expect(corps.details[0].details).toEqual({ date: demain, max: aujourdhuiParis(new Date()) });
  expect(corps.details[0].message.includes(demain), corps.details[0].message).toBeTruthy();
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('date d’émission bornée par le jour de Paris, horloge des tests comprise : le jour même passe, le lendemain non', async () => {
  const compte = await creerCompte();
  const enTetes = { 'x-facturx-aujourdhui': '2026-12-31' };
  const pdfDuLendemain = await pdfDe(factureLocale('F-2027-0001', '2027-01-01'));
  const lendemain = await importer(compte, pdfDuLendemain, { enTetes });
  expect(lendemain.status).toEqual(422);
  expect(lendemain.corps.details[0].code).toEqual('DATE');
  expect(lendemain.corps.details[0].details).toEqual({ date: '2027-01-01', max: '2026-12-31' });
  const pdfDuJour = await pdfDe(factureLocale('F-2026-0099', '2026-12-31'));
  const jourMeme = await importer(compte, pdfDuJour, { enTetes });
  expect(jourMeme.status).toEqual(201);
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(1);
});

it('form avec des caractères hors du plan de base (paire de substituts valide) : accepté tel quel', async () => {
  const compte = await creerCompte();
  const form = { note: 'Merci 🙂 — é', 'clé 🙂': ['😀'] };
  const { status, corps } = await importer(compte, await pdfDe(factureLocale('F-2025-0001')), {
    form,
  });
  expect(status).toEqual(201);
  const ligne = premier(await base((sql) => sql`select form from factures where id = ${corps.id}`));
  expect(ligne.form).toEqual(form);
});

it('plafond : la 501e importation de l’heure rend 429 LIMITE, un doublon rend toujours 409', async () => {
  const compte = await creerCompte();
  // 500 imports dans l'heure, écrits directement : bien plus rapide que 500 appels.
  await base((sql) =>
    ecrireFactures(sql, compte, numerosDeRemplissage(500), { origine: 'importee' }),
  );
  const pdf = await pdfDe(factureLocale('F-2025-0042'));

  const { status, corps } = await importer(compte, pdf);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  const reessayer = Date.parse(corps.details.reessayerApres);
  expect(reessayer > Date.now() && reessayer <= Date.now() + 3_600_000).toBeTruthy();
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(500);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);

  // Le doublon passe avant le plafond : reprendre un import interrompu ne compte pas ce qui est là.
  const doublon = await importerFacture(compte, factureLocale('L-1'));
  expect(doublon.status).toEqual(409);
  expect(doublon.corps.code).toEqual('DOUBLON');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(500);
});

it('plafond : ni les factures émises, ni les imports plus anciens qu’une heure ne comptent', async () => {
  const compte = await creerCompte();
  await base(async (sql) => {
    // 500 émises dans l'heure : le plafond de l'émission est le leur.
    await ecrireFactures(sql, compte, numerosDeRemplissage(500), { origine: 'emise' });
    // 500 importées il y a deux heures.
    await ecrireFactures(
      sql,
      compte,
      numerosDeRemplissage(500).map((n) => `A-${n}`),
      { origine: 'importee', ilYA: '2 hours' },
    );
  });

  const { status } = await importerFacture(compte, factureLocale('F-2025-0042'));
  expect(status).toEqual(201);
});

it('avoir importé : rattaché à la facture de l’entreprise qui porte le numéro cité, sinon null', async () => {
  const autre = await creerCompte();
  const compte = await creerCompte();
  const avoirDe = (numero: string, citee: string, type: InvoiceTypeCode = '381'): Invoice => ({
    ...factureLocale(numero, '2025-04-02'),
    typeCode: type,
    references: { precedingInvoices: [{ id: citee, issueDate: '2025-03-14' as IsoDate }] },
  });
  const origineDe = (id: string) =>
    base(
      async (sql) =>
        (
          await sql<{ type_code: string; facture_origine_id: string | null }[]>`
          select type_code, facture_origine_id from factures where id = ${id}`
        )[0],
    );

  // La facture citée n'est importée nulle part : l'avoir s'importe, sans origine, sans erreur.
  const sansOrigine = await importerFacture(compte, avoirDe('A-2025-0001', 'F-2025-0042'));
  expect(sansOrigine.status).toEqual(201);
  expect(await origineDe(sansOrigine.corps.id)).toEqual({
    type_code: '381',
    facture_origine_id: null,
  });

  // Elle existe, mais dans une autre entreprise : même résultat, rien n'en transparaît.
  expect((await importerFacture(autre, factureLocale('F-2025-0042'))).status).toEqual(201);
  const etrangere = await importerFacture(compte, avoirDe('A-2025-0002', 'F-2025-0042'));
  expect(etrangere.status).toEqual(201);
  expect((await origineDe(etrangere.corps.id))?.facture_origine_id).toEqual(null);

  // Elle est de l'entreprise : l'avoir (381 puis 396) la cite pour origine.
  const propre = await importerFacture(compte, factureLocale('F-2025-0042'));
  expect(propre.status).toEqual(201);
  const rattache = await importerFacture(compte, avoirDe('A-2025-0003', 'F-2025-0042'));
  expect(rattache.status).toEqual(201);
  expect(await origineDe(rattache.corps.id)).toEqual({
    type_code: '381',
    facture_origine_id: propre.corps.id,
  });
  const autreType = await importerFacture(compte, avoirDe('A-2025-0004', 'F-2025-0042', '396'));
  expect(autreType.status).toEqual(201);
  expect(await origineDe(autreType.corps.id)).toEqual({
    type_code: '396',
    facture_origine_id: propre.corps.id,
  });
});

it('avoir importé dans une autre devise que la facture citée : importé, mais pas rattaché', async () => {
  const compte = await creerCompte();
  const propre = await importerFacture(compte, factureLocale('F-2025-0050'));
  expect(propre.status).toEqual(201);
  const avoirEn = (numero: string, devise: string): Invoice => ({
    ...factureLocale(numero, '2025-04-02'),
    typeCode: '381',
    currency: devise,
    references: { precedingInvoices: [{ id: 'F-2025-0050', issueDate: '2025-03-14' as IsoDate }] },
  });
  const origineDe = (id: string) =>
    base(
      async (sql) =>
        (
          await sql<{ devise: string; facture_origine_id: string | null }[]>`
          select devise, facture_origine_id from factures where id = ${id}`
        )[0],
    );

  // En USD, la facture citée en EUR : l'avoir entre dans le compte, sans origine, sans erreur ; la
  // facture en EUR garde tout son reste dû.
  const usd = await importerFacture(compte, avoirEn('A-2025-0050', 'USD'));
  expect(usd.status).toEqual(201);
  expect(await origineDe(usd.corps.id)).toEqual({ devise: 'USD', facture_origine_id: null });
  // En EUR, le même avoir se rattache.
  const eur = await importerFacture(compte, avoirEn('A-2025-0051', 'EUR'));
  expect(eur.status).toEqual(201);
  expect(await origineDe(eur.corps.id)).toEqual({
    devise: 'EUR',
    facture_origine_id: propre.corps.id,
  });
});

it('une facture qui n’est pas un avoir ne prend pas d’origine, même si elle en cite une', async () => {
  const compte = await creerCompte();
  expect((await importerFacture(compte, factureLocale('F-2025-0042'))).status).toEqual(201);
  // Une facture rectificative (384) cite la facture qu'elle corrige : ce n'est pas un avoir.
  const rectificative: Invoice = {
    ...factureLocale('F-2025-0043', '2025-04-02'),
    typeCode: '384',
    references: { precedingInvoices: [{ id: 'F-2025-0042', issueDate: '2025-03-14' as IsoDate }] },
  };

  const { status, corps } = await importerFacture(compte, rectificative);
  expect(status).toEqual(201);
  const ligne = premier(
    await base(
      (sql) => sql`select type_code, facture_origine_id from factures where id = ${corps.id}`,
    ),
  );
  expect(ligne).toEqual({ type_code: '384', facture_origine_id: null });
});

it('adresse non confirmée : 403 NON_CONFIRME, rien d’importé', async () => {
  const compte = await creerCompte();
  await base(
    (sql) => sql`update utilisateurs set email_verifie = false where id = ${compte.userId}`,
  );

  const { status, corps } = await importerFacture(compte, factureLocale('F-2025-0042'));
  expect(status).toEqual(403);
  expect(corps.code).toEqual('NON_CONFIRME');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('sans jeton, ou avec un jeton refusé : 401 SESSION', async () => {
  const compte = await creerCompte();
  const corps = {
    form: FORM,
    appearance: apparenceDeTest(),
    pdf: await pdfDe(factureLocale('F-2025-0042')),
  };
  // Sans cookie, avec un cookie qui n'est pas une session, avec un jeton de session altéré.
  const temoin = compte.cookie.replace(/=[^;]*/, (v) => `${v.slice(0, -4)}AAAA`);
  for (const cookie of [
    '',
    'facturx_connecte=1',
    '__Secure-facturx.session_token=faux.faux',
    temoin,
  ]) {
    const reponse = await appeler('importer', cookie, corps);
    expect(reponse.status).toEqual(401);
    const erreur = await reponse.json();
    expect(erreur.code).toEqual('SESSION');
    expect(typeof erreur.message).toEqual('string');
  }
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
});

it('jeton valide d’un compte qui n’est membre d’aucune entreprise : 403 DROITS', async () => {
  const compte = await creerCompte();
  await base((sql) => sql`delete from membres where user_id = ${compte.userId}`);

  const { status, corps } = await importerFacture(compte, factureLocale('F-2025-0042'));
  expect(status).toEqual(403);
  expect(corps.code).toEqual('DROITS');
});

it('corps illisible : 422 ANOMALIES, Issue CORPS, rien d’importé', async () => {
  const compte = await creerCompte();
  const pdf = await pdfDe(factureLocale('F-2025-0042'));

  // Un corps qui n'est pas du JSON.
  const brut = await appelerTexte('importer', compte.cookie, 'pas du JSON');
  expect(brut.status).toEqual(422);
  expect((await brut.json()).details[0].code).toEqual('CORPS');

  // Un corps JSON dont un champ n'a pas la forme attendue.
  const cas: [string, Record<string, unknown>, string][] = [
    ['pdf absent', { form: FORM, appearance: apparenceDeTest() }, 'pdf'],
    ['pdf en texte', { form: FORM, appearance: apparenceDeTest(), pdf: 'JVBERi0=' }, 'pdf'],
    ['form absent', { appearance: apparenceDeTest(), pdf }, 'form'],
    ['form en liste', { form: [FORM], appearance: apparenceDeTest(), pdf }, 'form'],
    ['appearance absente', { form: FORM, pdf }, 'appearance'],
    ['appearance en texte', { form: FORM, appearance: 'classic', pdf }, 'appearance'],
    // Ce que `jsonb` refuserait (500) : un caractère nul, un demi-substitut isolé, à toute profondeur.
    [
      'form avec un caractère nul',
      { form: { note: 'a\u0000b' }, appearance: apparenceDeTest(), pdf },
      'form.note',
    ],
    [
      'form avec un caractère nul, dans des listes imbriquées',
      { form: { lignes: [{ a: 1 }, { b: ['x', '\u0000'] }] }, appearance: apparenceDeTest(), pdf },
      'form.lignes[1].b[1]',
    ],
    [
      'form avec une clé nulle',
      { form: { 'k\u0000': 1 }, appearance: apparenceDeTest(), pdf },
      'form',
    ],
    [
      'appearance avec un demi-substitut isolé',
      { form: FORM, appearance: { ...apparenceDeTest(), footer: 'a\ud800' }, pdf },
      'appearance.footer',
    ],
  ];
  for (const [nom, corps, champ] of cas) {
    const reponse = await appeler('importer', compte.cookie, corps);
    expect(reponse.status, nom).toEqual(422);
    const erreur = await reponse.json();
    expect(erreur.code, nom).toEqual('ANOMALIES');
    expect(erreur.details[0].code, nom).toEqual('CORPS');
    expect(erreur.details[0].path, nom).toEqual(champ);
  }
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('form ou appearance imbriqués sur 3 000 niveaux : 422 CORPS, rien de déposé', async () => {
  const compte = await creerCompte();
  const pdf = toPortableJson(await pdfDe(factureLocale('F-2025-0042')));
  // La profondeur est plafonnée à 64 niveaux avant le décodage (`lireObjetPortable`) : 422 au chemin
  // vide, quel que soit le runtime. Avant ce plafond, 3 000 niveaux se lisaient, puis `toPortableJson`
  // levait en les écrivant en base, après le dépôt du PDF.
  const profond = `${'['.repeat(3000)}${']'.repeat(3000)}`;
  for (const champ of ['form', 'appearance']) {
    const form = champ === 'form' ? profond : toPortableJson(FORM);
    const appearance = champ === 'appearance' ? profond : toPortableJson(apparenceDeTest());
    const reponse = await appelerTexte(
      'importer',
      compte.cookie,
      `{"form":${form},"appearance":${appearance},"pdf":${pdf}}`,
    );
    expect(reponse.status, champ).toEqual(422);
    const erreur = await reponse.json();
    expect(erreur.code, champ).toEqual('ANOMALIES');
    expect(erreur.details[0].code, champ).toEqual('CORPS');
    expect(erreur.details[0].path, champ).toEqual('');
  }
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
  expect(await pdfDeposes(compte.entrepriseId)).toEqual([]);
});

it('corps de plus de 10 Mio : 413 ANOMALIES, Issue CORPS', async () => {
  const compte = await creerCompte();
  const reponse = await appelerTexte('importer', compte.cookie, 'x'.repeat(10 * 1024 * 1024 + 1));
  expect(reponse.status).toEqual(413);
  const corps = await reponse.json();
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0].code).toEqual('CORPS');
  expect(await nombreDeFactures(compte.entrepriseId)).toEqual(0);
});
