import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compteActif,
  creationDemandee,
  effacerRetourDeLien,
  oublierSession,
  retourDeLien,
  sessionProbable,
  sessionSupabaseLaissee,
} from './session.js';

/** Un `document` réduit à son cookie : lu comme `a=1; b=2`, écrit comme un `Set-Cookie`. */
function faireDocument(initial = ''): { cookie: string; ecrits: string[] } {
  const ecrits: string[] = [];
  let lu = initial;
  return {
    get cookie() {
      return lu;
    },
    set cookie(ligne: string) {
      ecrits.push(ligne);
      // Max-Age=0 retire le cookie du nom : la lecture ne le montre plus.
      if (/Max-Age=0/.test(ligne)) {
        const nom = ligne.split('=')[0];
        lu = lu
          .split(';')
          .map((c) => c.trim())
          .filter((c) => c !== '' && !c.startsWith(`${nom}=`))
          .join('; ');
      }
    },
    ecrits,
  };
}

describe('sessionProbable', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('est faux sans document', () => {
    vi.stubGlobal('document', undefined);
    expect(sessionProbable()).toBe(false);
  });

  it('est faux sans le cookie témoin, ou avec un autre cookie', () => {
    vi.stubGlobal('document', faireDocument(''));
    expect(sessionProbable()).toBe(false);
    vi.stubGlobal(
      'document',
      faireDocument('theme=sombre; facturx_connecte_non=1; x_facturx_connecte=1'),
    );
    expect(sessionProbable()).toBe(false);
  });

  it('est faux quand le témoin n’est pas à 1', () => {
    vi.stubGlobal('document', faireDocument('facturx_connecte=0'));
    expect(sessionProbable()).toBe(false);
  });

  it('est vrai avec facturx_connecte=1, seul ou parmi d’autres cookies', () => {
    vi.stubGlobal('document', faireDocument('facturx_connecte=1'));
    expect(sessionProbable()).toBe(true);
    vi.stubGlobal('document', faireDocument('theme=sombre; facturx_connecte=1; autre=2'));
    expect(sessionProbable()).toBe(true);
  });

  it('ne lit plus la session de supabase-js : une clé sb-*-auth-token seule ne suffit pas', () => {
    vi.stubGlobal('document', faireDocument(''));
    vi.stubGlobal('localStorage', {
      length: 1,
      key: () => 'sb-abc-auth-token',
    });
    expect(sessionProbable()).toBe(false);
  });

  it('est faux, sans lever, quand l’accès aux cookies lève une exception', () => {
    vi.stubGlobal('document', {
      get cookie(): string {
        throw new DOMException('accès refusé', 'SecurityError');
      },
    });
    expect(() => sessionProbable()).not.toThrow();
    expect(sessionProbable()).toBe(false);
  });
});

/** Un `location` posé sur `adresse`, avec les trois propriétés que le code lit. */
function poserAdresse(adresse: string): void {
  const url = new URL(adresse);
  vi.stubGlobal('location', { href: url.href, search: url.search, hash: url.hash });
}

describe('retourDeLien : les liens des courriels du serveur, jeton dans le fragment', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lit l’action, le jeton et la langue du fragment', () => {
    poserAdresse('https://exemple.test/studio/#action=confirmer&jeton=abc.def-1&langue=fr');
    expect(retourDeLien()).toEqual({ action: 'confirmer', jeton: 'abc.def-1', langue: 'fr' });
    poserAdresse('https://exemple.test/en/studio/#action=reinitialiser&jeton=xyz&langue=en');
    expect(retourDeLien()).toEqual({ action: 'reinitialiser', jeton: 'xyz', langue: 'en' });
    poserAdresse('https://exemple.test/studio/#action=changer-adresse&jeton=j');
    expect(retourDeLien()).toEqual({ action: 'changer-adresse', jeton: 'j', langue: 'fr' });
    poserAdresse('https://exemple.test/studio/#action=confirmer-adresse&jeton=j&langue=en');
    expect(retourDeLien()).toMatchObject({ action: 'confirmer-adresse', langue: 'en' });
  });

  it('google-erreur sans jeton est un retour valide ; un code inconnu ou absent devient AUTRE', () => {
    poserAdresse('https://exemple.test/studio/#action=google-erreur&code=AUCUN_COMPTE');
    expect(retourDeLien()).toEqual({ action: 'google-erreur', code: 'AUCUN_COMPTE', langue: 'fr' });
    poserAdresse('https://exemple.test/en/studio/#action=google-erreur&code=ANNULE&langue=en');
    expect(retourDeLien()).toEqual({ action: 'google-erreur', code: 'ANNULE', langue: 'en' });
    poserAdresse('https://exemple.test/studio/#action=google-erreur&code=PIRATE');
    expect(retourDeLien()).toMatchObject({ action: 'google-erreur', code: 'AUTRE' });
    poserAdresse('https://exemple.test/studio/#action=google-erreur');
    expect(retourDeLien()).toMatchObject({ action: 'google-erreur', code: 'AUTRE' });
  });

  it('ne lit pas la requête : un jeton qui y serait ne compte pas', () => {
    poserAdresse('https://exemple.test/studio/?action=confirmer&jeton=abc');
    expect(retourDeLien()).toBeUndefined();
  });

  it('refuse une action inconnue ou sans jeton, et une adresse ordinaire', () => {
    poserAdresse('https://exemple.test/studio/#action=supprimer&jeton=abc');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/#action=confirmer');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/#action=confirmer&jeton=');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/?lang=en#contenu');
    expect(retourDeLien()).toBeUndefined();
  });

  it('est vide, sans lever, hors d’un navigateur', () => {
    vi.stubGlobal('location', undefined);
    expect(retourDeLien()).toBeUndefined();
  });
});

