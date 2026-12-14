import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compteActif,
  creationDemandee,
  effacerRetourDeLien,
  oublierSession,
  retourDeLien,
  sessionProbable,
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

describe('retourDeLien', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconnaît le code que Supabase ajoute au retour d’un lien reçu par e-mail (flux PKCE)', () => {
    poserAdresse('https://exemple.test/studio/?code=abc123');
    expect(retourDeLien()).toBe('code');
    poserAdresse('https://exemple.test/en/studio/?utm=x&code=abc123#contenu');
    expect(retourDeLien()).toBe('code');
  });

  it('reconnaît une erreur de lien, dans la requête comme dans le fragment', () => {
    poserAdresse(
      'https://exemple.test/studio/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
    );
    expect(retourDeLien()).toBe('erreur');
    poserAdresse(
      'https://exemple.test/studio/?error=access_denied&error_code=otp_expired&error_description=expired',
    );
    expect(retourDeLien()).toBe('erreur');
  });

  it('donne le pas à l’erreur quand le code l’accompagne', () => {
    poserAdresse('https://exemple.test/studio/?code=abc&error_code=otp_expired');
    expect(retourDeLien()).toBe('erreur');
  });

  it('reconnaît le premier des deux liens d’un changement d’adresse, tel que Supabase le rend', () => {
    poserAdresse(
      'https://exemple.test/studio/?message=Confirmation+link+accepted.+Please+proceed+to+confirm+link+sent+to+the+other+email#message=Confirmation+link+accepted.+Please+proceed+to+confirm+link+sent+to+the+other+email&sb=',
    );
    expect(retourDeLien()).toBe('message');
  });

  it('un autre `message` dans l’adresse n’en est pas un : supabase-js ne se charge pas pour lui', () => {
    poserAdresse('https://exemple.test/studio/?message=x');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/#message=bonjour');
    expect(retourDeLien()).toBeUndefined();
    // Le texte de Supabase dans la requête seule, sans son fragment : pas un retour de lien non plus.
    poserAdresse('https://exemple.test/studio/?message=Confirmation+link+accepted');
    expect(retourDeLien()).toBeUndefined();
  });

  it('ignore le fragment du flux implicite : un lien fabriqué n’ouvre aucune session', () => {
    poserAdresse(
      'https://exemple.test/studio/#access_token=celui-de-l-attaquant&refresh_token=r&type=signup',
    );
    expect(retourDeLien()).toBeUndefined();
  });

  it('ne prend pas une adresse ordinaire pour un retour de lien', () => {
    poserAdresse('https://exemple.test/studio/');
    expect(retourDeLien()).toBeUndefined();
    poserAdresse('https://exemple.test/studio/?lang=en&barcode=1#contenu');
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

  it('retire le code de l’adresse, sans toucher au reste ni recharger la page', () => {
    poserAdresse('https://exemple.test/studio/?code=abc123&lang=en#contenu');
    vi.stubGlobal('history', { state: { n: 1 }, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(
      { n: 1 },
      '',
      'https://exemple.test/studio/?lang=en#contenu',
    );
  });

  it('retire les paramètres d’erreur, y compris ceux du fragment', () => {
    poserAdresse(
      'https://exemple.test/studio/?error_code=otp_expired&error_description=x#error=access_denied&error_code=otp_expired',
    );
    vi.stubGlobal('history', { state: null, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
  });

  it('retire le message d’un changement d’adresse, et son fragment', () => {
    poserAdresse(
      'https://exemple.test/studio/?message=Confirmation+link+accepted#message=Confirmation+link+accepted&sb=',
    );
    vi.stubGlobal('history', { state: null, replaceState });
    effacerRetourDeLien();
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://exemple.test/studio/');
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

describe('compteActif', () => {
  it('est faux quand le site est construit sans compte (FACTURX_COMPTE absent, pas de projet Supabase)', () => {
    expect(compteActif()).toBe(false);
  });
});
