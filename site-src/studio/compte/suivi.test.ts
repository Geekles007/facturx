import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { toPortableJson } from '../../shared/portable.js';
import { t } from '../i18n.js';
import { defaultAppearance } from '../library.js';
import { buildInvoice, type InvoiceForm } from '../model.js';
import { sampleForm } from '../sample.js';
import { store } from '../store.js';
import { resteDeLigne } from './factures.js';
import { lecteurPdfIntegre } from './fiche.js';
import { ajouterJours, periode } from './periode.js';
import { ErreurServeur, type Serveur } from './serveur.js';
import {
  annulerPaiement,
  aujourdhuiParis,
  type ChiffresDevise,
  chiffresParDevise,
  DUREE_URL_PDF_S,
  deviseDuCompte,
  ECHEANCES_JOURS,
  echeancesProches,
  enregistrerPaiement,
  facturesEnRetard,
  filtrer,
  type LigneSuivi,
  ligneSuivi,
  lireMontant,
  listerSuivi,
  marquerPayee,
  messageDErreur,
  messageDe,
  montantSaisi,
  ordonnerPaiements,
  type Paiement,
  paiementsDe,
  pdfDe,
  relancesDe,
  tableauDeBord,
  urlPdf,
} from './suivi.js';
import {
  insererFactureServeur,
  type OptionsFacture,
  sansServeur,
  serveurSimule,
  siteDuFichier,
} from './test-aide.js';

/**
 * Le suivi des factures : sans pile, les phrases des refus, la lecture des montants et les filtres ;
 * contre le serveur à nous (`FACTURX_SERVEUR_TESTS=1`), des factures vraiment émises, leurs
 * paiements, leurs statuts relus dans la vue, et leur PDF.
 */

/** Le serveur que `suivi.ts` emploie par `serveurHttp()` : celui de l'essai en cours. */
const session = vi.hoisted(() => ({ serveur: undefined as unknown }));
vi.mock('./serveur.js', async (original) => {
  const vrai = await original<typeof import('./serveur.js')>();
  // Avec des arguments, c'est le banc (`siteDeTest`) qui fabrique le client d'un navigateur.
  return {
    ...vrai,
    serveurHttp: (...a: Parameters<typeof vrai.serveurHttp>) =>
      a.length > 0 ? vrai.serveurHttp(...a) : session.serveur,
  };
});

const phrases = t.compte.suivi;

const compteUi = (entrepriseId: string) => ({
  email: 'essai@facturx.test',
  confirme: true,
  entrepriseId,
  suppressionDemandeeLe: undefined,
  motDePasse: true,
  session: 'active' as const,
});

const uiAvant = store.get().ui;

afterEach(() => {
  store.set({ ui: uiAvant });
  session.serveur = undefined;
});

/** Connecte le suivi au serveur `serveur`, pour l'entreprise `entrepriseId`. */
function connecter(serveur: unknown, entrepriseId: string): void {
  session.serveur = serveur;
  store.set((s) => ({ ui: { ...s.ui, compte: compteUi(entrepriseId), connexion: undefined } }));
}

// ---------- sans pile ----------

/** Un serveur qui échoue au moindre appel : rien ne doit partir. */
const aucunAppel = new Proxy(
  {},
  {
    get: (_cible, nom) =>
      nom === 'then'
        ? undefined
        : () => {
            throw new Error('aucun appel attendu');
          },
  },
);

/** Un refus du serveur. */
const refusServeur = (status: number, code: string, details?: unknown) =>
  new ErreurServeur(status, code, 'refus', details);

