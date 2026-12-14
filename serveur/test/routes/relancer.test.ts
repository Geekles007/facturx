/**
 * La route `relancer` contre la pile locale (plan, tâche 11 ; spec § 9, § 11 et § 13) : l'e-mail
 * de relance d'une facture en retard, relu par l'utilisateur, envoyé par Brevo (ici le simulateur de
 * `routes/brevo.ts`, choisi par `BREVO_API_KEY=simule`) et consigné. Chaque test crée ses comptes ;
 * les factures sont écrites en base, avec ou sans PDF dans le stockage selon que la relance doit aller
 * jusqu'à l'envoi (le PDF n'est lu qu'à ce moment).
 *
 * Les limites « exactes sous concurrence » se prouvent par la base : les tests « simultanés »
 * vérifient le résultat de bout en bout (le serveur traite les requêtes en parallèle, dans un seul
 * processus) ; ceux du verrou le tiennent ou l'observent eux-mêmes (`pg_advisory_xact_lock`,
 * `pg_locks`) pour montrer que la route le prend avant de compter et le garde pendant l'envoi.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { date, montant, paragraphes } from '../../../site-src/shared/courriel.ts';
import { fromBase64 } from '../../../site-src/shared/portable.ts';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { DOSSIER_TRACES } from '../../src/routes/brevo.ts';
import { cleDuVerrou } from '../../src/routes/limites.ts';
import type { MessageBrevo } from '../../src/routes/message.ts';
import {
  appeler,
  appelerTexte,
  arreter,
  base,
  creerCompte,
  decaler,
  demarrer,
  lister,
  stockage,
  telecharger,
} from './harnais.ts';
import { premier, premierEtReste } from './outils.ts';

// L'adresse d'expédition que les tests des Edge Functions posaient dans `RELANCES_EXPEDITEUR`.
beforeAll(() => demarrer({ relancesExpediteur: 'relances@localhost' }));
afterAll(arreter);

type Compte = Awaited<ReturnType<typeof creerCompte>>;
// biome-ignore lint/suspicious/noExplicitAny: corps de réponse JSON, lu champ par champ par les assertions
type Corps = Record<string, any>;

const DESTINATAIRE = 'compta@client-demo.fr';
const OBJET = 'Relance de la facture F-2026-0001';
const CORPS = 'Bonjour,\n\nNous n’avons pas reçu le règlement de la facture.\n\nCordialement';

/** `relancer` ne lit pas le PDF : il le joint tel quel (le simulateur vérifie seulement `%PDF`). */
const PDF = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');

const HEURE = 3_600_000;
const ilYA = (ms: number): Date => new Date(Date.now() - ms);

/** Le jour de Paris, comme la fonction le lit sans en-tête. */
const aujourdhui = (): string => aujourdhuiParis(new Date());

/** Un compte confirmé dont l'entreprise a un SIREN et un nom : ce qu'il faut pour relancer. */
async function compteRelanceur(): Promise<Compte & { email: string }> {
  const email = `essai-${crypto.randomUUID()}@facturx.test`;
  const compte = await creerCompte(email);
  await base(
    (sql) => sql`
      update entreprises
         set profil = jsonb_set(
               jsonb_set(profil, '{seller,siren}', to_jsonb(${'443061841'}::text)),
               '{seller,name}', to_jsonb(${'Atelier Exemple SAS'}::text))
       where id = ${compte.entrepriseId}`,
  );
  return { ...compte, email };
}

/** Le numéro que `ecrireFactures` donne à la facture, et sous lequel le simulateur range ses traces. */
const numeroDe = (factureId: string): string => `F-${factureId.slice(0, 8)}`;

/**
 * Les messages que le simulateur d'envoi a reçus pour cette facture (sa pièce jointe porte son numéro) :
 * ce qui serait parti chez Brevo, pièce jointe comprise. Vide : rien n'a été remis au service.
 */
async function messagesRemis(factureId: string): Promise<MessageBrevo[]> {
  const dossier = `${DOSSIER_TRACES}/${numeroDe(factureId)}`;
  const messages: MessageBrevo[] = [];
  for (const chemin of await lister('factures', `${dossier}/`)) {
    messages.push(JSON.parse(new TextDecoder().decode(await telecharger('factures', chemin))));
  }
  return messages;
}

/** L'oid du type `uuid[]` de Postgres, que postgres.js ne devine pas pour un paramètre. */
const UUID_ARRAY = 2951;

/**
 * Ce qui distingue une facture d'essai : son échéance, son type, le chemin de son PDF, et la langue de
 * ses libellés (`appearance.language` ; sans elle, l'apparence est vide, comme une facture ancienne).
 */
interface OptionsFacture {
  echeance?: string | null;
  typeCode?: string;
  pdfChemin?: string;
  langue?: string | undefined;
}

/** Les factures `ids` de l'entreprise, écrites en base : échéance `echeance`, 1 200,00 à payer. */
async function ecrireFactures(
  compte: Compte,
  ids: string[],
  options: OptionsFacture = {},
): Promise<void> {
  const echeance = options.echeance === undefined ? decaler(aujourdhui(), -10) : options.echeance;
  const apparence = JSON.stringify(
    options.langue === undefined ? {} : { language: options.langue },
  );
  await base(
    (sql) => sql`
      insert into factures (id, entreprise_id, numero, type_code, date_emission, date_echeance,
                            client_nom, devise, ht, ttc, net_a_payer, invoice, form, appearance,
                            pdf_chemin, sdk_version, origine, emise_par)
      select t.id, ${compte.entrepriseId}, 'F-' || left(t.id::text, 8), ${options.typeCode ?? '380'},
             ${decaler(aujourdhui(), -60)}::date, ${echeance}::date, 'Client Démo SARL', 'EUR',
             100000, 120000, 120000, '{}'::jsonb, '{}'::jsonb, ${apparence}::text::jsonb,
             coalesce(${options.pdfChemin ?? null}, ${compte.entrepriseId}::text || '/' || t.id || '.pdf'),
             '0', 'emise', ${compte.userId}
        from unnest(${sql.array(ids, UUID_ARRAY)}) as t(id)`,
  );
}

/** Dépose le PDF d'essai dans le bucket `factures`. */
async function deposerPdf(chemin: string): Promise<void> {
  await stockage().deposer('factures', chemin, PDF, 'application/pdf', { remplacer: true });
}

/** Une facture en retard, avec son PDF dans le stockage ; son identifiant. */
async function creerFacture(compte: Compte, options: OptionsFacture = {}): Promise<string> {
  const id = crypto.randomUUID();
  await ecrireFactures(compte, [id], options);
  await deposerPdf(`${compte.entrepriseId}/${id}.pdf`);
  return id;
}

