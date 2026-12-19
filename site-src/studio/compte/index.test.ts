import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n.js';
import { indexedDbPersistence, storage, utiliser } from '../storage.js';
import { store } from '../store.js';
import {
  CGU_VERSION,
  changerAdresse,
  changerMotDePasse,
  connecter,
  continuerAvecGoogle,
  deconnecter,
  demarrer,
  googleDisponible,
  inscrire,
  reinitialiser,
  reinitialiserAvecLien,
  renvoyerConfirmation,
} from './index.js';
import { estPersistenceCompte } from './persistence.js';
import { ErreurServeur } from './serveur.js';

// Un `Serveur` factice : seules les méthodes que `compte/index.ts` appelle existent.
const { serveur } = vi.hoisted(() => ({
  serveur: {
    lireCompte: vi.fn(),
    inscrire: vi.fn(),
    connecter: vi.fn(),
    deconnecter: vi.fn(),
    confirmerAdresse: vi.fn(),
    renvoyerConfirmation: vi.fn(),
    demanderReinitialisation: vi.fn(),
    reinitialiser: vi.fn(),
    changerMotDePasse: vi.fn(),
    demanderChangementAdresse: vi.fn(),
    changerLangue: vi.fn(),
    fournisseurs: vi.fn(),
    connexionGoogle: vi.fn(),
  },
}));
vi.mock('./serveur.js', async (original) => ({
  ...(await original<typeof import('./serveur.js')>()),
  serveurHttp: () => serveur,
}));

const reload = vi.fn();
const assign = vi.fn();
const replaceState = vi.fn();
const compteDuServeur = {
  userId: 'user-1',
  email: 'a@exemple.test',
  confirme: true,
  langue: 'fr' as const,
  entrepriseId: 'e-1',
  suppressionDemandeeLe: null,
  motDePasse: true,
};

/** Un `document` réduit à son cookie, avec ou sans le témoin de session. */
function poserCookie(connecte: boolean): { ecrits: string[] } {
  const ecrits: string[] = [];
  let lu = connecte ? 'facturx_connecte=1' : '';
  vi.stubGlobal('document', {
    get cookie() {
      return lu;
    },
    set cookie(ligne: string) {
      ecrits.push(ligne);
      if (/Max-Age=0/.test(ligne)) lu = '';
    },
  });
  return { ecrits };
}

/** Pose `location` sur `chemin` (relatif à https://exemple.test), avec ce que le code lit. */
function poserAdresse(chemin = '/studio/'): void {
  const url = new URL(chemin, 'https://exemple.test');
  vi.stubGlobal('location', {
    origin: url.origin,
    href: url.href,
    search: url.search,
    hash: url.hash,
    reload,
    assign,
  });
}

/** Le refus du serveur, au format de Better Auth ou de l'API. */
const refus = (status: number, code: string) => new ErreurServeur(status, code, 'texte du serveur');

beforeEach(() => {
  poserAdresse();
  poserCookie(true);
  vi.stubGlobal('history', { state: null, replaceState });
  store.set((s) => ({
    ui: {
      ...s.ui,
      compte: undefined,
      toast: undefined,
      connexion: undefined,
      avisConnexion: undefined,
    },
  }));
});

afterEach(() => {
  utiliser(indexedDbPersistence);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.resetAllMocks();
});