describe('les refus, en phrases de l’interface (sans pile)', () => {
  test('chaque refus des paiements a sa phrase', () => {
    const refus = (message: string) => messageDErreur({ code: 'P0001', message }, 400);
    expect(refus('PAIEMENT_EXCESSIF')).toBe(phrases.erreurs.excessif);
    expect(refus('PAIEMENT_DATE')).toBe(phrases.erreurs.date);
    expect(refus('PAIEMENT_AVOIR')).toBe(phrases.erreurs.avoir);
    expect(refus('PAIEMENT_ANNULATION')).toBe(phrases.erreurs.annulation);
    // Les quatre phrases sont distinctes, et ne reprennent jamais le code du serveur.
    const toutes = ['EXCESSIF', 'DATE', 'AVOIR', 'ANNULATION'].map((c) => refus(`PAIEMENT_${c}`));
    expect(new Set(toutes).size).toBe(4);
    for (const phrase of toutes) expect(phrase).not.toMatch(/PAIEMENT_/);
  });

  test('droits, session, réseau, serveur, valeur illisible, inconnu', () => {
    const rls = 'new row violates row-level security policy for table "paiements"';
    expect(messageDErreur({ code: '42501', message: rls }, 403)).toBe(phrases.erreurs.droits);
    expect(messageDErreur({ code: 'PGRST301', message: 'JWT expired' }, 401)).toBe(
      phrases.erreurs.session,
    );
    expect(messageDErreur({ code: '', message: 'TypeError: fetch failed' }, 0)).toBe(
      phrases.erreurs.reseau,
    );
    expect(messageDErreur({ message: 'Bad gateway' }, 502)).toBe(phrases.erreurs.serveur);
    expect(messageDErreur({ code: '22P02', message: 'invalid input syntax' }, 400)).toBe(
      phrases.erreurs.invalide,
    );
    expect(messageDErreur({ code: '23514', message: 'check' }, 400)).toBe(phrases.erreurs.invalide);
    expect(messageDErreur({ code: 'XX000', message: 'quelque chose' }, 400)).toBe(
      phrases.erreurs.autre,
    );
    expect(messageDErreur(null, 400)).toBe(phrases.erreurs.autre);
  });

  test('une session refusée à l’écriture : la connexion s’ouvre, rien n’est levé', async () => {
    const { serveur } = serveurSimule({
      annulerPaiement: () => Promise.reject(refusServeur(401, 'SESSION')),
    });
    connecter(serveur, 'e-1');
    expect(await annulerPaiement('p-1')).toEqual({ ok: false, message: phrases.erreurs.session });
    expect(store.get().ui.compte?.session).toBe('expiree');
    expect(store.get().ui.connexion).toBe('connexion');
  });

  test('le réseau coupé : la phrase du réseau, jamais une exception', async () => {
    const { serveur } = serveurSimule({
      enregistrerPaiement: () => Promise.reject(refusServeur(0, 'RESEAU')),
    });
    connecter(serveur, 'e-1');
    const p = { factureId: 'f-1', date: '2026-11-04', montant: 100, moyen: 'virement' as const };
    expect(await enregistrerPaiement(p)).toEqual({ ok: false, message: phrases.erreurs.reseau });
    // `fetch` qui lève (Chrome, Firefox, Safari, Node) : c'est encore le réseau.
    for (const texte of ['Failed to fetch', 'NetworkError when attempting', 'Load failed']) {
      const leve = serveurSimule({
        enregistrerPaiement: () => Promise.reject(new TypeError(texte)),
      }).serveur;
      connecter(leve, 'e-1');
      expect(await enregistrerPaiement(p)).toEqual({ ok: false, message: phrases.erreurs.reseau });
    }
  });

  test('une exception qui n’est pas le réseau : un message honnête, le détail en console', async () => {
    const console = vi.spyOn(globalThis.console, 'error').mockImplementation(() => undefined);
    try {
      connecter(aucunAppel, 'e-1');
      const p = { factureId: 'f-1', date: '2026-11-04', montant: 100, moyen: 'virement' as const };
      const inattendue = { ok: false, message: phrases.erreurs.inattendue };
      expect(await enregistrerPaiement(p)).toEqual(inattendue);
      expect(await annulerPaiement('p-1')).toEqual(inattendue);
      expect(await marquerPayee('f-1', '2026-11-04', 100)).toEqual(inattendue);
      expect(console).toHaveBeenCalledTimes(3);
      expect(messageDe(new TypeError('x is not a function'))).toBe(phrases.erreurs.inattendue);
      expect(phrases.erreurs.inattendue).not.toBe(phrases.erreurs.reseau);
      // La liste l'affiche aussi : la phrase ne renvoie pas à la seule fiche.
      expect(phrases.erreurs.inattendue).not.toMatch(/fiche/);
    } finally {
      console.mockRestore();
    }
  });

  test('« Marquer comme payée » : le montant confirmé, ou rien si le reste dû a changé', async () => {
    const ligne = (resteDu: number) => () => ({
      lignes: [{ facture_id: 'f-1', entreprise_id: 'e-1', reste_du: resteDu, statut: 'a_payer' }],
    });
    // Un autre onglet a payé 1 000 depuis l'affichage : rien ne part.
    const change = serveurSimule({ listerSuivi: ligne(5000) });
    connecter(change.serveur, 'e-1');
    expect(await marquerPayee('f-1', '2026-11-04', 6000)).toEqual({
      ok: false,
      message: phrases.erreurs.resteChange,
    });
    expect(change.appels).toEqual([['listerSuivi', { facture_id: 'f-1' }]]);
    // Le même reste : le paiement est celui qui a été confirmé.
    const meme = serveurSimule({ listerSuivi: ligne(6000), enregistrerPaiement: () => ({}) });
    connecter(meme.serveur, 'e-1');
    expect(await marquerPayee('f-1', '2026-11-04', 6000)).toEqual({ ok: true });
    expect(meme.appels.filter((a) => a[0] === 'enregistrerPaiement')).toEqual([
      [
        'enregistrerPaiement',
        'f-1',
        { date: '2026-11-04', montant: 6000, moyen: 'autre', note: null },
      ],
    ]);
  });

  test('sans compte chargé : rien ne part, et le Studio le dit', async () => {
    session.serveur = aucunAppel;
    store.set((s) => ({ ui: { ...s.ui, compte: undefined } }));
    await expect(listerSuivi({})).rejects.toThrow(phrases.erreurs.sansCompte);
    expect(
      await enregistrerPaiement({ factureId: 'f', date: '2026-11-04', montant: 1, moyen: 'autre' }),
    ).toEqual({ ok: false, message: phrases.erreurs.sansCompte });
  });

  test('annuler un paiement déjà annulé : aucune ligne touchée, un message', async () => {
    const { serveur, appels } = serveurSimule({
      annulerPaiement: () =>
        Promise.reject(refusServeur(409, 'REGLE', { message: 'DEJA_ANNULE', sqlstate: 'P0001' })),
    });
    connecter(serveur, 'e-1');
    expect(await annulerPaiement('p-9')).toEqual({
      ok: false,
      message: phrases.erreurs.dejaAnnule,
    });
    // Un seul paiement visé, par son identifiant ; le serveur n'annule que s'il est encore actif.
    expect(appels).toEqual([['annulerPaiement', 'p-9']]);
    // Introuvable (404) : de même, un message.
    connecter(
      serveurSimule({ annulerPaiement: () => Promise.reject(refusServeur(404, 'INTROUVABLE')) })
        .serveur,
      'e-1',
    );
    expect(await annulerPaiement('p-9')).toEqual({
      ok: false,
      message: phrases.erreurs.dejaAnnule,
    });
  });
});