/** `n` factures en retard sans PDF : elles ne servent qu'à porter des relances déjà consignées. */
async function creerFactures(compte: Compte, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => crypto.randomUUID());
  await ecrireFactures(compte, ids);
  return ids;
}

/** Des relances déjà consignées (une par facture de `factureIds`), à l'instant `instant`. */
async function consigner(
  compte: Compte,
  factureIds: string[],
  options: { etat?: 'envoyee' | 'refusee'; instant?: Date; niveau?: number } = {},
): Promise<void> {
  const etat = options.etat ?? 'envoyee';
  const lignes = factureIds.map((factureId) => ({
    entreprise_id: compte.entrepriseId,
    facture_id: factureId,
    niveau: options.niveau ?? 1,
    envoyee_le: options.instant ?? new Date(),
    destinataire: DESTINATAIRE,
    objet: 'o',
    corps: 'c',
    message_id: etat === 'envoyee' ? 'consigne' : null,
    etat,
  }));
  await base(
    (sql) => sql`
      insert into relances ${sql(lignes, 'entreprise_id', 'facture_id', 'niveau', 'envoyee_le', 'destinataire', 'objet', 'corps', 'message_id', 'etat')}`,
  );
}

/** Les relances consignées de la facture, de la plus ancienne à la plus récente (un tableau simple). */
async function relancesDe(factureId: string): Promise<Corps[]> {
  const lignes = await base(
    (sql) => sql`
      select id, entreprise_id, facture_id, niveau, etat, destinataire, objet, corps, message_id,
             envoyee_le, envoyee_le > now() - interval '1 minute' as recente
        from relances where facture_id = ${factureId} order by envoyee_le, id`,
  );
  return [...lignes];
}

function envoyeesDuJour(entrepriseId: string): Promise<number> {
  return base(async (sql) => {
    const { n } = premier(
      await sql<{ n: number }[]>`
      select count(*)::int as n from relances
       where entreprise_id = ${entrepriseId} and etat = 'envoyee'
         and envoyee_le >= (now() at time zone 'Europe/Paris')::date::timestamp at time zone 'Europe/Paris'`,
    );
    return n;
  });
}

/** Minuit à Paris, au début du jour suivant `jour` (ISO), calculé par la base. */
function minuitSuivant(jour: string): Promise<string> {
  return base(async (sql) => {
    const { t } = premier(
      await sql<{ t: Date }[]>`
      select ((${jour}::date + 1)::timestamp at time zone 'Europe/Paris') as t`,
    );
    return t.toISOString();
  });
}

interface Options {
  destinataire?: unknown;
  objet?: unknown;
  corps?: unknown;
  /** La langue demandée ; sans cette clé, la requête n'en porte pas (un Studio d'avant l'habillage). */
  langue?: unknown;
  enTetes?: Record<string, string>;
}

/** Appelle `relancer` comme le Studio, avec un message de relance ordinaire. */
async function relancer(
  compte: Compte,
  factureId: unknown,
  options: Options = {},
): Promise<{ status: number; corps: Corps }> {
  const reponse = await appeler(
    'relancer',
    compte.cookie,
    {
      factureId,
      destinataire: 'destinataire' in options ? options.destinataire : DESTINATAIRE,
      objet: 'objet' in options ? options.objet : OBJET,
      corps: 'corps' in options ? options.corps : CORPS,
      ...('langue' in options ? { langue: options.langue } : {}),
    },
    options.enTetes,
  );
  return { status: reponse.status, corps: await reponse.json() };
}

/** Une relance refusée par Brevo : le simulateur refuse les adresses de ce domaine. */
const REFUSEE = 'client@refus.test';

/** Les `Issue` d'un 422 `ANOMALIES`, ou échoue. */
function issues(status: number, corps: Corps): Corps[] {
  expect(status, JSON.stringify(corps)).toEqual(422);
  expect(corps.code).toEqual('ANOMALIES');
  expect(Array.isArray(corps.details) && corps.details.length > 0).toBeTruthy();
  return corps.details;
}

it('nominal : 201 { id, niveau }, relance consignée envoyee avec l’identifiant du service', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  const { status, corps } = await relancer(compte, factureId, {
    objet: 'Relance\r\nBcc: x@y',
    corps: '<b>Bonjour</b>\n\nMerci.',
  });
  expect(status).toEqual(201);
  expect(Object.keys(corps).sort()).toEqual(['id', 'niveau']);
  expect(corps.niveau).toEqual(1);

  const [ligne, autres] = premierEtReste(await relancesDe(factureId));
  expect(autres).toEqual([]);
  expect(ligne.message_id).toMatch(/^simule-[0-9a-f-]{36}$/);
  expect({ ...ligne, message_id: undefined, envoyee_le: undefined }).toEqual({
    id: corps.id,
    entreprise_id: compte.entrepriseId,
    facture_id: factureId,
    niveau: 1,
    etat: 'envoyee',
    destinataire: DESTINATAIRE,
    // L'objet consigné est celui qui est parti : sans retour à la ligne ; le corps, tel que saisi.
    objet: 'Relance Bcc: x@y',
    corps: '<b>Bonjour</b>\n\nMerci.',
    message_id: undefined,
    envoyee_le: undefined,
    recente: true,
  });

  // Le message remis au service d'envoi : ce qui part chez Brevo, de bout en bout.
  const [remis, autresRemis] = premierEtReste(await messagesRemis(factureId));
  expect(autresRemis).toEqual([]);
  expect(remis.sender).toEqual({
    name: 'Atelier Exemple SAS via facturx',
    email: 'relances@localhost',
  });
  // Reply-To est l'adresse du compte, et non celle du destinataire ni de l'expéditeur.
  expect(remis.replyTo).toEqual({ email: compte.email });
  expect(remis.to).toEqual([{ email: DESTINATAIRE }]);
  expect(remis.subject).toEqual('Relance Bcc: x@y');
  // Le texte relu est habillé : la facture lue en base (1 200,00 € dus, échéance d'il y a dix jours,
  // sans langue connue : le français), le PDF joint, le nom de l'entreprise.
  const numero = numeroDe(factureId);
  const echeance = decaler(aujourdhui(), -10);
  const nbsp = '\u00a0';
  expect(remis.textContent).toEqual(
    [
      `Facture ${numero}`,
      `Reste dû${nbsp}: ${montant(120000, 'EUR', 'fr')}`,
      `Échéance${nbsp}: ${date(echeance, 'fr')}`,
      '',
      '<b>Bonjour</b>\n\nMerci.',
      '',
      `${numero}.pdf est joint à cet e-mail.`,
      '--',
      'Envoyé par Atelier Exemple SAS avec facturx. Pour lui écrire, répondez à cet e-mail.',
    ].join('\n'),
  );
  expect(remis.htmlContent.includes(paragraphes('<b>Bonjour</b>\n\nMerci.'))).toBeTruthy();
  expect(remis.htmlContent.includes('&lt;b&gt;Bonjour&lt;/b&gt;</p>')).toBeTruthy();
  expect(remis.htmlContent.includes('<html lang="fr">')).toBeTruthy();
  expect(remis.htmlContent.includes('>Atelier Exemple SAS</td>')).toBeTruthy();
  expect(remis.htmlContent.includes(`>${montant(120000, 'EUR', 'fr')}</td>`)).toBeTruthy();
  expect(!remis.htmlContent.includes('<b>')).toBeTruthy();
  // La pièce jointe est le PDF de la facture, octet pour octet, sous le nom de son numéro.
  expect(remis.attachment.map((pj) => pj.name)).toEqual([`${numeroDe(factureId)}.pdf`]);
  expect(fromBase64(remis.attachment[0]?.content ?? '')).toEqual(PDF);
});