describe('demarrer', () => {
  it('ne renvoie rien sans cookie témoin, et n’interroge pas le serveur', async () => {
    poserCookie(false);
    expect(await demarrer()).toBeUndefined();
    expect(serveur.lireCompte).not.toHaveBeenCalled();
    expect(store.get().ui.compte).toBeUndefined();
    expect(storage).toBe(indexedDbPersistence);
  });

  it('témoin présent mais session refusée (401) : déconnecté, et le témoin est effacé', async () => {
    const { ecrits } = poserCookie(true);
    serveur.lireCompte.mockRejectedValue(refus(401, 'SESSION'));
    expect(await demarrer()).toBeUndefined();
    expect(ecrits).toEqual(['facturx_connecte=; Max-Age=0; Path=/; SameSite=Strict; Secure']);
    expect(store.get().ui.compte).toBeUndefined();
  });

  it('sans témoin ni clé de supabase-js : mode local, en silence', async () => {
    poserCookie(false);
    vi.stubGlobal('localStorage', { length: 1, key: () => 'draft', removeItem: vi.fn() });
    expect(await demarrer()).toBeUndefined();
    expect(serveur.lireCompte).not.toHaveBeenCalled();
    expect(store.get().ui.connexion).toBeUndefined();
    expect(store.get().ui.avisConnexion).toBeUndefined();
  });

  it('témoin présent et session refusée (401) : la connexion s’ouvre et dit que la session a expiré', async () => {
    poserCookie(true);
    serveur.lireCompte.mockRejectedValue(refus(401, 'SESSION'));
    expect(await demarrer()).toBeUndefined();
    expect(store.get().ui.compte).toBeUndefined();
    expect(store.get().ui.connexion).toBe('connexion');
    expect(store.get().ui.avisConnexion).toBe('session-expiree');
    // Le Studio reste local : la conservation n'est pas celle du serveur.
    expect(storage).toBe(indexedDbPersistence);
  });

  it('la clé de session que supabase-js a laissée : la connexion s’ouvre avec le message, puis la clé part', async () => {
    poserCookie(false);
    const contenu = new Map([
      ['draft', '{}'],
      ['sb-abc-auth-token', '{"access_token":"x"}'],
    ]);
    vi.stubGlobal('localStorage', {
      get length() {
        return contenu.size;
      },
      key: (i: number) => [...contenu.keys()][i] ?? null,
      removeItem: (cle: string) => contenu.delete(cle),
    });
    expect(await demarrer()).toBeUndefined();
    // Sans témoin, le serveur n'a aucune session à lire.
    expect(serveur.lireCompte).not.toHaveBeenCalled();
    expect(store.get().ui.connexion).toBe('connexion');
    expect(store.get().ui.avisConnexion).toBe('session-expiree');
    // Vu une fois : la clé est retirée, le message ne revient pas au démarrage suivant.
    expect([...contenu.keys()]).toEqual(['draft']);
    store.set((s) => ({ ui: { ...s.ui, connexion: undefined, avisConnexion: undefined } }));
    expect(await demarrer()).toBeUndefined();
    expect(store.get().ui.connexion).toBeUndefined();
  });

  it('le message de la session expirée (l’anglais suit, par le type `Strings`)', () => {
    expect(t.compte.sessionExpireeAuDemarrage).toBe(
      'Votre session a expiré : reconnectez-vous pour retrouver votre compte.',
    );
  });

  it('un serveur en panne ne dit rien de la session : le témoin reste', async () => {
    const { ecrits } = poserCookie(true);
    serveur.lireCompte.mockRejectedValue(refus(502, 'INCONNU'));
    expect(await demarrer()).toBeUndefined();
    expect(ecrits).toEqual([]);
  });

  it('relève l’entreprise du compte et renseigne ui.compte', async () => {
    serveur.lireCompte.mockResolvedValue({
      ...compteDuServeur,
      suppressionDemandeeLe: '2026-11-03T08:00:00Z',
    });
    const attendu = {
      email: 'a@exemple.test',
      confirme: true,
      entrepriseId: 'e-1',
      suppressionDemandeeLe: '2026-11-03T08:00:00Z',
      motDePasse: true,
      session: 'active',
    };
    expect(await demarrer()).toEqual(attendu);
    expect(store.get().ui.compte).toEqual(attendu);
  });

  it('met la conservation du serveur derrière storage, à l’entreprise du compte', async () => {
    serveur.lireCompte.mockResolvedValue(compteDuServeur);
    await demarrer();
    expect(estPersistenceCompte(storage) && storage.entrepriseId).toBe('e-1');
  });

  it('sans suppression demandée, la date est absente ; l’adresse non confirmée est dite', async () => {
    serveur.lireCompte.mockResolvedValue({ ...compteDuServeur, confirme: false });
    const compte = await demarrer();
    expect(compte?.suppressionDemandeeLe).toBeUndefined();
    expect(compte?.confirme).toBe(false);
  });

  it('ne lève jamais : un échec du client vaut « pas de compte »', async () => {
    serveur.lireCompte.mockRejectedValue(new Error('réseau coupé'));
    await expect(demarrer()).resolves.toBeUndefined();
  });

  it('renonce au compte plutôt que de retenir le démarrage', async () => {
    vi.useFakeTimers();
    serveur.lireCompte.mockReturnValue(new Promise(() => {}));
    const demarrage = demarrer();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(demarrage).resolves.toBeUndefined();
  });
});

