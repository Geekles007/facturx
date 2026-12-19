import { describe, expect, it, vi } from 'vitest';
import { ErreurServeur, faireListe, type Page, serveurHttp } from './serveur.js';

/** Un `fetch` simulé : rend les réponses dans l'ordre, et garde les requêtes reçues. */
function simuler(...reponses: (Response | Error)[]) {
  const requetes: { url: string; init: RequestInit }[] = [];
  const f = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    requetes.push({ url: String(url), init: init ?? {} });
    const r = reponses.shift();
    if (!r) throw new Error('plus de réponse simulée');
    if (r instanceof Error) throw r;
    return r;
  });
  return { f: f as unknown as typeof fetch, requetes };
}

const reponseJson = (corps: unknown, status = 200): Response =>
  new Response(JSON.stringify(corps), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function refus(promesse: Promise<unknown>): Promise<ErreurServeur> {
  try {
    await promesse;
  } catch (e) {
    expect(e).toBeInstanceOf(ErreurServeur);
    return e as ErreurServeur;
  }
  throw new Error('aucun refus');
}

describe('serveurHttp : erreurs', () => {
  it('401 lève ErreurServeur, code SESSION', async () => {
    const { f } = simuler(reponseJson({ code: 'SESSION', message: 'Session absente.' }, 401));
    const e = await refus(serveurHttp('/serveur', { fetch: f }).lireCompte());
    expect(e.status).toBe(401);
    expect(e.code).toBe('SESSION');
    expect(e.message).toBe('Session absente.');
  });

  it('422 conserve details.anomalies', async () => {
    const anomalies = [{ code: 'AVOIR_DEVISE', path: 'currency', message: 'x' }];
    const { f } = simuler(
      reponseJson({ code: 'ANOMALIES', message: 'Refusée.', details: anomalies }, 422),
    );
    const e = await refus(serveurHttp('/serveur', { fetch: f }).emettre('{}'));
    expect(e.status).toBe(422);
    expect(e.code).toBe('ANOMALIES');
    expect(e.details).toEqual(anomalies);
  });

  it('REGLE garde details.message et sqlstate', async () => {
    const details = { message: 'PAIEMENT_EXCESSIF', sqlstate: 'P0001' };
    const { f } = simuler(reponseJson({ code: 'REGLE', message: 'Refusé.', details }, 409));
    const e = await refus(
      serveurHttp('/serveur', { fetch: f }).enregistrerPaiement('f', {
        date: '2026-12-01',
        montant: 1,
        moyen: 'virement',
      }),
    );
    expect(e.code).toBe('REGLE');
    expect(e.details).toEqual(details);
  });

  it('une coupure réseau lève RESEAU, statut 0', async () => {
    const { f } = simuler(new TypeError('Failed to fetch'));
    const e = await refus(serveurHttp('/serveur', { fetch: f }).lireCompte());
    expect(e.status).toBe(0);
    expect(e.code).toBe('RESEAU');
    expect(e.message).toBe('Failed to fetch');
  });

  it('un corps de réponse coupé en route est aussi RESEAU', async () => {
    const coupe = new Response(
      new ReadableStream({
        start(c) {
          c.error(new TypeError('network error'));
        },
      }),
      { status: 200 },
    );
    const { f } = simuler(coupe);
    const e = await refus(serveurHttp('/serveur', { fetch: f }).lireCompte());
    expect(e.code).toBe('RESEAU');
  });

  it('le délai dépassé interrompt la requête : RESEAU', async () => {
    const f = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, rejette) => {
        init?.signal?.addEventListener('abort', () =>
          rejette(new DOMException('aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;
    const e = await refus(serveurHttp('/serveur', { fetch: f }).emettre('{}', { delaiMs: 20 }));
    expect(e.code).toBe('RESEAU');
    expect(e.status).toBe(0);
  });

  it('un refus qui n’est pas au format du serveur (passerelle) : code INCONNU, statut gardé', async () => {
    const { f } = simuler(new Response('<html>Bad Gateway</html>', { status: 502 }));
    const e = await refus(serveurHttp('/serveur', { fetch: f }).emettre('{}'));
    expect(e.status).toBe(502);
    expect(e.code).toBe('INCONNU');
  });
});

describe('serveurHttp : requêtes', () => {
  it('joint les cookies de l’origine, et rien de plus pour un GET', async () => {
    const { f, requetes } = simuler(
      reponseJson({ userId: 'u', email: 'a@b.fr', confirme: true, entrepriseId: 'e' }),
    );
    await serveurHttp('/serveur', { fetch: f }).lireCompte();
    expect(requetes[0]?.url).toBe('/serveur/compte');
    expect(requetes[0]?.init.credentials).toBe('same-origin');
    expect(requetes[0]?.init.method).toBe('GET');
    expect(requetes[0]?.init.body).toBeUndefined();
  });

  it('émettre envoie le JSON tel quel', async () => {
    const { f, requetes } = simuler(reponseJson({ id: 'f', numero: 'F-1' }, 201));
    const corps = new Blob(['{"a":1}'], { type: 'application/json' });
    const emise = await serveurHttp('/serveur', { fetch: f }).emettre(corps);
    expect(emise).toEqual({ id: 'f', numero: 'F-1' });
    expect(requetes[0]?.init.method).toBe('POST');
    expect(requetes[0]?.init.body).toBe(corps);
    expect(requetes[0]?.init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('les identifiants sont encodés, et la requête sans ses valeurs vides', async () => {
    const { f, requetes } = simuler(
      reponseJson({ lignes: [] }),
      reponseJson({ lignes: [] }),
      reponseJson({ lignes: [] }),
    );
    const s = serveurHttp('/serveur', { fetch: f });
    await s.listerSuivi({ statut: ['en_retard', 'a_payer'], ordre: 'retard' });
    await s.listerFactures({ colonnes: ['id', 'numero'], depuis: 'abc' });
    await s.listerPaiements('a/b?c');
    expect(requetes[0]?.url).toBe('/serveur/donnees/suivi?statut=en_retard%2Ca_payer&ordre=retard');
    expect(requetes[1]?.url).toBe('/serveur/donnees/factures?colonnes=id%2Cnumero&depuis=abc');
    expect(requetes[2]?.url).toBe('/serveur/donnees/factures/a%2Fb%3Fc/paiements');
  });

  it('DELETE d’une ligne absente (404) : false ; présente (204) : true', async () => {
    const { f } = simuler(
      reponseJson({ code: 'INTROUVABLE', message: 'Introuvable.' }, 404),
      new Response(null, { status: 204 }),
    );
    const s = serveurHttp('/serveur', { fetch: f });
    expect(await s.supprimerBrouillon('b')).toBe(false);
    expect(await s.supprimerClient('c')).toBe(true);
  });

  it('lire un brouillon absent : undefined ; une autre erreur remonte', async () => {
    const { f } = simuler(
      reponseJson({ code: 'INTROUVABLE', message: 'Introuvable.' }, 404),
      reponseJson({ code: 'SESSION', message: '' }, 401),
    );
    const s = serveurHttp('/serveur', { fetch: f });
    expect(await s.lireBrouillon('b')).toBeUndefined();
    expect((await refus(s.lireBrouillon('b'))).code).toBe('SESSION');
  });

  it('enregistrer un brouillon périmé : BROUILLON_MODIFIE avec la version de la base', async () => {
    const { f } = simuler(
      reponseJson({ code: 'BROUILLON_MODIFIE', message: '', details: { version: 7 } }, 409),
    );
    const e = await refus(
      serveurHttp('/serveur', { fetch: f }).enregistrerBrouillon('b', {
        form: {},
        appearance: null,
        version: 3,
      }),
    );
    expect(e.code).toBe('BROUILLON_MODIFIE');
    expect(e.details).toEqual({ version: 7 });
  });

  it('l’inscription porte la langue du compte et la version des CGU, dans le corps', async () => {
    const { f, requetes } = simuler(reponseJson({}));
    await serveurHttp('/serveur', { fetch: f }).inscrire(
      { email: 'a@b.fr', motDePasse: 'motdepasse', cguVersion: '2026-11', siteWeb: '' },
      'en',
    );
    expect(requetes[0]?.url).toBe('/serveur/auth/sign-up/email');
    expect(JSON.parse(String(requetes[0]?.init.body))).toEqual({
      email: 'a@b.fr',
      password: 'motdepasse',
      name: '',
      cgu_version: '2026-11',
      langue: 'en',
      site_web: '',
    });
  });

  it('inscription envoie site_web tel quel (le piège à robots)', async () => {
    const { f, requetes } = simuler(reponseJson({}));
    await serveurHttp('/serveur', { fetch: f }).inscrire(
      {
        email: 'a@b.fr',
        motDePasse: 'motdepasse',
        cguVersion: '2026-12',
        siteWeb: 'http://x.test',
      },
      'fr',
    );
    expect(JSON.parse(String(requetes[0]?.init.body)).site_web).toBe('http://x.test');
  });

  it('continuerAvecGoogle en inscription envoie requestSignUp et les CGU, jamais en connexion', async () => {
    const { f, requetes } = simuler(
      reponseJson({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', redirect: true }),
      reponseJson({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=2', redirect: true }),
    );
    const serveur = serveurHttp('/serveur', { fetch: f });
    const base = {
      callbackURL: 'https://exemple.test/studio/',
      errorCallbackURL: '/serveur/connexion/retour?langue=fr',
      langue: 'fr' as const,
    };
    expect((await serveur.connexionGoogle({ ...base, cguVersion: '2026-12' })).url).toContain(
      'accounts.google.com',
    );
    await serveur.connexionGoogle(base);
    expect(requetes[0]?.url).toBe('/serveur/auth/sign-in/social');
    expect(requetes[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(requetes[0]?.init.body))).toEqual({
      provider: 'google',
      callbackURL: 'https://exemple.test/studio/',
      errorCallbackURL: '/serveur/connexion/retour?langue=fr',
      requestSignUp: true,
      additionalData: { cgu_version: '2026-12', langue: 'fr' },
    });
    const connexion = JSON.parse(String(requetes[1]?.init.body));
    expect(connexion).not.toHaveProperty('requestSignUp');
    expect(connexion.additionalData).toEqual({ langue: 'fr' });
    expect(connexion).not.toHaveProperty('idToken');
    expect(connexion).not.toHaveProperty('scopes');
  });

  it('fournisseurs : GET /connexion/fournisseurs', async () => {
    const { f, requetes } = simuler(reponseJson({ google: true }));
    expect(await serveurHttp('/serveur', { fetch: f }).fournisseurs()).toEqual({ google: true });
    expect(requetes[0]?.url).toBe('/serveur/connexion/fournisseurs');
    expect(requetes[0]?.init.method).toBe('GET');
  });

  it('la langue du compte se change par update-user', async () => {
    const { f, requetes } = simuler(reponseJson({ status: true }));
    await serveurHttp('/serveur', { fetch: f }).changerLangue('en');
    expect(requetes[0]?.url).toBe('/serveur/auth/update-user');
    expect(requetes[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(requetes[0]?.init.body))).toEqual({ langue: 'en' });
  });

  it('la vérification d’un lien poste le jeton : il ne figure jamais dans l’adresse', async () => {
    const { f, requetes } = simuler(reponseJson({ status: true }));
    await serveurHttp('/serveur', { fetch: f }).confirmerAdresse('jeton.secret');
    expect(requetes[0]?.url).toBe('/serveur/auth/verifier');
    expect(requetes[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(requetes[0]?.init.body))).toEqual({ jeton: 'jeton.secret' });
  });

  it('fichiers : octets bruts, chemin encodé segment par segment, `..` refusé avant l’envoi', async () => {
    const { f, requetes } = simuler(
      reponseJson({ chemin: 'a b/logo.png', taille: 3, modifie_le: 'x' }),
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      reponseJson({ code: 'INTROUVABLE', message: '' }, 404),
    );
    const s = serveurHttp('/serveur', { fetch: f });
    await s.deposerFichier('a b/logo.png', new Uint8Array([1, 2, 3]));
    expect(requetes[0]?.url).toBe('/serveur/donnees/fichiers/a%20b/logo.png');
    expect(requetes[0]?.init.headers).toEqual({ 'content-type': 'application/octet-stream' });
    expect(await s.lireFichier('a b/logo.png')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await s.lireFichier('absent.png')).toBeUndefined();
    for (const mauvais of ['../x.png', 'a/../x', 'a//b', '', './x']) {
      const e = await refus(s.lireFichier(mauvais));
      expect(e.code).toBe('CHEMIN');
    }
    expect(requetes).toHaveLength(3);
  });
});

describe('listes paginées', () => {
  it('tout() suit les curseurs jusqu’à la dernière page', async () => {
    const { f, requetes } = simuler(
      reponseJson({ lignes: [{ id: 'a' }, { id: 'b' }], suivant: 'c1' }),
      reponseJson({ lignes: [{ id: 'c' }], suivant: 'c2' }),
      reponseJson({ lignes: [{ id: 'd' }] }),
    );
    const tout = await serveurHttp('/serveur', { fetch: f }).listerClients.tout();
    expect(tout.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(requetes.map((r) => r.url)).toEqual([
      '/serveur/donnees/clients',
      '/serveur/donnees/clients?depuis=c1',
      '/serveur/donnees/clients?depuis=c2',
    ]);
  });

  it('appelée, une liste rend une seule page, avec son curseur', async () => {
    const { f, requetes } = simuler(reponseJson({ lignes: [{ id: 'a' }], suivant: 'c1' }));
    const page = await serveurHttp('/serveur', { fetch: f }).listerClients();
    expect(page).toEqual({ lignes: [{ id: 'a' }], suivant: 'c1' });
    expect(requetes).toHaveLength(1);
  });

  it('tout() garde les filtres à chaque page', async () => {
    const { f, requetes } = simuler(
      reponseJson({ lignes: [], suivant: 'x' }),
      reponseJson({ lignes: [] }),
    );
    await serveurHttp('/serveur', { fetch: f }).listerSuivi.tout({ statut: ['en_retard'] });
    expect(requetes.map((r) => r.url)).toEqual([
      '/serveur/donnees/suivi?statut=en_retard',
      '/serveur/donnees/suivi?statut=en_retard&depuis=x',
    ]);
  });

  it('un curseur qui ne bouge pas arrête la boucle, une erreur de page remonte', async () => {
    const page: Page<number> = { lignes: [1], suivant: 'meme' };
    const liste = faireListe<number>(async () => page);
    expect(await liste.tout()).toEqual([1, 1]);
    const casse = faireListe<number>(async () => {
      throw new ErreurServeur(0, 'RESEAU', 'coupé');
    });
    expect((await refus(casse.tout())).code).toBe('RESEAU');
  });
});