it('deuxième relance immédiate : 429 LIMITE, avec l’heure où réessayer, rien de consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  expect((await relancer(compte, factureId)).status).toEqual(201);
  const premiere = premier(await relancesDe(factureId));

  const { status, corps } = await relancer(compte, factureId);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  expect(typeof corps.message).toEqual('string');
  expect(Object.keys(corps.details).sort()).toEqual(['cause', 'reessayerApres']);
  expect(corps.details.cause).toEqual('delai');
  // 72 heures après la relance partie.
  expect(new Date(corps.details.reessayerApres).getTime()).toEqual(
    premiere.envoyee_le.getTime() + 72 * HEURE,
  );
  expect((await relancesDe(factureId)).length).toEqual(1);
});

it('délai de 72 heures : à 71 h 59 encore 429, à 72 h 01 la relance part', async () => {
  const compte = await compteRelanceur();
  const [avant, apres] = await Promise.all([creerFacture(compte), creerFacture(compte)]);
  const tropTot = ilYA(72 * HEURE - 60_000);
  const assez = ilYA(72 * HEURE + 60_000);
  await consigner(compte, [avant], { instant: tropTot });
  await consigner(compte, [apres], { instant: assez });

  const refus = await relancer(compte, avant);
  expect(refus.status).toEqual(429);
  expect(refus.corps.details.reessayerApres).toEqual(
    new Date(tropTot.getTime() + 72 * HEURE).toISOString(),
  );

  const ok = await relancer(compte, apres);
  expect(ok.status).toEqual(201);
  expect(ok.corps.niveau).toEqual(2);
});

it('niveau : relances envoyées de la facture plus un, plafonné à 3 ; les refusées ne comptent pas', async () => {
  const quatreJours = ilYA(4 * 24 * HEURE);
  const cas: [number, number, number][] = [
    // [relances envoyées avant, relances refusées avant, niveau attendu]
    [0, 0, 1],
    [1, 0, 2],
    [2, 0, 3],
    [3, 0, 3],
    [5, 0, 3],
    [1, 2, 2],
    [0, 3, 1],
  ];
  const compte = await compteRelanceur();
  for (const [envoyees, refusees, niveau] of cas) {
    const factureId = await creerFacture(compte);
    for (let i = 0; i < envoyees; i++) {
      await consigner(compte, [factureId], {
        instant: new Date(quatreJours.getTime() - i * 24 * HEURE),
        niveau: Math.min(i + 1, 3),
      });
    }
    for (let i = 0; i < refusees; i++) {
      await consigner(compte, [factureId], { etat: 'refusee', instant: quatreJours });
    }
    const { status, corps } = await relancer(compte, factureId);
    expect(status, `${envoyees} envoyées, ${refusees} refusées`).toEqual(201);
    expect(corps.niveau, `${envoyees} envoyées, ${refusees} refusées`).toEqual(niveau);
    const lignes = await relancesDe(factureId);
    expect(lignes.at(-1)?.niveau).toEqual(niveau);
  }
});

it('refus de Brevo : la relance est consignée refusee, validée, et la réponse est 502 ENVOI', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  const { status, corps } = await relancer(compte, factureId, { destinataire: REFUSEE });
  expect(status).toEqual(502);
  expect(corps.code).toEqual('ENVOI');
  expect(Object.keys(corps).sort()).toEqual(['code', 'message']);

  // La ligne a survécu à l'erreur : consignée, sans identifiant de message.
  const [refusee, autres] = premierEtReste(await relancesDe(factureId));
  expect(autres).toEqual([]);
  expect({ ...refusee, id: undefined, envoyee_le: undefined }).toEqual({
    id: undefined,
    entreprise_id: compte.entrepriseId,
    facture_id: factureId,
    niveau: 1,
    etat: 'refusee',
    destinataire: REFUSEE,
    objet: OBJET,
    corps: CORPS,
    message_id: null,
    envoyee_le: undefined,
    recente: true,
  });

  // Le service a reçu le message (et l'a refusé).
  expect((await messagesRemis(factureId)).length).toEqual(1);

  // Rien n'est parti : ni le délai de 72 heures ni le niveau ne s'en ressentent.
  const reprise = await relancer(compte, factureId);
  expect(reprise.status).toEqual(201);
  expect(reprise.corps.niveau).toEqual(1);
  expect((await relancesDe(factureId)).map((r) => r.etat)).toEqual(['refusee', 'envoyee']);
});

it('issue inconnue (Brevo n’a pas répondu) : 201 incertain, consignée envoyee sans identifiant, elle compte', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  const { status, corps } = await relancer(compte, factureId, {
    destinataire: 'client@incertain.test',
  });
  expect(status, JSON.stringify(corps)).toEqual(201);
  expect(Object.keys(corps).sort()).toEqual(['id', 'incertain', 'niveau']);
  expect(corps.incertain).toEqual(true);
  expect(corps.niveau).toEqual(1);

  // L'e-mail a pu partir : consigné comme envoyé, sans identifiant de message.
  const [ligne, autres] = premierEtReste(await relancesDe(factureId));
  expect(autres).toEqual([]);
  expect({ etat: ligne.etat, message_id: ligne.message_id, niveau: ligne.niveau }).toEqual({
    etat: 'envoyee',
    message_id: null,
    niveau: 1,
  });
  expect((await messagesRemis(factureId)).length).toEqual(1);

  // Il compte pour le délai, pour le niveau et pour le plafond : une nouvelle tentative attend.
  const encore = await relancer(compte, factureId);
  expect(encore.status).toEqual(429);
  expect(encore.corps.code).toEqual('LIMITE');
  expect(await envoyeesDuJour(compte.entrepriseId)).toEqual(1);
});

