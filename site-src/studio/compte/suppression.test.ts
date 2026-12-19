// Le miroir du brouillon vit dans IndexedDB : le faux doit exister avant l'évaluation de storage.ts.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { formatDate, t } from '../i18n.js';
import { defaultAppearance, defaultNumbering } from '../library.js';
import { sampleForm } from '../sample.js';
import { indexedDbPersistence, utiliser } from '../storage.js';
import { setForm, startPersistence, store } from '../store.js';
import { emettreSurServeur } from './emission.js';
import { telechargerExport } from './export.js';
import { demarrer } from './index.js';
import { persistenceCompte } from './persistence.js';
import { ErreurServeur, type Serveur } from './serveur.js';
import { aujourdhuiParis } from './suivi.js';
import {
  annulerSuppression,
  DELAI_GRACE_JOURS,
  datePurge,
  demanderSuppression,
  exportDeLaSession,
  facturesHorsDeLArchive,
  peutSupprimer,
  retenirExport,
} from './suppression.js';
import {
  insererFactureServeur,
  type OptionsFacture,
  refusServeur,
  sansServeur,
  serveurDuFichier,
} from './test-aide.js';

const { site, compteDeTest, requete } = serveurDuFichier();

/**
 * Supprimer le compte en deux temps (spec § 12) : l'export imposé, la demande, puis l'annulation
 * pendant les 30 jours de grâce. Sans serveur, ce que le Studio fait des réponses de
 * `POST /serveur/compte/suppression` ; contre le serveur à nous (`FACTURX_SERVEUR_TESTS=1`), une vraie
 * demande, ce qu'elle ferme, et son annulation, puis l'annulation refusée d'une demande de plus de 30 jours.
 */

/**
 * Le serveur de l'essai en cours : `suppression.ts`, `index.ts` et l'émission l'emploient par
 * `serveurHttp()`.
 */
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

const compteUi = (entrepriseId: string) => ({
  email: 'essai@facturx.test',
  confirme: true,
  entrepriseId,
  suppressionDemandeeLe: undefined as string | undefined,
  motDePasse: true,
  session: 'active' as const,
});

const uiAvant = store.get().ui;
/** Les entreprises dont un essai a demandé la suppression : remises en règle à la fin de l'essai. */
const demandees = new Set<string>();
let arreter: (() => void) | undefined;

afterEach(async () => {
  arreter?.();
  arreter = undefined;
  session.serveur = undefined;
  utiliser(indexedDbPersistence);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  store.set({ ui: uiAvant, history: [] });
  // Une demande laissée en place deviendrait échue dans 30 jours : l'essai suivant de la même base
  // la trouverait à purger.
  const ids = [...demandees];
  demandees.clear();
  if (ids.length > 0) {
    await requete('update entreprises set suppression_demandee_le = null where id = any($1)', [
      ids,
    ]);
  }
});

/** Un serveur factice dont `suppressionDuCompte` rend `reponse` (ou la lève, si c'est une erreur). */
function fonction(reponse: unknown) {
  const invoke = vi.fn(async (_action: string) => {
    if (reponse instanceof Error) throw reponse;
    return reponse;
  });
  session.serveur = { suppressionDuCompte: invoke };
  return invoke;
}

describe('l’export imposé avant la demande', () => {
  test('sans export pendant cette session, la suppression ne se demande pas', () => {
    expect(peutSupprimer({})).toBe(false);
    expect(peutSupprimer({ exportFaitLe: '2026-11-07T10:00:00.000Z' })).toBe(true);
  });

  test('un export qui n’aboutit pas ne compte pas', async () => {
    // Sans conservation du compte, aucune archive n'est produite.
    expect(await telechargerExport()).toBe(false);
    expect(peutSupprimer(exportDeLaSession())).toBe(false);
  });

  test('l’export retenu garde ses factures et ses PDF manquants : la confirmation les dira', () => {
    retenirExport({ factures: 5, pdfManquants: 2 });
    const etat = exportDeLaSession();
    expect(peutSupprimer(etat)).toBe(true);
    expect(etat).toMatchObject({ factures: 5, pdfManquants: 2 });
    expect(Date.parse(etat.exportFaitLe ?? '')).not.toBeNaN();
  });

  test('la purge a lieu 30 jours après la demande', () => {
    expect(DELAI_GRACE_JOURS).toBe(30);
    expect(datePurge('2026-11-07T10:00:00.000Z')).toBe('2026-12-07');
    // Le jour de Paris : 23 h 30 UTC le 6 décembre, c'est déjà le 7 à Paris.
    expect(datePurge('2026-11-06T23:30:00.000Z')).toBe('2026-12-07');
  });
});