describe('demarrer, et la langue du compte', () => {
  /** Le compte du serveur, avec la langue qu'il a gardée. */
  const avecLangue = (langue: 'fr' | 'en' | null) => ({ ...compteDuServeur, langue });

  beforeEach(() => {
    serveur.changerLangue.mockResolvedValue(undefined);
  });

  it('aligne le compte sur la langue du Studio quand elle diffère', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue('en'));
    await demarrer();
    expect(serveur.changerLangue).toHaveBeenCalledOnce();
    expect(serveur.changerLangue).toHaveBeenCalledWith('fr');
  });

  it('pose la langue d’un compte qui n’en a pas encore', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue(null));
    await demarrer();
    expect(serveur.changerLangue).toHaveBeenCalledWith('fr');
  });

  it('ne touche pas au compte quand la langue est déjà la bonne', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue('fr'));
    await demarrer();
    expect(serveur.changerLangue).not.toHaveBeenCalled();
  });

  it('ne touche pas au compte sans session', async () => {
    poserCookie(false);
    await demarrer();
    serveur.lireCompte.mockRejectedValue(refus(401, 'SESSION'));
    poserCookie(true);
    await demarrer();
    expect(serveur.changerLangue).not.toHaveBeenCalled();
  });

  it('rend le même compte quand l’alignement échoue, par un refus ou par une exception', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue('en'));
    const attendu = await demarrer();
    expect(attendu).toMatchObject({ email: 'a@exemple.test', entrepriseId: 'e-1' });

    serveur.changerLangue.mockRejectedValue(refus(400, 'LANGUE'));
    expect(await demarrer()).toEqual(attendu);
    serveur.changerLangue.mockImplementation(() => {
      throw new Error('verrou indisponible');
    });
    expect(await demarrer()).toEqual(attendu);
  });

  it('rend le même compte quand la doublure ne rend rien', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue('en'));
    serveur.changerLangue.mockReturnValue(undefined);
    const compte = await demarrer();
    expect(serveur.changerLangue).toHaveBeenCalledOnce();
    expect(compte).toMatchObject({
      email: 'a@exemple.test',
      entrepriseId: 'e-1',
      motDePasse: true,
      session: 'active',
    });
  });

  it('n’attend pas l’alignement : un serveur qui ne répond pas ne retient pas le démarrage', async () => {
    serveur.lireCompte.mockResolvedValue(avecLangue('en'));
    serveur.changerLangue.mockReturnValue(new Promise(() => {}));
    await expect(demarrer()).resolves.toMatchObject({ entrepriseId: 'e-1' });
    expect(serveur.changerLangue).toHaveBeenCalledOnce();
  });
});