it('plafond : 20 relances par jour et par entreprise, la 21e donne 429 jusqu’à minuit à Paris', async () => {
  const compte = await compteRelanceur();
  const autre = await compteRelanceur();
  const dejaEnvoyees = await creerFactures(compte, 19);
  await consigner(compte, dejaEnvoyees);
  // Les refusées de la journée ne comptent pas, ni les envoyées d'une autre entreprise.
  await consigner(compte, dejaEnvoyees.slice(0, 5), { etat: 'refusee' });
  await consigner(autre, await creerFactures(autre, 20));
  const [vingtieme, vingtEtUnieme] = await Promise.all([
    creerFacture(compte),
    creerFacture(compte),
  ]);

  const passe = await relancer(compte, vingtieme);
  expect(passe.status).toEqual(201);
  expect(await envoyeesDuJour(compte.entrepriseId)).toEqual(20);

  const { status, corps } = await relancer(compte, vingtEtUnieme);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  expect(corps.details.reessayerApres).toEqual(await minuitSuivant(aujourdhui()));
  expect(corps.details.cause).toEqual('jour');
  expect(await relancesDe(vingtEtUnieme)).toEqual([]);
  expect(await envoyeesDuJour(compte.entrepriseId)).toEqual(20);
});

it('plafond : « depuis minuit à Paris », en été comme en hiver', async () => {
  // [jour de Paris, instant où les vingt relances ont été envoyées, la relance du jour est-elle admise ?]
  const cas: [string, string, boolean][] = [
    // Été (UTC+2) : le 15 juillet commence le 14 à 22 h UTC.
    ['2026-07-15', '2026-07-14T21:59:59Z', true],
    ['2026-07-15', '2026-07-14T22:00:00Z', false],
    ['2026-07-15', '2026-07-15T21:59:59Z', false],
    ['2026-07-15', '2026-07-15T22:00:00Z', true],
    // Hiver (UTC+1) : le 15 janvier commence le 14 à 23 h UTC.
    ['2026-01-15', '2026-01-14T22:59:59Z', true],
    ['2026-01-15', '2026-01-14T23:00:00Z', false],
    ['2026-01-15', '2026-01-15T22:59:59Z', false],
    ['2026-01-15', '2026-01-15T23:00:00Z', true],
  ];
  for (const [jour, instant, admise] of cas) {
    const compte = await compteRelanceur();
    await consigner(compte, await creerFactures(compte, 20), { instant: new Date(instant) });
    const factureId = await creerFacture(compte, { echeance: decaler(jour, -30) });

    const { status, corps } = await relancer(compte, factureId, {
      enTetes: { 'x-facturx-aujourdhui': jour },
    });
    expect(status, `${jour}, vingt relances à ${instant} : ${JSON.stringify(corps)}`).toEqual(
      admise ? 201 : 429,
    );
    if (!admise) {
      expect(corps.details.reessayerApres, `${jour} ${instant}`).toEqual(await minuitSuivant(jour));
    }
  }
});

it('échéance : « passée » se juge au jour de Paris que la fonction lit (aujourdhui)', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte, { echeance: '2026-07-10' });

  // Le jour de l'échéance, la facture n'est pas encore en retard ; le lendemain, elle l'est.
  const veille = await relancer(compte, factureId, {
    enTetes: { 'x-facturx-aujourdhui': '2026-07-10' },
  });
  expect(issues(veille.status, veille.corps)[0]?.code).toEqual('PAS_DE_RETARD');
  expect(await relancesDe(factureId)).toEqual([]);

  const lendemain = await relancer(compte, factureId, {
    enTetes: { 'x-facturx-aujourdhui': '2026-07-11' },
  });
  expect(lendemain.status).toEqual(201);
});

it('pas de retard : échéance à venir, sans échéance, payée, avoir : 422 PAS_DE_RETARD', async () => {
  const compte = await compteRelanceur();
  const demain = await creerFacture(compte, { echeance: decaler(aujourdhui(), 1) });
  const ceJour = await creerFacture(compte, { echeance: aujourdhui() });
  const sansEcheance = await creerFacture(compte, { echeance: null });
  const avoir = await creerFacture(compte, { typeCode: '381' });
  const payee = await creerFacture(compte);
  const soldeeParAvoir = await creerFacture(compte);
  await base(async (sql) => {
    await sql`
      insert into paiements (entreprise_id, facture_id, date, montant, moyen, cree_par)
      values (${compte.entrepriseId}, ${payee}, ${aujourdhui()}, 120000, 'virement', ${compte.userId})`;
    // Un avoir du montant total, qui cite la facture : il en solde le reste dû.
    await sql`
      insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht,
                            ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                            facture_origine_id, origine, emise_par)
      values (${compte.entrepriseId}, 'AV-1', '381', ${aujourdhui()}, 'Client', 'EUR', 100000, 120000,
              120000, '{}', '{}', '{}', 'sans-pdf', '0', ${soldeeParAvoir}, 'emise', ${compte.userId})`;
  });

  for (const [cas, factureId] of Object.entries({
    demain,
    ceJour,
    sansEcheance,
    avoir,
    payee,
    soldeeParAvoir,
  })) {
    const { status, corps } = await relancer(compte, factureId);
    const anomalie = premier(issues(status, corps));
    expect(anomalie.code, cas).toEqual('PAS_DE_RETARD');
    expect(await relancesDe(factureId), cas).toEqual([]);
  }
});

it('payée en partie : le reste dû est positif, la relance part', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  await base(
    (sql) => sql`
      insert into paiements (entreprise_id, facture_id, date, montant, moyen, cree_par)
      values (${compte.entrepriseId}, ${factureId}, ${aujourdhui()}, 50000, 'virement', ${compte.userId})`,
  );
  expect((await relancer(compte, factureId)).status).toEqual(201);

  // L'encadré dit ce qui reste dû d'après la vue de suivi (1 200,00 moins 500,00), non le total.
  const [remis] = premierEtReste(await messagesRemis(factureId));
  expect(remis.htmlContent.includes(`>${montant(70000, 'EUR', 'fr')}</td>`)).toBeTruthy();
  expect(!remis.htmlContent.includes(`>${montant(120000, 'EUR', 'fr')}</td>`)).toBeTruthy();
  expect(
    remis.textContent.includes(`Reste dû\u00a0: ${montant(70000, 'EUR', 'fr')}\n`),
  ).toBeTruthy();
});