describe('les réponses de `POST /serveur/compte/suppression`', () => {
  test('demander : le corps attendu, la date rendue, et le compte qui la porte', async () => {
    store.set((s) => ({ ui: { ...s.ui, compte: compteUi('e-1') } }));
    const invoke = fonction({ suppressionDemandeeLe: '2026-11-07T10:00:00.000Z' });
    expect(await demanderSuppression()).toBe('2026-11-07T10:00:00.000Z');
    expect(invoke).toHaveBeenCalledWith('demander');
    expect(store.get().ui.compte?.suppressionDemandeeLe).toBe('2026-11-07T10:00:00.000Z');
  });

  test('annuler : le compte ne porte plus de date', async () => {
    store.set((s) => ({
      ui: {
        ...s.ui,
        compte: { ...compteUi('e-1'), suppressionDemandeeLe: '2026-11-07T10:00:00.000Z' },
      },
    }));
    const invoke = fonction({ suppressionDemandeeLe: null });
    await annulerSuppression();
    expect(invoke).toHaveBeenCalledWith('annuler');
    expect(store.get().ui.compte?.suppressionDemandeeLe).toBeUndefined();
  });

  test('annuler passé 30 jours : 409 `SUPPRESSION`, dit dans la langue de l’interface', async () => {
    fonction(
      refusServeur(409, {
        code: 'SUPPRESSION',
        message: 'La suppression du compte a été demandée il y a plus de 30 jours.',
        details: { suppressionDemandeeLe: '2026-09-01T08:00:00.000Z' },
      }),
    );
    await expect(annulerSuppression()).rejects.toThrow(
      t.compte.suppression.tropTard(formatDate('2026-09-01')),
    );
    // Sans la date de la demande dans la réponse : la même phrase, sans date.
    fonction(refusServeur(409, { code: 'SUPPRESSION', message: 'Trop tard.' }));
    await expect(annulerSuppression()).rejects.toThrow(t.compte.suppression.tropTardSansDate);
  });

  test('session refusée : la connexion s’ouvre, et la phrase le dit', async () => {
    store.set((s) => ({ ui: { ...s.ui, compte: compteUi('e-1') } }));
    fonction(refusServeur(401, { code: 'SESSION', message: 'Session absente.' }));
    await expect(demanderSuppression()).rejects.toThrow(t.compte.suppression.session);
    expect(store.get().ui.compte?.session).toBe('expiree');
    expect(store.get().ui.connexion).toBe('connexion');
  });

  test('sans réponse : rien n’a changé, réessayer', async () => {
    fonction(new ErreurServeur(0, 'RESEAU', 'Failed to fetch'));
    await expect(annulerSuppression()).rejects.toThrow(t.compte.suppression.reseau);
    fonction(new TypeError('Failed to fetch'));
    await expect(demanderSuppression()).rejects.toThrow(t.compte.suppression.reseau);
  });

  test('les autres refus passent par les phrases du § 13', async () => {
    fonction(refusServeur(403, { code: 'DROITS', message: 'Pas membre.' }));
    await expect(demanderSuppression()).rejects.toThrow(t.compte.erreurs.droits);
    fonction(
      refusServeur(500, { code: 'INTERNE', message: 'Erreur.', details: { requete: 'r-1' } }),
    );
    await expect(demanderSuppression()).rejects.toThrow(t.compte.erreurs.interne('r-1'));
  });
});

// ---------- contre le serveur ----------

/** Une facture insérée pour l'entreprise, sans passer par `emettre`. */
const insererFacture = async (entrepriseId: string, o: OptionsFacture) =>
  insererFactureServeur(await site(), entrepriseId, o);