describe('le montant saisi (sans pile)', () => {
  test('lu comme dans l’éditeur, en centimes', () => {
    expect(lireMontant('1 234,56')).toEqual({ ok: true, montant: 123456 });
    expect(lireMontant('1234.5')).toEqual({ ok: true, montant: 123450 });
    expect(lireMontant('12')).toEqual({ ok: true, montant: 1200 });
  });

  test('vide, illisible, nul, négatif ou trop précis : refusé, avec sa phrase', () => {
    expect(lireMontant('')).toEqual({ ok: false, message: phrases.montant.vide });
    expect(lireMontant('  ')).toEqual({ ok: false, message: phrases.montant.vide });
    expect(lireMontant('douze')).toEqual({ ok: false, message: phrases.montant.illisible });
    expect(lireMontant('0')).toEqual({ ok: false, message: phrases.montant.positif });
    expect(lireMontant('0,00')).toEqual({ ok: false, message: phrases.montant.positif });
    expect(lireMontant('-5')).toEqual({ ok: false, message: phrases.montant.positif });
    expect(lireMontant('12,345')).toEqual({ ok: false, message: phrases.montant.decimales });
  });

  test('un montant nul, négatif ou fractionnaire n’appelle pas le serveur', async () => {
    connecter(aucunAppel, 'e-1');
    for (const montant of [0, -100, 12.5, Number.NaN]) {
      expect(
        await enregistrerPaiement({ factureId: 'f', date: '2026-11-04', montant, moyen: 'autre' }),
      ).toEqual({ ok: false, message: phrases.montant.positif });
    }
  });

  test('le reste dû proposé à la saisie se relit au centime près', () => {
    for (const c of [1, 99, 100, 123456, 370363]) {
      expect(lireMontant(montantSaisi(c))).toEqual({ ok: true, montant: c });
    }
  });
});

describe('les filtres et l’ordre (sans pile)', () => {
  test('seuls les filtres renseignés s’appliquent', () => {
    expect(filtrer({})).toEqual({});
    expect(
      filtrer({ statut: 'en_retard', clientId: 'c-1', debut: '2026-01-01', fin: '2026-12-31' }),
    ).toEqual({
      statut: ['en_retard'],
      client_id: 'c-1',
      debut: '2026-01-01',
      fin: '2026-12-31',
    });
  });

  test('la liste : la vue de l’entreprise, filtrée, en camelCase, page par page', async () => {
    const ligne = {
      facture_id: 'f-1',
      entreprise_id: 'e-1',
      numero: 'F-2026-0001',
      type_code: '380',
      date_emission: '2026-11-04',
      date_echeance: '2026-10-01',
      client_id: 'c-1',
      client_nom: 'Client',
      client_email: null,
      devise: 'EUR',
      ht: 1000,
      ttc: '1200',
      net_a_payer: 1200,
      encaisse: 200,
      avoirs: 0,
      reste_du: 1000,
      statut: 'en_retard',
      jours_retard: 34,
    };
    const { serveur, appels } = serveurSimule({
      listerSuivi: (f: { depuis?: string }) =>
        f.depuis === undefined
          ? { lignes: Array.from({ length: 1000 }, () => ligne), suivant: 'rang-1000' }
          : { lignes: [ligne] },
    });
    connecter(serveur, 'e-1');
    const lignes = await listerSuivi({ statut: 'en_retard' });
    expect(lignes).toHaveLength(1001);
    expect(lignes[0]).toEqual({
      factureId: 'f-1',
      entrepriseId: 'e-1',
      numero: 'F-2026-0001',
      typeCode: '380',
      dateEmission: '2026-11-04',
      dateEcheance: '2026-10-01',
      clientId: 'c-1',
      clientNom: 'Client',
      clientEmail: null,
      devise: 'EUR',
      ht: 1000,
      ttc: 1200,
      netAPayer: 1200,
      encaisse: 200,
      avoirs: 0,
      resteDu: 1000,
      statut: 'en_retard',
      joursRetard: 34,
    });
    // Deux pages, la seconde depuis le curseur de la première ; le serveur ne lit que
    // l'entreprise de la session.
    expect(appels).toEqual([
      ['listerSuivi', { statut: ['en_retard'], ordre: 'emission' }],
      ['listerSuivi', { statut: ['en_retard'], ordre: 'emission', depuis: 'rang-1000' }],
    ]);
  });

  test('les paiements actifs d’abord, puis les annulés, chacun dans l’ordre des dates', () => {
    const p = (id: string, date: string, annuleLe: string | null): Paiement => ({
      id,
      factureId: 'f',
      date,
      montant: 1,
      moyen: 'autre',
      note: null,
      creeLe: `${date}T10:00:00Z`,
      annuleLe,
    });
    const ordre = ordonnerPaiements([
      p('a', '2026-11-03', '2026-11-04T09:00:00Z'),
      p('b', '2026-11-02', null),
      p('c', '2026-11-01', '2026-11-04T09:00:00Z'),
      p('d', '2026-11-01', null),
    ]).map((x) => x.id);
    expect(ordre).toEqual(['d', 'b', 'c', 'a']);
  });

  test('aujourd’hui à Paris, quand UTC est encore la veille', () => {
    expect(aujourdhuiParis(new Date('2026-11-06T23:30:00Z'))).toBe('2026-11-07');
    expect(aujourdhuiParis(new Date('2026-07-14T22:30:00Z'))).toBe('2026-07-15');
    expect(aujourdhuiParis(new Date('2026-11-07T10:00:00Z'))).toBe('2026-11-07');
  });
});