it('destinataire mal formé : 422, path destinataire, rien d’envoyé ni de consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  for (const mauvais of [
    // Les deux injections d'une seconde adresse.
    'a@b.fr, c@d.fr',
    'a@b.fr\nBcc: c@d.fr',
    'a@b.fr,c@d.fr',
    'a@b.fr;c@d.fr',
    'a@b.fr c@d.fr',
    'a@b.fr\r\nBcc: c@d.fr',
    ' a@b.fr',
    '',
    'pas une adresse',
    'a@b',
    '@b.fr',
    'Nom <a@b.fr>',
  ]) {
    const { status, corps } = await relancer(compte, factureId, { destinataire: mauvais });
    const anomalie = premier(issues(status, corps));
    expect(anomalie.path, JSON.stringify(mauvais)).toEqual('destinataire');
    expect(anomalie.code, JSON.stringify(mauvais)).toEqual('DESTINATAIRE');
  }
  // Absent, ou d'un autre type que du texte : le corps de la requête est mal formé, au même endroit.
  for (const mauvais of [undefined, null, 12, ['a@b.fr'], { email: 'a@b.fr' }]) {
    const { status, corps } = await relancer(compte, factureId, { destinataire: mauvais });
    expect(issues(status, corps)[0]?.path, JSON.stringify(mauvais)).toEqual('destinataire');
  }
  expect(await relancesDe(factureId)).toEqual([]);

  // L'adresse du client, saisie ou corrigée, est celle qui part.
  expect(
    (await relancer(compte, factureId, { destinataire: 'a.b+c@sous.exemple.fr' })).status,
  ).toEqual(201);
  expect((await relancesDe(factureId))[0]?.destinataire).toEqual('a.b+c@sous.exemple.fr');
});

it('corps de requête : facture, objet et message vérifiés, 422 sur le champ en cause', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  const cas: [string, Options & { factureId?: unknown }][] = [
    ['factureId', { factureId: 'pas-un-uuid' }],
    ['factureId', { factureId: 12 }],
    ['factureId', { factureId: undefined }],
    ['objet', { objet: undefined }],
    ['objet', { objet: 12 }],
    // Un objet qui n'est que retours à la ligne ne laisse rien à envoyer.
    ['objet', { objet: ' \r\n\t ' }],
    ['corps', { corps: undefined }],
    ['corps', { corps: ['Bonjour'] }],
    ['corps', { corps: '  \n\n ' }],
    // Au-delà de 10 000 caractères, un message n'est plus une relance.
    ['corps', { corps: 'a'.repeat(10_001) }],
  ];
  for (const [champ, options] of cas) {
    const { status, corps } = await relancer(
      compte,
      'factureId' in options ? options.factureId : factureId,
      options,
    );
    expect(issues(status, corps)[0]?.path, JSON.stringify(options)).toEqual(champ);
  }
  expect(await relancesDe(factureId)).toEqual([]);

  const illisible = await appelerTexte('relancer', compte.cookie, 'pas du JSON');
  const corpsIllisible = await illisible.json();
  expect(issues(illisible.status, corpsIllisible)[0]?.code).toEqual('CORPS');

  // La limite est inclusive : 10 000 caractères passent, et un objet long est coupé, pas refusé.
  const long = await relancer(compte, factureId, {
    corps: 'a'.repeat(10_000),
    objet: 'o'.repeat(500),
  });
  expect(long.status).toEqual(201);
  expect((await relancesDe(factureId))[0]?.objet).toEqual('o'.repeat(200));

  // La limite compte des caractères, non des unités UTF-16 : un émoji vaut un.
  const emoji = await creerFacture(compte);
  const trop = await relancer(compte, emoji, { corps: '🙂'.repeat(10_001) });
  expect(issues(trop.status, trop.corps)[0]?.path).toEqual('corps');
  expect((await relancer(compte, emoji, { corps: '🙂'.repeat(10_000) })).status).toEqual(201);
});

it('langue : fr ou en, sinon 422 CORPS au chemin langue, rien d’envoyé ni de consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  for (const mauvaise of ['de', 'EN', 'fr-FR', '', null, 12, true, ['fr'], { langue: 'fr' }]) {
    const { status, corps } = await relancer(compte, factureId, { langue: mauvaise });
    const [anomalie] = premierEtReste(issues(status, corps));
    expect(anomalie.path, JSON.stringify(mauvaise)).toEqual('langue');
    expect(anomalie.code, JSON.stringify(mauvaise)).toEqual('CORPS');
  }
  expect(await relancesDe(factureId)).toEqual([]);
  expect(await messagesRemis(factureId)).toEqual([]);
});

it('langue : celle que le Studio demande, sinon celle de la facture, sinon le français', async () => {
  const compte = await compteRelanceur();
  const cas: { nom: string; facture?: string; demandee?: 'fr' | 'en'; attendue: 'fr' | 'en' }[] = [
    // Absente : la facture parle.
    { nom: 'facture en anglais', facture: 'en', attendue: 'en' },
    { nom: 'facture en français', facture: 'fr', attendue: 'fr' },
    // Sans langue lisible (apparence vide, ou une langue que les e-mails ne parlent pas) : le français.
    { nom: 'facture sans langue', attendue: 'fr' },
    { nom: 'facture dans une autre langue', facture: 'de', attendue: 'fr' },
    // Demandée : elle prime sur la facture, dans les deux sens.
    { nom: 'anglais demandé, facture en français', facture: 'fr', demandee: 'en', attendue: 'en' },
    { nom: 'français demandé, facture en anglais', facture: 'en', demandee: 'fr', attendue: 'fr' },
    { nom: 'anglais demandé, facture sans langue', demandee: 'en', attendue: 'en' },
  ];
  for (const { nom, facture, demandee, attendue } of cas) {
    const factureId = await creerFacture(compte, { langue: facture });
    const { status, corps } = await relancer(
      compte,
      factureId,
      demandee === undefined ? {} : { langue: demandee },
    );
    expect(status, `${nom} : ${JSON.stringify(corps)}`).toEqual(201);
    const [remis, autres] = premierEtReste(await messagesRemis(factureId));
    expect(autres, nom).toEqual([]);
    // L'encadré, le libellé du texte brut, la mention du PDF et la langue du document suivent.
    const html = remis.htmlContent;
    expect(html.includes(`<html lang="${attendue}">`), nom).toBeTruthy();
    expect(
      attendue === 'en'
        ? html.includes('>Amount due</td>') && remis.textContent.includes('Amount due: ')
        : html.includes('>Reste dû</td>') && remis.textContent.includes('Reste dû\u00a0: '),
      nom,
    ).toBeTruthy();
    expect(
      html.includes(attendue === 'en' ? 'is attached to this email.' : 'est joint à cet e-mail.'),
      nom,
    ).toBeTruthy();
    // Le montant et la date sont ceux que le Studio prépare dans cette langue.
    expect(html.includes(`>${montant(120000, 'EUR', attendue)}</td>`), nom).toBeTruthy();
    expect(html.includes(`>${date(decaler(aujourdhui(), -10), attendue)}</td>`), nom).toBeTruthy();
  }
});