describe('effacerRetourDeLien', () => {
  const replaceState = vi.fn();

  afterEach(() => {
    vi.unstubAllGlobals();
    replaceState.mockClear();
  });

  it('retire le fragment du lien (jeton compris), sans toucher à la requête ni recharger', () => {
    poserAdresse('https://exemple.test/studio/?lang=en#action=confirmer&jeton=abc&langue=fr');
    vi.stubGlobal('history', { state: { n: 1 }, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith({ n: 1 }, '', 'https://exemple.test/studio/?lang=en');
  });

  it('retire aussi le code d’un retour google-erreur', () => {
    poserAdresse('https://exemple.test/studio/#action=google-erreur&code=ANNULE');
    vi.stubGlobal('history', { state: null, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
  });

  it('garde une ancre ordinaire du fragment', () => {
    poserAdresse('https://exemple.test/studio/#contenu=1&action=reinitialiser&jeton=abc');
    vi.stubGlobal('history', { state: null, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/#contenu=1');
  });

  it('ne touche pas à une adresse sans lien', () => {
    poserAdresse('https://exemple.test/studio/#contenu');
    vi.stubGlobal('history', { state: null, replaceState });
    effacerRetourDeLien();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('ne lève pas hors d’un navigateur', () => {
    vi.stubGlobal('location', undefined);
    expect(() => effacerRetourDeLien()).not.toThrow();
  });
});

describe('creationDemandee : le lien « Créer un compte gratuit » de l’accueil', () => {
  const replaceState = vi.fn();

  afterEach(() => {
    vi.unstubAllGlobals();
    replaceState.mockClear();
  });

  it('?compte=creer : vrai, et le paramètre quitte l’adresse (un rechargement ne rouvre rien)', () => {
    poserAdresse('https://exemple.test/en/studio/?compte=creer&lang=en#contenu');
    vi.stubGlobal('history', { state: { n: 1 }, replaceState });
    expect(creationDemandee()).toBe(true);
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(
      { n: 1 },
      '',
      'https://exemple.test/en/studio/?lang=en#contenu',
    );
  });

  it('une autre valeur : faux, et le paramètre s’en va aussi', () => {
    poserAdresse('https://exemple.test/studio/?compte=autre');
    vi.stubGlobal('history', { state: null, replaceState });
    expect(creationDemandee()).toBe(false);
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
  });

  it('sans le paramètre : faux, et l’adresse ne change pas', () => {
    poserAdresse('https://exemple.test/studio/?code=abc');
    vi.stubGlobal('history', { state: null, replaceState });
    expect(creationDemandee()).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('ne lève pas hors d’un navigateur', () => {
    vi.stubGlobal('location', undefined);
    expect(creationDemandee()).toBe(false);
  });
});

describe('oublierSession', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('efface le cookie témoin, sans toucher aux autres', () => {
    const doc = faireDocument('theme=sombre; facturx_connecte=1');
    vi.stubGlobal('document', doc);
    oublierSession();
    expect(doc.ecrits).toEqual(['facturx_connecte=; Max-Age=0; Path=/; SameSite=Strict; Secure']);
    expect(sessionProbable()).toBe(false);
    expect(doc.cookie).toBe('theme=sombre');
  });

  it('retire aussi la session que supabase-js a pu laisser dans localStorage', () => {
    vi.stubGlobal('document', faireDocument('facturx_connecte=1'));
    const contenu = new Map([
      ['draft', '{}'],
      ['sb-abc-auth-token', '{}'],
      ['sb-abc-code-verifier', 'v'],
      ['sb-def-auth-token', '{}'],
    ]);
    vi.stubGlobal('localStorage', {
      get length() {
        return contenu.size;
      },
      key: (i: number) => [...contenu.keys()][i] ?? null,
      removeItem: (cle: string) => contenu.delete(cle),
    });
    oublierSession();
    expect([...contenu.keys()]).toEqual(['draft', 'sb-abc-code-verifier']);
  });

  it('ne lève pas quand les cookies ou le stockage refusent l’accès', () => {
    vi.stubGlobal('document', {
      set cookie(_: string) {
        throw new Error('accès refusé');
      },
    });
    vi.stubGlobal('localStorage', {
      get length(): number {
        throw new Error('accès refusé');
      },
    });
    expect(() => oublierSession()).not.toThrow();
  });
});

describe('sessionSupabaseLaissee', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('est vrai quand supabase-js a laissé sa session (sb-<projet>-auth-token)', () => {
    const cles = ['draft', 'sb-abc-auth-token'];
    vi.stubGlobal('localStorage', { length: cles.length, key: (i: number) => cles[i] ?? null });
    expect(sessionSupabaseLaissee()).toBe(true);
  });

  it('est faux sans elle, pour une autre clé sb-, et sans lever quand le stockage refuse', () => {
    const cles = ['draft', 'sb-abc-code-verifier'];
    vi.stubGlobal('localStorage', { length: cles.length, key: (i: number) => cles[i] ?? null });
    expect(sessionSupabaseLaissee()).toBe(false);
    vi.stubGlobal('localStorage', {
      get length(): number {
        throw new Error('accès refusé');
      },
    });
    expect(sessionSupabaseLaissee()).toBe(false);
    vi.stubGlobal('localStorage', undefined);
    expect(sessionSupabaseLaissee()).toBe(false);
  });
});

describe('compteActif', () => {
  it('est faux quand le site est construit sans compte (FACTURX_COMPTE absent)', () => {
    expect(compteActif()).toBe(false);
  });
});