describe('l’affichage (sans pile)', () => {
  const ligne = (statut: LigneSuivi['statut'], netAPayer: number, resteDu: number): LigneSuivi => ({
    factureId: 'f',
    entrepriseId: 'e',
    numero: 'F-1',
    typeCode: '380',
    dateEmission: '2026-11-04',
    dateEcheance: null,
    clientId: null,
    clientNom: 'Client',
    clientEmail: null,
    devise: 'EUR',
    ht: netAPayer,
    ttc: netAPayer,
    netAPayer,
    encaisse: netAPayer - resteDu,
    avoirs: 0,
    resteDu,
    statut,
    joursRetard: null,
  });

  test('une facture à rembourser le dit, au montant à rendre, sans signe', () => {
    expect(resteDeLigne(ligne('a_rembourser', 12000, -1000))).toBe(
      phrases.liste.aRembourser('10,00 €'),
    );
    expect(resteDeLigne(ligne('payee_en_partie', 12000, 2000))).toBe(
      phrases.liste.reste('20,00 €'),
    );
    // Rien à ajouter quand le reste est le net à payer, ou qu'il est nul.
    expect(resteDeLigne(ligne('a_payer', 12000, 12000))).toBe('');
    expect(resteDeLigne(ligne('payee', 12000, 0))).toBe('');
  });

  test('le lecteur PDF du navigateur : absent seulement quand il le dit', () => {
    expect(lecteurPdfIntegre({ pdfViewerEnabled: false })).toBe(false);
    expect(lecteurPdfIntegre({ pdfViewerEnabled: true })).toBe(true);
    // Un navigateur qui ne connaît pas la propriété garde l'aperçu (comportement d'avant).
    expect(lecteurPdfIntegre({})).toBe(true);
    expect(lecteurPdfIntegre(undefined)).toBe(true);
  });
});

describe('le tableau de bord (sans pile)', () => {
  const chiffres = (devise: string, n: number): ChiffresDevise => ({
    devise,
    factureHt: n,
    encaisse: n + 1,
    resteAEncaisser: n + 2,
    retardMontant: n + 3,
    retardNombre: n + 4,
  });
  const zeros = (devise: string): ChiffresDevise => ({
    devise,
    factureHt: 0,
    encaisse: 0,
    resteAEncaisser: 0,
    retardMontant: 0,
    retardNombre: 0,
  });

  test('une ligne par devise, lue par `tableau_de_bord`, telle que la base la rend', async () => {
    const { serveur, appels } = serveurSimule({
      lireTableau: () => ({
        lignes: [
          {
            devise: 'EUR',
            facture_ht: '13500',
            encaisse: 2600,
            reste_a_encaisser: '20800',
            retard_montant: 7200,
            retard_nombre: 2,
          },
          {
            devise: 'USD',
            facture_ht: 29500,
            encaisse: '0',
            reste_a_encaisser: 36600,
            retard_montant: '1200',
            retard_nombre: 1,
          },
        ],
      }),
    });
    connecter(serveur, 'e-1');
    // Deux lignes, chacune telle quelle : rien d'additionné d'une devise à l'autre.
    expect(await tableauDeBord('2026-11-01', '2026-11-30')).toEqual([
      {
        devise: 'EUR',
        factureHt: 13500,
        encaisse: 2600,
        resteAEncaisser: 20800,
        retardMontant: 7200,
        retardNombre: 2,
      },
      {
        devise: 'USD',
        factureHt: 29500,
        encaisse: 0,
        resteAEncaisser: 36600,
        retardMontant: 1200,
        retardNombre: 1,
      },
    ]);
    // Un seul appel : la fonction de la base, sur la période demandée.
    expect(appels).toEqual([['lireTableau', { debut: '2026-11-01', fin: '2026-11-30' }]]);
  });

  test('aucune devise présente : aucune ligne ; un refus : levé avec sa phrase', async () => {
    connecter(serveurSimule({ lireTableau: () => ({ lignes: [] }) }).serveur, 'e-1');
    expect(await tableauDeBord('2026-01-01', '2026-12-31')).toEqual([]);
    const refuse = (status: number, code: string) =>
      serveurSimule({ lireTableau: () => Promise.reject(refusServeur(status, code)) }).serveur;
    connecter(refuse(502, 'INCONNU'), 'e-1');
    await expect(tableauDeBord('2026-01-01', '2026-12-31')).rejects.toThrow(
      phrases.erreurs.serveur,
    );
    // La session refusée : la connexion s'ouvre.
    connecter(refuse(401, 'SESSION'), 'e-1');
    await expect(tableauDeBord('2026-01-01', '2026-12-31')).rejects.toThrow(
      phrases.erreurs.session,
    );
    expect(store.get().ui.connexion).toBe('connexion');
    // Sans compte chargé : rien ne part.
    session.serveur = aucunAppel;
    store.set((s) => ({ ui: { ...s.ui, compte: undefined } }));
    await expect(tableauDeBord('2026-01-01', '2026-12-31')).rejects.toThrow(
      phrases.erreurs.sansCompte,
    );
    await expect(facturesEnRetard()).rejects.toThrow(phrases.erreurs.sansCompte);
    await expect(echeancesProches('2026-11-07')).rejects.toThrow(phrases.erreurs.sansCompte);
  });

  test('la devise du compte d’abord, à zéro si elle n’a rien ; puis les autres, chacune telle quelle', () => {
    // Aucune ligne : la devise du compte, à zéro.
    expect(chiffresParDevise([], 'EUR')).toEqual([zeros('EUR')]);
    expect(chiffresParDevise([], 'CHF')).toEqual([zeros('CHF')]);
    // La devise du compte en tête, les autres dans l'ordre de leur code.
    const usd = chiffres('USD', 10);
    const eur = chiffres('EUR', 20);
    const chf = chiffres('CHF', 30);
    expect(chiffresParDevise([usd, eur, chf], 'EUR')).toEqual([eur, chf, usd]);
    expect(chiffresParDevise([usd, eur, chf], 'USD')).toEqual([usd, chf, eur]);
    // La devise du compte n'a rien : ses zéros, puis les lignes de la base, sans rien y ajouter.
    expect(chiffresParDevise([usd], 'EUR')).toEqual([zeros('EUR'), usd]);
  });

  test('la devise du compte : celle du profil, ou l’EUR', () => {
    const avant = store.get().company;
    try {
      store.set({ company: { ...avant, defaults: { ...avant.defaults, currency: 'USD' } } });
      expect(deviseDuCompte()).toBe('USD');
      store.set({ company: { ...avant, defaults: { ...avant.defaults, currency: ' ' } } });
      expect(deviseDuCompte()).toBe('EUR');
    } finally {
      store.set({ company: avant });
    }
  });

  test('les factures en retard : la vue, `en_retard`, la plus en retard d’abord', async () => {
    const { serveur, appels } = serveurSimule();
    connecter(serveur, 'e-1');
    expect(await facturesEnRetard()).toEqual([]);
    // `ordre: retard` : `jours_retard` décroissant, puis le numéro.
    expect(appels).toEqual([['listerSuivi', { statut: ['en_retard'], ordre: 'retard' }]]);
  });

  test('les échéances des 15 prochains jours : à payer ou payées en partie, échéance dans [J, J + 15]', async () => {
    expect(ECHEANCES_JOURS).toBe(15);
    const { serveur, appels } = serveurSimule();
    connecter(serveur, 'e-1');
    expect(await echeancesProches('2026-11-25')).toEqual([]);
    // `ordre: echeance` : `date_echeance` croissante, puis le numéro.
    expect(appels).toEqual([
      [
        'listerSuivi',
        {
          statut: ['a_payer', 'payee_en_partie'],
          echeance_debut: '2026-11-25',
          echeance_fin: '2026-12-10',
          ordre: 'echeance',
        },
      ],
    ]);
  });
});