it('caractère que la base refuse : 422 avant l’envoi, le simulateur n’est jamais appelé, le délai n’est pas consommé', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  // Un NUL, un autre contrôle C0, un demi-substitut isolé : dans le corps comme dans l'objet.
  const cas: [string, Options][] = [
    ['corps', { corps: 'Bon\u0000jour' }],
    ['corps', { corps: 'Bonjour\u0001' }],
    ['corps', { corps: 'Bonjour\u001b[31m' }],
    ['corps', { corps: 'Bonjour \ud83d' }],
    ['corps', { corps: '\ude00 Bonjour' }],
    ['objet', { objet: 'Relance\u0000' }],
    ['objet', { objet: 'Re\u0008lance' }],
    ['objet', { objet: 'Relance \ud800' }],
  ];
  for (const [champ, options] of cas) {
    const { status, corps } = await relancer(compte, factureId, options);
    const anomalie = premier(issues(status, corps));
    expect([anomalie.code, anomalie.path], JSON.stringify(options)).toEqual(['CORPS', champ]);
  }
  // Ni 500, ni e-mail remis, ni ligne : les limites n'ont rien compté de plus.
  expect(await messagesRemis(factureId)).toEqual([]);
  expect(await relancesDe(factureId)).toEqual([]);

  // La tabulation, le saut de ligne et le retour chariot sont des caractères d'un message ; la même
  // facture se relance aussitôt (le délai de 72 heures n'a pas été consommé).
  const bonne = await relancer(compte, factureId, { corps: 'Bonjour\tà\r\ntous\n\nMerci' });
  expect(bonne.status).toEqual(201);
  expect(bonne.corps.niveau).toEqual(1);
  expect((await messagesRemis(factureId)).length).toEqual(1);
});

it('une ligne que la base refuserait l’est avant l’envoi : rien n’est remis au service', async () => {
  // Un déclencheur, propre au test, refuse l'insertion d'une relance dont le corps porte la marque. Si
  // l'insertion n'était tentée qu'après l'envoi, l'e-mail serait parti sans trace.
  const marque = `refus-de-la-base-${crypto.randomUUID()}`;
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  await base(async (sql) => {
    await sql.unsafe(`
      create or replace function public.essai_refus_relance() returns trigger language plpgsql as $f$
      begin raise exception 'essai: la base refuse cette relance'; end $f$`);
    await sql.unsafe('drop trigger if exists essai_refus_relance on public.relances');
    await sql.unsafe(`
      create trigger essai_refus_relance before insert on public.relances
      for each row when (new.corps like '%${marque}%') execute function public.essai_refus_relance()`);
  });
  try {
    const { status, corps } = await relancer(compte, factureId, { corps: `Bonjour ${marque}` });
    expect(status, JSON.stringify(corps)).toEqual(500);
    expect(corps.code).toEqual('INTERNE');
    expect(await messagesRemis(factureId)).toEqual([]);
    expect(await relancesDe(factureId)).toEqual([]);

    // Le point de sauvegarde a été défait : rien de l'essai ne reste, la relance normale passe.
    const bonne = await relancer(compte, factureId);
    expect(bonne.status).toEqual(201);
    expect((await relancesDe(factureId)).length).toEqual(1);
  } finally {
    await base(async (sql) => {
      await sql.unsafe('drop trigger if exists essai_refus_relance on public.relances');
      await sql.unsafe('drop function if exists public.essai_refus_relance()');
    });
  }
});

it('le PDF d’une facture hors du dossier de l’entreprise n’est pas lu : 500, rien remis', async () => {
  const compte = await compteRelanceur();
  const autre = await compteRelanceur();
  const chemin = `${autre.entrepriseId}/autre.pdf`;
  const factureId = await creerFacture(compte, { pdfChemin: chemin });
  // Le PDF existe, chez l'autre entreprise : sans le contrôle du chemin, il serait joint à l'e-mail.
  await deposerPdf(chemin);

  const { status, corps } = await relancer(compte, factureId);
  expect(status, JSON.stringify(corps)).toEqual(500);
  expect(corps.code).toEqual('INTERNE');
  expect(await messagesRemis(factureId)).toEqual([]);
  expect(await relancesDe(factureId)).toEqual([]);
});

it('l’identifiant que Brevo rend est nettoyé avant d’être consigné : une ligne, 200 caractères au plus', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  // Le simulateur répond un identifiant avec un NUL, un retour à la ligne et 600 caractères : la base
  // refuserait le NUL, et l'e-mail serait parti sans ligne consignée.
  const { status, corps } = await relancer(compte, factureId, {
    destinataire: 'client@id-hostile.test',
  });
  expect(status, JSON.stringify(corps)).toEqual(201);
  expect(corps.incertain).toEqual(undefined);
  const ligne = premier(await relancesDe(factureId));
  expect(ligne.etat).toEqual('envoyee');
  expect(ligne.message_id).toMatch(/^simule-[0-9a-f-]{36} Bcc: x@yxxx/);
  expect(ligne.message_id.length).toEqual(200);
  expect([...ligne.message_id].some((c: string) => c.charCodeAt(0) < 0x20)).toEqual(false);
});

it('plafond lâche des refus : 60 tentatives refusées par jour, puis 429 ; les envoyées ne s’y ajoutent pas', async () => {
  const compte = await compteRelanceur();
  const [a, b] = await Promise.all([creerFacture(compte), creerFacture(compte)]);
  // 59 refus aujourd'hui : il en reste un, et la relance de B part.
  await consigner(
    compte,
    Array.from({ length: 59 }, () => a),
    { etat: 'refusee' },
  );
  expect((await relancer(compte, b)).status).toEqual(201);

  // Le 60e refus consigné : A est refusée, quelle que soit l'adresse, avec l'heure de minuit à Paris.
  await consigner(compte, [a], { etat: 'refusee' });
  const { status, corps } = await relancer(compte, a);
  expect(status).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  expect(corps.details.reessayerApres).toEqual(await minuitSuivant(aujourdhui()));
  expect(corps.details.cause).toEqual('tentatives');
  expect(await messagesRemis(a)).toEqual([]);
  // Les refus d'hier ne comptent pas.
  const autre = await compteRelanceur();
  const c = await creerFacture(autre);
  await consigner(
    autre,
    Array.from({ length: 60 }, () => c),
    {
      etat: 'refusee',
      instant: ilYA(30 * HEURE),
    },
  );
  expect((await relancer(autre, c)).status).toEqual(201);
});