describe.skipIf(sansServeur)('la suppression contre le serveur', () => {
  /** Le Studio connecté au compte de l'essai, l'exemple du jour à l'écran, enregistré au délai d'une seconde. */
  async function studioConnecte() {
    const { serveur, entrepriseId } = await compteDeTest();
    session.serveur = serveur;
    const p = persistenceCompte(serveur, entrepriseId);
    const numbering = (await p.get<ReturnType<typeof defaultNumbering>>('numbering')) ?? {
      ...defaultNumbering(),
    };
    const fenetre = new EventTarget();
    // Le témoin de session que le serveur pose à la connexion : `demarrer()` le lit avant tout.
    vi.stubGlobal('document', { cookie: 'facturx_connecte=1' });
    vi.stubGlobal('addEventListener', fenetre.addEventListener.bind(fenetre));
    vi.stubGlobal('removeEventListener', fenetre.removeEventListener.bind(fenetre));
    utiliser(p);
    store.set((s) => ({
      form: sampleForm(aujourdhuiParis()),
      appearance: defaultAppearance(),
      numbering,
      history: [],
      ui: {
        ...s.ui,
        storage: 'ok',
        compte: compteUi(entrepriseId),
        conflit: false,
        reseau: 'ok',
        connexion: undefined,
        toast: undefined,
        issued: undefined,
        sample: false,
        brouillonRefuse: undefined,
        refusServeur: undefined,
      },
    }));
    arreter = startPersistence({ delai: 1000 });
    return { serveur, entrepriseId };
  }

  /** La date de la demande, telle que la base la garde. */
  async function dateEnBase(entrepriseId: string): Promise<string | null> {
    const [ligne] = await requete<{ suppression_demandee_le: Date | string | null }>(
      'select suppression_demandee_le from entreprises where id = $1',
      [entrepriseId],
    );
    const le = ligne?.suppression_demandee_le ?? null;
    return le instanceof Date ? le.toISOString() : le;
  }

  test('après une demande, `emettre` répond 403 SUPPRESSION et demarrer() la rend ; après l’annulation, tout redevient normal', async () => {
    const { serveur, entrepriseId } = await studioConnecte();
    demandees.add(entrepriseId);

    const le = await demanderSuppression();
    const enBase = await dateEnBase(entrepriseId);
    expect(enBase && new Date(enBase).getTime()).toBe(new Date(le).getTime());
    // Une seconde demande ne repousse pas le délai.
    expect(new Date(await demanderSuppression()).getTime()).toBe(new Date(le).getTime());

    await expect(serveur.emettre('{}')).rejects.toMatchObject({
      status: 403,
      code: 'SUPPRESSION',
    });

    const compte = await demarrer();
    expect(compte?.entrepriseId).toBe(entrepriseId);
    expect(compte?.suppressionDemandeeLe && new Date(compte.suppressionDemandeeLe).getTime()).toBe(
      new Date(le).getTime(),
    );

    await annulerSuppression();
    expect(await dateEnBase(entrepriseId)).toBeNull();
    expect((await demarrer())?.suppressionDemandeeLe).toBeUndefined();
    // `demarrer` a remis une conservation neuve derrière `storage` : le Studio émet de nouveau.
    arreter?.();
    await studioConnecteSur(serveur, entrepriseId);
    setForm('buyer.name', 'Client après annulation');
    expect(await emettreSurServeur()).toBe(true);
    expect(store.get().history[0]?.summary.id).toBe(`F-${aujourdhuiParis().slice(0, 4)}-0001`);
  }, 30_000);

  test('annuler une demande de plus de 30 jours : 409, dit ; la demande reste', async () => {
    const { entrepriseId } = await studioConnecte();
    demandees.add(entrepriseId);
    const anciennete = new Date(Date.now() - (DELAI_GRACE_JOURS + 1) * 86_400_000).toISOString();
    await requete('update entreprises set suppression_demandee_le = $1 where id = $2', [
      anciennete,
      entrepriseId,
    ]);

    await expect(annulerSuppression()).rejects.toThrow(
      t.compte.suppression.tropTard(formatDate(aujourdhuiParis(new Date(anciennete)))),
    );
    const enBase = await dateEnBase(entrepriseId);
    expect(enBase && new Date(enBase).getTime()).toBe(new Date(anciennete).getTime());
  }, 30_000);

  test('les factures émises depuis l’export : la confirmation de la suppression les compte', async () => {
    const { serveur, entrepriseId } = await compteDeTest();
    session.serveur = serveur;
    store.set((s) => ({ ui: { ...s.ui, compte: compteUi(entrepriseId) } }));
    await insererFacture(entrepriseId, { prefixe: 'AVANT' });
    // Une archive d'une facture : rien n'y manque. Le compte, pas l'horloge de ce navigateur, fait foi.
    expect(await facturesHorsDeLArchive(1)).toBe(0);
    await insererFacture(entrepriseId, { prefixe: 'APRES' });
    await insererFacture(entrepriseId, { prefixe: 'APRES' });
    expect(await facturesHorsDeLArchive(1)).toBe(2);
  }, 30_000);

  /** Le même compte, de nouveau à l'écran, sur la conservation que `demarrer` a posée. */
  async function studioConnecteSur(serveur: Serveur, entrepriseId: string) {
    const p = persistenceCompte(serveur, entrepriseId);
    utiliser(p);
    const numbering = await p.get<ReturnType<typeof defaultNumbering>>('numbering');
    store.set((s) => ({
      form: sampleForm(aujourdhuiParis()),
      appearance: defaultAppearance(),
      ...(numbering ? { numbering } : {}),
      history: [],
      ui: { ...s.ui, storage: 'ok', compte: compteUi(entrepriseId), toast: undefined },
    }));
    arreter = startPersistence({ delai: 1000 });
  }
});