// ---------- contre la pile ----------

const site = siteDuFichier();

/** Un compte neuf, et son entreprise. */
async function compteDeTest(): Promise<{ serveur: Serveur; entrepriseId: string }> {
  const { serveur, entrepriseId } = await (await site()).compte();
  return { serveur, entrepriseId };
}

/** Une facture insérée pour l'entreprise, sans passer par `emettre`. */
const insererFacture = async (entrepriseId: string, o: OptionsFacture) =>
  insererFactureServeur(await site(), entrepriseId, o);

/**
 * Émet `form` par `emettre`, comme le Studio : un brouillon du compte, puis l'appel avec sa version.
 * Rend l'identifiant et le numéro attribué.
 */
async function emettre(
  serveur: Serveur,
  form: InvoiceForm,
  clientId?: string,
): Promise<{ id: string; numero: string }> {
  const appearance = defaultAppearance();
  const b = await serveur.creerBrouillon(crypto.randomUUID(), {
    form: JSON.parse(toPortableJson(form, { compact: true })),
    appearance: JSON.parse(toPortableJson(appearance, { compact: true })),
  });
  const corps = toPortableJson(
    {
      brouillonId: b.id,
      version: b.version,
      invoice: buildInvoice(form).invoice,
      appearance,
      ...(clientId ? { clientId } : {}),
    },
    { compact: true },
  );
  return serveur.emettre(new Blob([corps], { type: 'application/json' }));
}

/** Un compte neuf, connecté au suivi, et une facture émise (l'exemple du Studio, daté du jour). */
async function factureEmise(modifier?: (f: InvoiceForm) => void) {
  const { serveur, entrepriseId } = await compteDeTest();
  connecter(serveur, entrepriseId);
  const form = sampleForm(aujourdhuiParis());
  modifier?.(form);
  const facture = await emettre(serveur, form);
  const ligne = await ligneSuivi(facture.id);
  if (!ligne) throw new Error('ligne de suivi absente');
  return { serveur, entrepriseId, facture, ligne, form };
}