it('SIREN du vendeur vide : 422 ANOMALIES SIREN, path company.seller.siren', async () => {
  // Le profil d'un compte neuf est vide.
  const compte = await creerCompte();
  const factureId = await creerFacture(compte);
  const { status, corps } = await relancer(compte, factureId);
  const [anomalie, autres] = premierEtReste(issues(status, corps));
  expect(autres).toEqual([]);
  expect(anomalie.code).toEqual('SIREN');
  expect(anomalie.path).toEqual('company.seller.siren');
  expect(typeof anomalie.message).toEqual('string');
  expect(await relancesDe(factureId)).toEqual([]);

  // Des espaces ne valent pas un SIREN.
  await base(
    (sql) => sql`
      update entreprises set profil = jsonb_set(profil, '{seller,siren}', '"  "')
       where id = ${compte.entrepriseId}`,
  );
  const espaces = await relancer(compte, factureId);
  expect(issues(espaces.status, espaces.corps)[0]?.code).toEqual('SIREN');

  // Renseigné, la relance part.
  await base(
    (sql) => sql`
      update entreprises set profil = jsonb_set(profil, '{seller,siren}', '"443061841"')
       where id = ${compte.entrepriseId}`,
  );
  expect((await relancer(compte, factureId)).status).toEqual(201);
});

it('adresse du compte non confirmée : 403 NON_CONFIRME', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  await base(
    (sql) => sql`update utilisateurs set email_verifie = false where id = ${compte.userId}`,
  );

  const { status, corps } = await relancer(compte, factureId);
  expect(status).toEqual(403);
  expect(corps.code).toEqual('NON_CONFIRME');
  expect(await relancesDe(factureId)).toEqual([]);
});

it('la facture d’une autre entreprise, ou inconnue : 403 DROITS, deux réponses identiques', async () => {
  const compte = await compteRelanceur();
  const autre = await compteRelanceur();
  const chezAutre = await creerFacture(autre);

  const etrangere = await relancer(compte, chezAutre);
  const inconnue = await relancer(compte, crypto.randomUUID());
  expect(etrangere.status).toEqual(403);
  expect(etrangere.corps.code).toEqual('DROITS');
  // Pas d'oracle : ni le statut, ni le code, ni le message, ni les détails ne distinguent les deux.
  expect(inconnue).toEqual(etrangere);
  expect(await relancesDe(chezAutre)).toEqual([]);

  // Même réponse quand tout le reste est en défaut aussi : la facture se juge avant le compte.
  const sansSiren = await creerCompte();
  await base(
    (sql) => sql`update utilisateurs set email_verifie = false where id = ${sansSiren.userId}`,
  );
  expect(await relancer(sansSiren, chezAutre)).toEqual(etrangere);
  expect(await relancer(sansSiren, crypto.randomUUID())).toEqual(etrangere);
});

it('ordre des vérifications (§ 9) : facture, retard, adresse, SIREN, délai, plafond', async () => {
  const code = ({ status, corps }: { status: number; corps: Corps }) =>
    status === 422 ? `${status} ${corps.details[0].code}` : `${status} ${corps.code}`;

  // Un compte sans SIREN, adresse non confirmée : seule la première vérification en défaut répond.
  const compte = await creerCompte();
  await base(
    (sql) => sql`update utilisateurs set email_verifie = false where id = ${compte.userId}`,
  );
  const autre = await compteRelanceur();
  const aVenir = await creerFacture(compte, { echeance: decaler(aujourdhui(), 5) });
  const enRetard = await creerFacture(compte);
  expect(code(await relancer(compte, await creerFacture(autre)))).toEqual('403 DROITS');
  expect(code(await relancer(compte, aVenir))).toEqual('422 PAS_DE_RETARD');
  expect(code(await relancer(compte, enRetard))).toEqual('403 NON_CONFIRME');
  await base(
    (sql) => sql`update utilisateurs set email_verifie = true where id = ${compte.userId}`,
  );
  // Le SIREN manque aussi, et la facture vient d'être relancée : le SIREN d'abord.
  await consigner(compte, [enRetard], { instant: ilYA(HEURE) });
  expect(code(await relancer(compte, enRetard))).toEqual('422 SIREN');
  await base(
    (sql) => sql`
      update entreprises set profil = jsonb_set(profil, '{seller,siren}', '"443061841"')
       where id = ${compte.entrepriseId}`,
  );
  // Le plafond du jour est atteint aussi : le délai et le plafond sont en défaut, la réponse est 429.
  await consigner(compte, await creerFactures(compte, 20));
  expect(code(await relancer(compte, enRetard))).toEqual('429 LIMITE');
  // Et une adresse mal formée se refuse avant le délai et le plafond : rien à voir avec l'état.
  const mauvaise = await relancer(compte, enRetard, { destinataire: 'a@b.fr, c@d.fr' });
  expect(code(mauvaise)).toEqual('422 DESTINATAIRE');
});

it('délai et plafond en défaut ensemble : réessayer après le plus tardif des deux', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  // Relancée il y a 71 h 30 : le délai se libère dans une demi-heure ; le plafond du jour, à minuit.
  const derniere = ilYA(71.5 * HEURE);
  await consigner(compte, [factureId], { instant: derniere });
  await consigner(compte, await creerFactures(compte, 20));

  const { status, corps } = await relancer(compte, factureId);
  expect(status).toEqual(429);
  const delai = derniere.getTime() + 72 * HEURE;
  const minuit = new Date(await minuitSuivant(aujourdhui())).getTime();
  expect(new Date(corps.details.reessayerApres).getTime()).toEqual(Math.max(delai, minuit));
  expect(corps.details.cause).toEqual(delai > minuit ? 'delai' : 'jour');
});

it('relances simultanées de la même facture : une seule part, les autres donnent 429', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  const reponses = await Promise.all(Array.from({ length: 4 }, () => relancer(compte, factureId)));
  expect(reponses.map((r) => r.status).sort()).toEqual([201, 429, 429, 429]);
  expect((await relancesDe(factureId)).map((r) => r.etat)).toEqual(['envoyee']);
});

it('la 20e et la 21e relance du jour lancées ensemble : une part, l’autre donne 429', async () => {
  const compte = await compteRelanceur();
  await consigner(compte, await creerFactures(compte, 19));
  const [une, autre] = await Promise.all([creerFacture(compte), creerFacture(compte)]);

  const reponses = await Promise.all([relancer(compte, une), relancer(compte, autre)]);
  expect(reponses.map((r) => r.status).sort()).toEqual([201, 429]);
  expect(await envoyeesDuJour(compte.entrepriseId)).toEqual(20);
  expect((await relancesDe(une)).length + (await relancesDe(autre)).length).toEqual(1);
});