describe('demarrer, au retour d’un lien reçu par courriel (jeton dans le fragment)', () => {
  it('confirme l’adresse par fetch avec le jeton du fragment, le dit, et efface le fragment', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=confirmer&jeton=jeton-1&langue=fr');
    serveur.confirmerAdresse.mockResolvedValue(undefined);
    expect(await demarrer()).toBeUndefined();
    expect(serveur.confirmerAdresse).toHaveBeenCalledWith('jeton-1');
    expect(store.get().ui.toast).toMatchObject({ kind: 'info', text: t.compte.link.confirmee });
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
  });

  it('signale un lien expiré ou déjà servi, et efface le fragment', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=confirmer&jeton=vieux&langue=fr');
    serveur.confirmerAdresse.mockRejectedValue(refus(401, 'TOKEN_EXPIRED'));
    await demarrer();
    expect(store.get().ui.toast).toMatchObject({ kind: 'error', text: t.compte.link.expired });
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
  });

  it('trop de requêtes (429) n’est pas un lien périmé : le message de limite', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=confirmer&jeton=j&langue=fr');
    serveur.confirmerAdresse.mockRejectedValue(refus(429, 'INCONNU'));
    await demarrer();
    expect(store.get().ui.toast).toMatchObject({ kind: 'error', text: t.compte.errors.rateLimit });
  });

  it('un serveur injoignable n’est pas un lien périmé', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=confirmer&jeton=j&langue=fr');
    serveur.confirmerAdresse.mockRejectedValue(new ErreurServeur(0, 'RESEAU', 'coupure'));
    await demarrer();
    expect(store.get().ui.toast).toMatchObject({ kind: 'error', text: t.compte.errors.network });
  });

  it('le premier des deux liens d’un changement d’adresse : ouvrir l’autre', async () => {
    poserAdresse('/en/studio/#action=changer-adresse&jeton=j1&langue=en');
    serveur.confirmerAdresse.mockResolvedValue(undefined);
    serveur.lireCompte.mockResolvedValue(compteDuServeur);
    expect((await demarrer())?.email).toBe('a@exemple.test');
    // La langue du second courriel est celle du compte : le Studio ne la donne pas.
    expect(serveur.confirmerAdresse).toHaveBeenCalledWith('j1');
    expect(store.get().ui.toast).toMatchObject({ kind: 'info', text: t.compte.link.autreAdresse });
  });

  it('le second lien fait changer l’adresse, que le compte relevé ensuite montre', async () => {
    poserAdresse('/studio/#action=confirmer-adresse&jeton=j2&langue=fr');
    serveur.confirmerAdresse.mockResolvedValue(undefined);
    serveur.lireCompte.mockResolvedValue({ ...compteDuServeur, email: 'b@exemple.test' });
    expect((await demarrer())?.email).toBe('b@exemple.test');
    expect(serveur.confirmerAdresse).toHaveBeenCalledWith('j2');
    expect(store.get().ui.toast?.text).toBe(t.compte.link.adresseChangee);
  });

  it('la réinitialisation n’appelle rien : le formulaire du nouveau mot de passe s’ouvre, jeton gardé', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=reinitialiser&jeton=jeton-r&langue=fr');
    await demarrer();
    expect(serveur.confirmerAdresse).not.toHaveBeenCalled();
    expect(store.get().ui.connexion).toBe('nouveau');
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
    serveur.reinitialiser.mockResolvedValue(undefined);
    await reinitialiserAvecLien('nouveau-secret');
    expect(serveur.reinitialiser).toHaveBeenCalledWith('jeton-r', 'nouveau-secret');
  });

  it('laisse le message assez longtemps pour être lu', async () => {
    vi.useFakeTimers();
    poserCookie(false);
    poserAdresse('/studio/#action=confirmer&jeton=j');
    serveur.confirmerAdresse.mockResolvedValue(undefined);
    await demarrer();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(store.get().ui.toast?.text).toBe(t.compte.link.confirmee);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.get().ui.toast).toBeUndefined();
  });

  it('ne dit rien d’une adresse ordinaire, et ne l’efface pas', async () => {
    serveur.lireCompte.mockResolvedValue(compteDuServeur);
    await demarrer();
    expect(store.get().ui.toast).toBeUndefined();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('inscrire', () => {
  it('transmet l’acceptation des CGU et la langue de la page, sans quoi le serveur refuse le compte', async () => {
    serveur.inscrire.mockResolvedValue(undefined);
    expect(await inscrire('a@exemple.test', 'secret-long-1', CGU_VERSION, '')).toBe('confirmation');
    expect(serveur.inscrire).toHaveBeenCalledWith(
      {
        email: 'a@exemple.test',
        motDePasse: 'secret-long-1',
        cguVersion: CGU_VERSION,
        siteWeb: '',
      },
      'fr',
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it('9 caractères refusés avant envoi', async () => {
    await expect(inscrire('a@exemple.test', '123456789', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.tooShort,
    );
    expect(serveur.inscrire).not.toHaveBeenCalled();
    // 10 caractères passent.
    serveur.inscrire.mockResolvedValue(undefined);
    await inscrire('a@exemple.test', '1234567890', CGU_VERSION, '');
    expect(serveur.inscrire).toHaveBeenCalledOnce();
  });

  it('le message du minimum cite 10', () => {
    expect(t.compte.errors.tooShort).toMatch(/10/);
  });

  it('le champ piège part tel quel au serveur', async () => {
    serveur.inscrire.mockResolvedValue(undefined);
    await inscrire('a@exemple.test', '1234567890', CGU_VERSION, 'http://robot.test');
    expect(serveur.inscrire.mock.calls[0]?.[0]).toMatchObject({ siteWeb: 'http://robot.test' });
  });

  it('traduit un mot de passe fuité (MOT_DE_PASSE_FUITE)', async () => {
    serveur.inscrire.mockRejectedValueOnce(refus(400, 'MOT_DE_PASSE_FUITE'));
    await expect(inscrire('a@exemple.test', '1234567890', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.fuite,
    );
  });

  it('traduit un refus du serveur sur la longueur, une adresse déjà prise, une adresse invalide', async () => {
    serveur.inscrire.mockRejectedValueOnce(refus(400, 'PASSWORD_TOO_SHORT'));
    await expect(inscrire('a@exemple.test', '1234567890', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.tooShort,
    );
    serveur.inscrire.mockRejectedValueOnce(refus(422, 'USER_ALREADY_EXISTS'));
    await expect(inscrire('a@exemple.test', '1234567890', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.exists,
    );
    serveur.inscrire.mockRejectedValueOnce(refus(400, 'INVALID_EMAIL'));
    await expect(inscrire('a', '1234567890', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.invalidEmail,
    );
  });

  it('dit que les inscriptions sont fermées (403 INSCRIPTIONS_FERMEES, avant la réouverture)', async () => {
    serveur.inscrire.mockRejectedValueOnce(refus(403, 'INSCRIPTIONS_FERMEES'));
    await expect(inscrire('a@exemple.test', '1234567890', CGU_VERSION, '')).rejects.toThrow(
      t.compte.errors.signupClosed,
    );
  });
});

describe('Google', () => {
  it('googleDisponible : la réponse du serveur, faux s’il ne répond pas', async () => {
    serveur.fournisseurs.mockResolvedValueOnce({ google: true });
    expect(await googleDisponible()).toBe(true);
    serveur.fournisseurs.mockResolvedValueOnce({ google: false });
    expect(await googleDisponible()).toBe(false);
    serveur.fournisseurs.mockRejectedValueOnce(refus(0, 'RESEAU'));
    expect(await googleDisponible()).toBe(false);
  });

  it('continuerAvecGoogle en inscription : CGU, langue, adresses du Studio, puis navigation', async () => {
    serveur.connexionGoogle.mockResolvedValue({
      url: 'https://accounts.google.com/x',
      redirect: true,
    });
    await continuerAvecGoogle('inscription');
    expect(serveur.connexionGoogle).toHaveBeenCalledWith({
      callbackURL: 'https://exemple.test/studio/',
      errorCallbackURL: '/serveur/connexion/retour?langue=fr',
      cguVersion: CGU_VERSION,
      langue: 'fr',
    });
    expect(assign).toHaveBeenCalledWith('https://accounts.google.com/x');
  });

  it('continuerAvecGoogle en connexion : ni CGU ni inscription', async () => {
    serveur.connexionGoogle.mockResolvedValue({
      url: 'https://accounts.google.com/x',
      redirect: true,
    });
    await continuerAvecGoogle('connexion');
    expect(serveur.connexionGoogle.mock.calls[0]?.[0]).not.toHaveProperty('cguVersion');
  });

  it('une adresse qui n’est pas celle de Google n’est pas suivie', async () => {
    for (const url of [
      'https://accounts.google.com.evil.test/x',
      'http://accounts.google.com/x',
      'https://evil.test/https://accounts.google.com/',
      'javascript:alert(1)',
    ]) {
      serveur.connexionGoogle.mockResolvedValueOnce({ url, redirect: true });
      await expect(continuerAvecGoogle('connexion')).rejects.toThrow(t.compte.errors.other);
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it('un refus du serveur devient une phrase de l’interface', async () => {
    serveur.connexionGoogle.mockRejectedValueOnce(refus(0, 'RESEAU'));
    await expect(continuerAvecGoogle('connexion')).rejects.toThrow(t.compte.errors.network);
    serveur.connexionGoogle.mockRejectedValueOnce(refus(400, 'CGU_ABSENTES'));
    await expect(continuerAvecGoogle('inscription')).rejects.toThrow(t.compte.errors.other);
    expect(assign).not.toHaveBeenCalled();
  });

  describe('retour en erreur (#action=google-erreur)', () => {
    it('AUCUN_COMPTE ouvre le volet inscription avec l’avis, et efface le fragment', async () => {
      poserCookie(false);
      poserAdresse('/studio/#action=google-erreur&code=AUCUN_COMPTE');
      await demarrer();
      expect(store.get().ui.connexion).toBe('inscription');
      expect(store.get().ui.avisConnexion).toEqual({ google: 'AUCUN_COMPTE' });
      expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
      expect(serveur.confirmerAdresse).not.toHaveBeenCalled();
    });

    it('ANNULE ouvre le volet connexion', async () => {
      poserCookie(false);
      poserAdresse('/studio/#action=google-erreur&code=ANNULE');
      await demarrer();
      expect(store.get().ui.connexion).toBe('connexion');
      expect(store.get().ui.avisConnexion).toEqual({ google: 'ANNULE' });
    });

    it('une session perdue au même démarrage n’efface pas l’avis Google', async () => {
      poserCookie(true);
      serveur.lireCompte.mockRejectedValue(refus(401, 'SESSION'));
      poserAdresse('/studio/#action=google-erreur&code=AUCUN_COMPTE');
      await demarrer();
      expect(store.get().ui.connexion).toBe('inscription');
      expect(store.get().ui.avisConnexion).toEqual({ google: 'AUCUN_COMPTE' });
    });

    it('un code inconnu devient AUTRE', async () => {
      poserCookie(false);
      poserAdresse('/studio/#action=google-erreur&code=PIRATE');
      await demarrer();
      expect(store.get().ui.avisConnexion).toEqual({ google: 'AUTRE' });
    });
  });
});

describe('connecter', () => {
  it('recharge la page une fois connecté', async () => {
    serveur.connecter.mockResolvedValue(undefined);
    await connecter('a@exemple.test', 'secret');
    expect(serveur.connecter).toHaveBeenCalledWith({
      email: 'a@exemple.test',
      motDePasse: 'secret',
    });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('n’impose aucune longueur : un compte repris de Supabase a pu garder 6', async () => {
    serveur.connecter.mockResolvedValue(undefined);
    await connecter('a@exemple.test', 'abcdef');
    expect(serveur.connecter).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });

  /** Le Studio connecté dont la session a expiré, dialogue de connexion ouvert. */
  const sessionExpiree = () =>
    store.set((s) => ({
      ui: {
        ...s.ui,
        connexion: 'connexion',
        compte: {
          email: 'a@exemple.test',
          confirme: true,
          entrepriseId: 'e-1',
          suppressionDemandeeLe: undefined,
          motDePasse: true,
          session: 'expiree',
        },
      },
    }));

  it('après une session expirée, au même compte : la session reprend, sans recharger', async () => {
    sessionExpiree();
    serveur.connecter.mockResolvedValue(undefined);
    serveur.lireCompte.mockResolvedValue(compteDuServeur);
    await connecter('a@exemple.test', 'secret');
    expect(reload).not.toHaveBeenCalled();
    expect(store.get().ui.compte?.session).toBe('active');
    expect(store.get().ui.connexion).toBeUndefined();
  });

  it('après une session expirée, avec un autre compte : recharge', async () => {
    sessionExpiree();
    serveur.connecter.mockResolvedValue(undefined);
    serveur.lireCompte.mockResolvedValue({ ...compteDuServeur, entrepriseId: 'e-2' });
    await connecter('b@exemple.test', 'secret');
    expect(reload).toHaveBeenCalledOnce();
    expect(store.get().ui.compte?.session).toBe('expiree');
  });

  it('dit « identifiants incorrects » (401 de Better Auth) sans y voir une session expirée', async () => {
    serveur.connecter.mockRejectedValue(refus(401, 'INVALID_EMAIL_OR_PASSWORD'));
    await expect(connecter('a@exemple.test', 'faux')).rejects.toThrow(t.compte.errors.credentials);
    expect(reload).not.toHaveBeenCalled();
  });

  it('401 `SESSION` : seul ce code dit que la session a expiré', async () => {
    serveur.connecter.mockRejectedValue(refus(401, 'SESSION'));
    await expect(connecter('a@exemple.test', 'secret')).rejects.toThrow(t.compte.errors.session);
  });

  it('une adresse non confirmée est dite, avec le renvoi à faire', async () => {
    serveur.connecter.mockRejectedValue(refus(403, 'EMAIL_NOT_VERIFIED'));
    await expect(connecter('a@exemple.test', 'secret')).rejects.toThrow(
      t.compte.errors.notConfirmed,
    );
  });

  it('distingue un serveur injoignable d’un refus', async () => {
    serveur.connecter.mockRejectedValue(new ErreurServeur(0, 'RESEAU', 'coupure'));
    await expect(connecter('a@exemple.test', 'secret')).rejects.toThrow(t.compte.errors.network);
  });

  it('dit trop de tentatives (429), et ramène tout code inconnu à une phrase générale', async () => {
    serveur.connecter.mockRejectedValueOnce(refus(429, 'INCONNU'));
    await expect(connecter('a@exemple.test', 'secret')).rejects.toThrow(t.compte.errors.rateLimit);
    serveur.connecter.mockRejectedValueOnce(refus(500, 'INTERNE'));
    await expect(connecter('a@exemple.test', 'secret')).rejects.toThrow(t.compte.errors.other);
  });
});

describe('renvoyer la confirmation et réinitialiser', () => {
  it('le renvoi part à l’adresse donnée (dans la langue du compte, que le serveur connaît)', async () => {
    serveur.renvoyerConfirmation.mockResolvedValue(undefined);
    await renvoyerConfirmation('a@exemple.test');
    expect(serveur.renvoyerConfirmation).toHaveBeenCalledWith('a@exemple.test');
  });

  it('la demande de réinitialisation part à l’adresse donnée', async () => {
    serveur.demanderReinitialisation.mockResolvedValue(undefined);
    await reinitialiser('a@exemple.test');
    expect(serveur.demanderReinitialisation).toHaveBeenCalledWith('a@exemple.test');
    expect(reload).not.toHaveBeenCalled();
  });

  it('le nouveau mot de passe : 10 caractères au moins, rien n’est envoyé en dessous', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=reinitialiser&jeton=jeton-r');
    await demarrer();
    await expect(reinitialiserAvecLien('123456789')).rejects.toThrow(t.compte.errors.tooShort);
    expect(serveur.reinitialiser).not.toHaveBeenCalled();
  });

  it('un 429 au nouveau mot de passe garde le jeton : on peut réessayer', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=reinitialiser&jeton=jeton-r');
    await demarrer();
    serveur.reinitialiser.mockRejectedValueOnce(refus(429, 'INCONNU'));
    await expect(reinitialiserAvecLien('nouveau-secret')).rejects.toThrow(
      t.compte.errors.rateLimit,
    );
    serveur.reinitialiser.mockResolvedValue(undefined);
    await reinitialiserAvecLien('nouveau-secret');
    expect(serveur.reinitialiser).toHaveBeenLastCalledWith('jeton-r', 'nouveau-secret');
  });

  it('un jeton refusé (périmé, déjà servi) dit de redemander un lien, et ne se rejoue pas', async () => {
    poserCookie(false);
    poserAdresse('/studio/#action=reinitialiser&jeton=jeton-r');
    await demarrer();
    serveur.reinitialiser.mockRejectedValue(refus(400, 'INVALID_TOKEN'));
    await expect(reinitialiserAvecLien('nouveau-secret')).rejects.toThrow(t.compte.link.expired);
    await expect(reinitialiserAvecLien('nouveau-secret')).rejects.toThrow(t.compte.link.expired);
    expect(serveur.reinitialiser).toHaveBeenCalledOnce();
  });
});

describe('changer d’adresse et de mot de passe', () => {
  beforeEach(() => {
    store.set((s) => ({
      ui: {
        ...s.ui,
        compte: {
          email: 'a@exemple.test',
          confirme: true,
          entrepriseId: 'e-1',
          suppressionDemandeeLe: undefined,
          motDePasse: true,
          session: 'active',
        },
      },
    }));
  });

  it('la nouvelle adresse attend sa confirmation : rien ne change avant', async () => {
    serveur.demanderChangementAdresse.mockResolvedValue(undefined);
    await changerAdresse('  b@exemple.test ');
    // La langue part avec l'adresse : les courriels du changement la lisent déjà.
    expect(serveur.changerLangue).toHaveBeenCalledWith('fr');
    expect(serveur.changerLangue.mock.invocationCallOrder[0]).toBeLessThan(
      serveur.demanderChangementAdresse.mock.invocationCallOrder[0] as number,
    );
    expect(serveur.demanderChangementAdresse).toHaveBeenCalledWith('b@exemple.test');
    expect(store.get().ui.compte?.email).toBe('a@exemple.test');
  });

  it('la même adresse, ou une adresse déjà prise, est refusée et dite', async () => {
    await expect(changerAdresse('A@exemple.test')).rejects.toThrow(t.compte.motDePasse.memeAdresse);
    expect(serveur.demanderChangementAdresse).not.toHaveBeenCalled();
    serveur.demanderChangementAdresse.mockRejectedValue(refus(422, 'USER_ALREADY_EXISTS'));
    await expect(changerAdresse('b@exemple.test')).rejects.toThrow(t.compte.errors.exists);
  });

  it('le mot de passe change avec l’actuel ; un actuel faux, une session perdue sont dits', async () => {
    serveur.changerMotDePasse.mockResolvedValue(undefined);
    await changerMotDePasse('un-nouveau-secret', 'ancien-secret');
    expect(serveur.changerMotDePasse).toHaveBeenCalledWith('ancien-secret', 'un-nouveau-secret');
    serveur.changerMotDePasse.mockRejectedValueOnce(refus(400, 'INVALID_PASSWORD'));
    await expect(changerMotDePasse('un-nouveau-secret', 'faux')).rejects.toThrow(
      t.compte.errors.currentWrong,
    );
    serveur.changerMotDePasse.mockRejectedValueOnce(refus(401, 'SESSION'));
    await expect(changerMotDePasse('un-nouveau-secret', 'ancien-secret')).rejects.toThrow(
      t.compte.errors.session,
    );
  });

  it('mot de passe de 9 caractères : message, rien n’est envoyé', async () => {
    await expect(changerMotDePasse('123456789', 'ancien-secret')).rejects.toThrow(
      t.compte.errors.tooShort,
    );
    expect(serveur.changerMotDePasse).not.toHaveBeenCalled();
  });
});

describe('deconnecter', () => {
  /** Un `localStorage` en mémoire, avec la session que `supabase-js` y aurait laissée. */
  function poserStockage(): Map<string, string> {
    const contenu = new Map([
      ['draft', '{}'],
      ['sb-127-auth-token', '{"access_token":"x"}'],
    ]);
    vi.stubGlobal('localStorage', {
      get length() {
        return contenu.size;
      },
      key: (i: number) => [...contenu.keys()][i] ?? null,
      removeItem: (cle: string) => contenu.delete(cle),
    });
    return contenu;
  }

  it('ferme la session de ce navigateur, efface le témoin, puis recharge', async () => {
    poserStockage();
    const { ecrits } = poserCookie(true);
    serveur.deconnecter.mockResolvedValue(undefined);
    await deconnecter();
    expect(serveur.deconnecter).toHaveBeenCalledOnce();
    expect(ecrits).toEqual(['facturx_connecte=; Max-Age=0; Path=/; SameSite=Strict; Secure']);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('recharge aussi quand le serveur refuse ou ne répond pas : on sort de l’état connecté', async () => {
    const contenu = poserStockage();
    serveur.deconnecter.mockRejectedValue(new ErreurServeur(0, 'RESEAU', 'coupure'));
    await expect(deconnecter()).resolves.toBeUndefined();
    expect(reload).toHaveBeenCalledOnce();
    // Même si le client n'avait pas retiré la session, elle ne survit pas au rechargement.
    expect([...contenu.keys()]).toEqual(['draft']);
  });

  it('recharge encore quand le client lève une exception', async () => {
    const contenu = poserStockage();
    serveur.deconnecter.mockRejectedValue(new Error('verrou indisponible'));
    await expect(deconnecter()).resolves.toBeUndefined();
    expect(reload).toHaveBeenCalledOnce();
    expect([...contenu.keys()]).toEqual(['draft']);
  });
});