describe.skipIf(sansServeur)('le suivi contre le serveur, factures insérées', () => {
  test('un avoir ne se paie pas (`PAIEMENT_AVOIR`) ; son TTC réduit le reste dû', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    connecter(serveur, entrepriseId);
    const facture = await insererFacture(entrepriseId, { prefixe: 'F', ttc: 12000 });
    const avoir = await insererFacture(entrepriseId, {
      prefixe: 'AV',
      typeCode: '381',
      ttc: 2000,
      origine: facture,
    });
    // L'avoir n'a pas de ligne de suivi : il ne se paie pas.
    expect(await ligneSuivi(avoir)).toBeUndefined();
    expect(
      await enregistrerPaiement({
        factureId: avoir,
        date: aujourdhuiParis(),
        montant: 1,
        moyen: 'autre',
      }),
    ).toEqual({ ok: false, message: phrases.erreurs.avoir });
    // La vue déduit l'avoir ; le reste dû qu'elle donne borne le paiement suivant.
    expect(await ligneSuivi(facture)).toMatchObject({
      avoirs: 2000,
      resteDu: 10000,
      statut: 'a_payer',
    });
    expect(
      await enregistrerPaiement({
        factureId: facture,
        date: aujourdhuiParis(),
        montant: 10001,
        moyen: 'virement',
      }),
    ).toEqual({ ok: false, message: phrases.erreurs.excessif });
    expect(await marquerPayee(facture, aujourdhuiParis(), 10000)).toEqual({ ok: true });
    expect(await ligneSuivi(facture)).toMatchObject({
      encaisse: 10000,
      resteDu: 0,
      statut: 'payee',
    });
  }, 60_000);

  test('la facture d’une autre entreprise : refusée sans rien en dire, rien d’écrit', async () => {
    const a = await compteDeTest();
    const facture = await insererFacture(a.entrepriseId, { prefixe: 'F' });
    const autre = await compteDeTest();
    connecter(autre.serveur, autre.entrepriseId);
    expect(
      await enregistrerPaiement({
        factureId: facture,
        date: aujourdhuiParis(),
        montant: 1,
        moyen: 'autre',
      }),
    ).toEqual({ ok: false, message: phrases.erreurs.droits });
    expect(await ligneSuivi(facture)).toBeUndefined();
    expect(await paiementsDe(facture)).toEqual([]);
    expect(await listerSuivi({})).toEqual([]);
    const paiements = await (await site()).requete(
      'select id from paiements where facture_id = $1',
      [facture],
    );
    expect(paiements).toEqual([]);
  }, 60_000);

  test('« Marquer comme payée » après un paiement fait ailleurs : refusé, puis au nouveau reste', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    connecter(serveur, entrepriseId);
    const facture = await insererFacture(entrepriseId, { prefixe: 'F', ttc: 12000 });
    const jour = aujourdhuiParis();
    // La fiche affichait 12 000 ; un autre onglet enregistre 2 000 entre-temps.
    expect(
      await enregistrerPaiement({ factureId: facture, date: jour, montant: 2000, moyen: 'cheque' }),
    ).toEqual({ ok: true });
    expect(await marquerPayee(facture, jour, 12000)).toEqual({
      ok: false,
      message: phrases.erreurs.resteChange,
    });
    expect((await paiementsDe(facture)).map((p) => p.montant)).toEqual([2000]);
    expect(await marquerPayee(facture, jour, 10000)).toEqual({ ok: true });
    expect((await paiementsDe(facture)).map((p) => p.montant)).toEqual([2000, 10000]);
    expect(await ligneSuivi(facture)).toMatchObject({ statut: 'payee', resteDu: 0 });
  }, 60_000);

  test('le PDF : lu au chemin enregistré avec la facture ; absent, « PDF indisponible »', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    connecter(serveur, entrepriseId);
    // Un chemin qui n'est pas `<entreprise>/<facture>.pdf` : c'est celui de la facture qui compte.
    const chemin = (id: string) => `${entrepriseId}/ailleurs-${id}.pdf`;
    const facture = await insererFacture(entrepriseId, { prefixe: 'F', pdfChemin: chemin });
    const octets = new TextEncoder().encode('%PDF-1.7\n% essai du chemin\n%%EOF\n');
    await (await site()).stockage.deposer('factures', chemin(facture), octets, 'application/pdf', {
      remplacer: false,
    });
    const pdf = await pdfDe(facture);
    expect(new TextDecoder().decode(new Uint8Array(await pdf.arrayBuffer()))).toContain(
      'essai du chemin',
    );
    // Sans fichier déposé : la phrase dit ce qui manque, pas le réseau.
    const sansPdf = await insererFacture(entrepriseId, { prefixe: 'F' });
    // Le code de l'erreur dit à la fiche qu'un nouvel essai ne servirait à rien.
    await expect(pdfDe(sansPdf)).rejects.toMatchObject({
      message: phrases.erreurs.pdfIndisponible,
      code: 'PDF_INDISPONIBLE',
    });
    // La facture d'une autre entreprise : rien à signer.
    const autre = await compteDeTest();
    connecter(autre.serveur, autre.entrepriseId);
    await expect(urlPdf(facture)).rejects.toThrow(phrases.erreurs.introuvable);
  }, 60_000);

  test('les relances de la facture, la plus récente d’abord, envoyées, incertaines ou refusées', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    connecter(serveur, entrepriseId);
    const facture = await insererFacture(entrepriseId, { prefixe: 'F' });
    const relance = (niveau: number, envoyeeLe: string, etat: string, messageId: string | null) =>
      site().then((s) =>
        s.requete(
          `insert into relances (entreprise_id, facture_id, niveau, envoyee_le, destinataire, objet,
             corps, message_id, etat)
           values ($1, $2, $3, $4, 'compta@client-demo.fr', $5, 'Bonjour', $6, $7)`,
          [entrepriseId, facture, niveau, envoyeeLe, `Relance ${niveau}`, messageId, etat],
        ),
      );
    await relance(1, '2026-11-01T09:00:00Z', 'envoyee', '<m-1@essai>');
    await relance(2, '2026-11-04T09:00:00Z', 'refusee', null);
    // Consignée `envoyee` sans identifiant : le service d'envoi n'a pas répondu à temps.
    await relance(2, '2026-11-05T09:00:00Z', 'envoyee', null);
    expect(
      (await relancesDe(facture)).map((r) => [r.niveau, r.etat, r.incertaine, r.objet]),
    ).toEqual([
      [2, 'envoyee', true, 'Relance 2'],
      [2, 'refusee', false, 'Relance 2'],
      [1, 'envoyee', false, 'Relance 1'],
    ]);
  }, 60_000);

  test('le tableau de bord : une ligne par devise, les retards et les échéances, rien de mélangé', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    connecter(serveur, entrepriseId);
    const J = aujourdhuiParis();
    const jour = (n: number) => ajouterJours(J, n);
    // Les factures de la période sont émises aujourd'hui ; les anciennes, il y a 400 jours : hors du
    // mois comme de l'année, quel que soit le jour où l'essai tourne.
    const ancienne = jour(-400);
    const facture = (prefixe: string, o: Omit<Parameters<typeof insererFacture>[1], 'prefixe'>) =>
      insererFacture(entrepriseId, { prefixe, ...o });
    // EUR : E1 payée en partie (échéance J + 10) ; E2 et E3 en retard (30 et 3 jours) ; E4 à J + 16,
    // hors des quinze jours ; E5 à l'échéance du jour ; E6 à J + 15, mais payée.
    const e1 = await facture('E1', { ht: 10000, ttc: 12000, echeance: jour(10) });
    const e2 = await facture('E2', {
      ht: 5000,
      ttc: 6000,
      emission: ancienne,
      echeance: jour(-30),
    });
    const e3 = await facture('E3', { ht: 1000, ttc: 1200, emission: ancienne, echeance: jour(-3) });
    await facture('E4', { ht: 2000, ttc: 2400, echeance: jour(16) });
    const e5 = await facture('E5', { ht: 1000, ttc: 1200, echeance: J });
    const e6 = await facture('E6', { ht: 500, ttc: 600, echeance: jour(15) });
    // USD : U1 à J + 15, créditée par l'avoir UA ; U2 en retard de 10 jours.
    const u1 = await facture('U1', { devise: 'USD', ht: 30000, ttc: 36000, echeance: jour(15) });
    const u2 = await facture('U2', {
      devise: 'USD',
      ht: 1000,
      ttc: 1200,
      emission: ancienne,
      echeance: jour(-10),
    });
    await facture('UA', { devise: 'USD', typeCode: '381', ht: 500, ttc: 600, origine: u1 });
    for (const [id, montant] of [
      [e1, 2000],
      [e6, 600],
    ] as const) {
      expect(
        await enregistrerPaiement({ factureId: id, date: J, montant, moyen: 'virement' }),
      ).toEqual({ ok: true });
    }

    // EUR : facturé E1 + E4 + E5 + E6 ; encaissé 2 000 + 600 ; reste E1 10 000 + E2 + E3 + E4 + E5 ;
    // en retard E2 + E3. USD : facturé U1 − UA ; reste U1 36 000 − 600 + U2 ; en retard U2.
    // Additionnées, ces deux lignes en feraient une de 43 000, 2 600, 57 400, 8 400 et 3.
    const attendu: ChiffresDevise[] = [
      {
        devise: 'EUR',
        factureHt: 13500,
        encaisse: 2600,
        resteAEncaisser: 20800,
        retardMontant: 7200,
        retardNombre: 2,
      },
      {
        devise: 'USD',
        factureHt: 29500,
        encaisse: 0,
        resteAEncaisser: 36600,
        retardMontant: 1200,
        retardNombre: 1,
      },
    ];
    for (const type of ['mois', 'annee'] as const) {
      const { debut, fin } = periode(type, J);
      expect(await tableauDeBord(debut, fin)).toEqual(attendu);
    }
    // Une période qui ne contient que les anciennes : rien de facturé ni d'encaissé, l'état à date.
    expect(await tableauDeBord(ancienne, ancienne)).toEqual([
      { ...attendu[0], factureHt: 6000, encaisse: 0 },
      { ...attendu[1], factureHt: 1000 },
    ]);

    // Les retards, du plus ancien au plus récent, chacun dans sa devise.
    expect(
      (await facturesEnRetard()).map((l) => [l.factureId, l.joursRetard, l.devise, l.resteDu]),
    ).toEqual([
      [e2, 30, 'EUR', 6000],
      [u2, 10, 'USD', 1200],
      [e3, 3, 'EUR', 1200],
    ]);
    // Les échéances de [J, J + 15] encore à payer : E5 (le jour même), E1, U1 (la borne) ; ni E4
    // (J + 16), ni E6 (payée), ni les retards.
    expect(
      (await echeancesProches(J)).map((l) => [l.factureId, l.statut, l.devise, l.resteDu]),
    ).toEqual([
      [e5, 'a_payer', 'EUR', 1200],
      [e1, 'payee_en_partie', 'EUR', 10000],
      [u1, 'a_payer', 'USD', 35400],
    ]);

    // Un autre compte n'en voit rien : aucune ligne, aucun retard, aucune échéance.
    const autre = await compteDeTest();
    connecter(autre.serveur, autre.entrepriseId);
    const { debut, fin } = periode('annee', J);
    expect(await tableauDeBord(debut, fin)).toEqual([]);
    expect(await facturesEnRetard()).toEqual([]);
    expect(await echeancesProches(J)).toEqual([]);
  }, 60_000);
});