/**
 * Attend, dix secondes au plus, que le verrou consultatif de l'entreprise soit `tenu` par une relance en
 * cours d'envoi, ou `attendu` par une relance qui patiente derrière celui que le test tient. La clé est
 * celle de `relancer/limites.ts` : seul le verrou de cette entreprise compte, pas celui d'un autre test.
 */
async function attendreVerrou(entrepriseId: string, etat: 'tenu' | 'attendu'): Promise<void> {
  for (let essai = 0; essai < 200; essai++) {
    const { n } = premier(
      await base(
        (sql) => sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks
         where locktype = 'advisory' and granted = ${etat === 'tenu'}
           and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${cleDuVerrou(entrepriseId)}, 0)`,
      ),
    );
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`le verrou de l’entreprise n’est pas ${etat}`);
}

it('verrou : la relance attend celui de l’entreprise, puis compte ce qui a été consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  // Le test tient le verrou (la clé est celle de `relancer/index.ts`), lance la relance, attend qu'elle
  // patiente, consigne la relance d'un appel concurrent et valide.
  const envoi: { reponse?: ReturnType<typeof relancer> } = {};
  await base((sql) =>
    sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${cleDuVerrou(compte.entrepriseId)}, 0))`;
      envoi.reponse = relancer(compte, factureId);
      await attendreVerrou(compte.entrepriseId, 'attendu');
      expect(await relancesDe(factureId)).toEqual([]);
      await tx`
        insert into relances (entreprise_id, facture_id, niveau, destinataire, objet, corps, message_id, etat)
        values (${compte.entrepriseId}, ${factureId}, 1, ${DESTINATAIRE}, 'o', 'c', 'concurrente', 'envoyee')`;
    }),
  );
  expect(envoi.reponse).toBeDefined();
  const { status, corps } = (await envoi.reponse) as Awaited<ReturnType<typeof relancer>>;
  // Elle compte après le verrou : la relance concurrente est vue, le délai s'applique.
  expect(status, JSON.stringify(corps)).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  expect((await relancesDe(factureId)).length).toEqual(1);
});

it('envoi sous le verrou : pendant l’envoi, le verrou de l’entreprise est tenu et rien n’est consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  const cle = cleDuVerrou(compte.entrepriseId);
  /** Une autre transaction obtiendrait-elle le verrou ? Et que contient `relances` ? */
  const regarder = () =>
    base((sql) =>
      sql.begin(async (tx) => {
        const { libre } = premier(
          await tx<{ libre: boolean }[]>`
          select pg_try_advisory_xact_lock(hashtextextended(${cle}, 0)) as libre`,
        );
        const { n } = premier(
          await tx<{ n: number }[]>`
          select count(*)::int as n from relances where facture_id = ${factureId}`,
        );
        return { libre, n };
      }),
    );

  // L'envoi est lent (3 s, `lent.test`) : on regarde la base pendant qu'il dure. C'est la base qui dit si la
  // transaction, ouverte pour l'envoi, tient le verrou.
  const relance = relancer(compte, factureId, { destinataire: 'client@lent.test' });
  await attendreVerrou(compte.entrepriseId, 'tenu');
  expect(await regarder()).toEqual({ libre: false, n: 0 });

  expect((await relance).status).toEqual(201);
  // Validée : la relance est consignée, et le verrou rendu.
  expect(await regarder()).toEqual({ libre: true, n: 1 });
});

it('le verrou est celui d’une entreprise : une autre relance, ailleurs, ne l’attend pas', async () => {
  const compte = await compteRelanceur();
  const ailleurs = await compteRelanceur();
  const factureAilleurs = await creerFacture(ailleurs);

  let status = 0;
  await base((sql) =>
    sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${cleDuVerrou(compte.entrepriseId)}, 0))`;
      // Tant que le verrou de `compte` est tenu, `ailleurs` relance sans attendre.
      status = (await relancer(ailleurs, factureAilleurs)).status;
    }),
  );
  expect(status).toEqual(201);
});

it('verrou tenu trop longtemps : 429 LIMITE au bout de 10 secondes, rien d’envoyé ni de consigné', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);

  // Le test tient le verrou de l'entreprise (une autre relance en cours d'envoi, qui ne finit pas).
  const attente: { debut: number; fin: number; reponse?: { status: number; corps: Corps } } = {
    debut: 0,
    fin: 0,
  };
  await base((sql) =>
    sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${cleDuVerrou(compte.entrepriseId)}, 0))`;
      attente.debut = Date.now();
      // Sans délai du verrou, la relance attendrait ce test, qui l'attend : le garde-fou l'en sort.
      let minuteur: ReturnType<typeof setTimeout> | undefined;
      const garde = new Promise<never>((_, rejet) => {
        minuteur = setTimeout(
          () => rejet(new Error('la relance attend le verrou sans limite')),
          30_000,
        );
      });
      try {
        attente.reponse = await Promise.race([relancer(compte, factureId), garde]);
      } finally {
        clearTimeout(minuteur);
      }
      attente.fin = Date.now();
    }),
  );
  const { status, corps } = attente.reponse ?? { status: 0, corps: {} };
  expect(status, JSON.stringify(corps)).toEqual(429);
  expect(corps.code).toEqual('LIMITE');
  // Elle a attendu les 10 secondes du verrou, pas davantage de beaucoup.
  const duree = attente.fin - attente.debut;
  expect(duree >= 9_500 && duree < 20_000, `${duree} ms`).toBeTruthy();
  // Réessayer dans quelques secondes.
  const apres = new Date(corps.details.reessayerApres).getTime();
  expect(
    apres > attente.fin - 1_000 && apres < attente.fin + 30_000,
    corps.details.reessayerApres,
  ).toBeTruthy();
  expect(corps.details.cause).toEqual('verrou');
  expect(await messagesRemis(factureId)).toEqual([]);
  expect(await relancesDe(factureId)).toEqual([]);

  // Le verrou rendu, la relance passe.
  expect((await relancer(compte, factureId)).status).toEqual(201);
});

it('sans jeton, ou avec un jeton refusé : 401 SESSION', async () => {
  const compte = await compteRelanceur();
  const factureId = await creerFacture(compte);
  const corps = { factureId, destinataire: DESTINATAIRE, objet: OBJET, corps: CORPS };
  // Sans cookie, avec un cookie qui n'est pas une session, avec un jeton de session altéré.
  const temoin = compte.cookie.replace(/=[^;]*/, (v) => `${v.slice(0, -4)}AAAA`);
  for (const cookie of [
    '',
    'facturx_connecte=1',
    '__Secure-facturx.session_token=faux.faux',
    temoin,
  ]) {
    const reponse = await appeler('relancer', cookie, corps);
    expect(reponse.status).toEqual(401);
    expect((await reponse.json()).code).toEqual('SESSION');
  }
  expect(await relancesDe(factureId)).toEqual([]);
});