describe.skipIf(sansServeur)('le suivi contre le serveur, factures émises par `emettre`', () => {
  beforeEach(() => {
    store.set((s) => ({ ui: { ...s.ui, toast: undefined } }));
  });

  test('un paiement partiel donne `payee_en_partie`, et `marquerPayee` donne `payee`', async () => {
    const { facture, ligne } = await factureEmise();
    expect(ligne.statut).toBe('a_payer');
    expect(ligne.netAPayer).toBeGreaterThan(1000);
    expect(ligne.resteDu).toBe(ligne.netAPayer);
    const jour = aujourdhuiParis();

    expect(
      await enregistrerPaiement({
        factureId: facture.id,
        date: jour,
        montant: 1000,
        moyen: 'virement',
        note: '  Virement reçu  ',
      }),
    ).toEqual({ ok: true });
    const partielle = await ligneSuivi(facture.id);
    expect(partielle).toMatchObject({
      statut: 'payee_en_partie',
      encaisse: 1000,
      resteDu: ligne.netAPayer - 1000,
    });

    expect(await marquerPayee(facture.id, jour, ligne.netAPayer - 1000)).toEqual({ ok: true });
    expect(await ligneSuivi(facture.id)).toMatchObject({
      statut: 'payee',
      encaisse: ligne.netAPayer,
      resteDu: 0,
    });
    const paiements = await paiementsDe(facture.id);
    expect(paiements.map((p) => [p.montant, p.moyen, p.note, p.annuleLe])).toEqual([
      [1000, 'virement', 'Virement reçu', null],
      [ligne.netAPayer - 1000, 'autre', null, null],
    ]);
    // Plus rien à payer : « Marquer comme payée » ne part pas.
    expect(await marquerPayee(facture.id, jour, 0)).toEqual({
      ok: false,
      message: phrases.erreurs.rienAPayer,
    });
  }, 60_000);

  test('un paiement au-delà du reste dû est refusé, avec la phrase de `PAIEMENT_EXCESSIF`', async () => {
    const { facture, ligne } = await factureEmise();
    const jour = aujourdhuiParis();
    expect(
      await enregistrerPaiement({
        factureId: facture.id,
        date: jour,
        montant: ligne.netAPayer + 1,
        moyen: 'cheque',
      }),
    ).toEqual({ ok: false, message: phrases.erreurs.excessif });
    expect(await paiementsDe(facture.id)).toEqual([]);
    // Une date future : la phrase de `PAIEMENT_DATE`, rien d'enregistré non plus.
    const demain = aujourdhuiParis(new Date(Date.now() + 36 * 3600 * 1000));
    expect(
      await enregistrerPaiement({
        factureId: facture.id,
        date: demain,
        montant: 1,
        moyen: 'carte',
      }),
    ).toEqual({ ok: false, message: phrases.erreurs.date });
    expect(await ligneSuivi(facture.id)).toMatchObject({ statut: 'a_payer', encaisse: 0 });
  }, 60_000);

  test('`annulerPaiement` fait revenir le statut à son état précédent, sur ce paiement seul', async () => {
    const { facture, ligne } = await factureEmise();
    const jour = aujourdhuiParis();
    const payer = (montant: number) =>
      enregistrerPaiement({ factureId: facture.id, date: jour, montant, moyen: 'especes' });
    expect(await payer(500)).toEqual({ ok: true });
    expect(await payer(ligne.netAPayer - 500)).toEqual({ ok: true });
    expect((await ligneSuivi(facture.id))?.statut).toBe('payee');

    const [premier, second] = await paiementsDe(facture.id);
    if (!premier || !second) throw new Error('deux paiements attendus');
    expect(await annulerPaiement(second.id)).toEqual({ ok: true });
    expect(await ligneSuivi(facture.id)).toMatchObject({
      statut: 'payee_en_partie',
      encaisse: 500,
      resteDu: ligne.netAPayer - 500,
    });
    // L'annulé reste, après l'actif ; seul celui-là est annulé.
    const apres = await paiementsDe(facture.id);
    expect(apres.map((p) => [p.id, p.annuleLe !== null])).toEqual([
      [premier.id, false],
      [second.id, true],
    ]);
    // Déjà annulé : un message, et rien ne change.
    expect(await annulerPaiement(second.id)).toEqual({
      ok: false,
      message: phrases.erreurs.dejaAnnule,
    });
    expect((await paiementsDe(facture.id)).find((p) => p.id === second.id)?.annuleLe).toBe(
      apres[1]?.annuleLe,
    );
    expect(await annulerPaiement(premier.id)).toEqual({ ok: true });
    expect(await ligneSuivi(facture.id)).toMatchObject({ statut: 'a_payer', encaisse: 0 });
  }, 60_000);

  test('le filtre par statut ne renvoie que ce statut ; client et période aussi', async () => {
    const { serveur, facture: payee, ligne } = await factureEmise();
    await serveur.enregistrerClient('client-filtre', { party: {}, nom: 'Client filtré' });
    const form = sampleForm(aujourdhuiParis());
    const aPayer = await emettre(serveur, form, 'client-filtre');
    const jour = aujourdhuiParis();
    expect(await marquerPayee(payee.id, jour, ligne.netAPayer)).toEqual({ ok: true });
    expect(
      await enregistrerPaiement({ factureId: aPayer.id, date: jour, montant: 1, moyen: 'carte' }),
    ).toEqual({ ok: true });

    const ids = async (f: Parameters<typeof listerSuivi>[0]) =>
      (await listerSuivi(f)).map((l) => [l.numero, l.statut]);
    expect(await ids({ statut: 'payee' })).toEqual([[payee.numero, 'payee']]);
    expect(await ids({ statut: 'payee_en_partie' })).toEqual([[aPayer.numero, 'payee_en_partie']]);
    expect(await ids({ statut: 'a_payer' })).toEqual([]);
    // Toutes : la plus récente d'abord.
    expect(await ids({})).toEqual([
      [aPayer.numero, 'payee_en_partie'],
      [payee.numero, 'payee'],
    ]);
    expect(await ids({ clientId: 'client-filtre' })).toEqual([[aPayer.numero, 'payee_en_partie']]);
    expect(await ids({ debut: jour, fin: jour })).toHaveLength(2);
    const veille = aujourdhuiParis(new Date(Date.now() - 36 * 3600 * 1000));
    expect(await ids({ fin: veille })).toEqual([]);
    expect(ligne.clientId).toBeNull();
  }, 90_000);

  test('`urlPdf` : une URL de 60 secondes, dont le contenu commence par `%PDF`', async () => {
    const { facture } = await factureEmise();
    const url = await urlPdf(facture.id);
    expect(Number(new URL(url).searchParams.get('X-Amz-Expires'))).toBe(DUREE_URL_PDF_S);
    expect(DUREE_URL_PDF_S).toBe(60);
    const octets = new Uint8Array(await (await fetch(url)).arrayBuffer());
    expect(new TextDecoder().decode(octets.subarray(0, 4))).toBe('%PDF');
    const pdf = await pdfDe(facture.id);
    expect(pdf.type).toBe('application/pdf');
    expect(new TextDecoder().decode(new Uint8Array(await pdf.arrayBuffer()).subarray(0, 5))).toBe(
      '%PDF-',
    );
  }, 60_000);
});
