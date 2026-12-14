/**
 * Les expéditeurs de relances (`relancer/brevo.ts`), sans la pile et sans jamais joindre Brevo :
 * `fetch` est remplacé le temps du test. Ce que le client fait de la clé et de la réponse du service
 * (spec § 11 : la clé n'existe que dans l'environnement du serveur) et ce que le simulateur de la pile
 * locale accepte.
 */
import { expect, it, vi } from 'vitest';
import {
  brevo,
  EnvoiIncertain,
  ErreurBrevo,
  expediteurConfigure,
  simule,
  tracant,
} from '../../src/routes/brevo.ts';
import type { MessageBrevo } from '../../src/routes/message.ts';
import type { Stockage } from '../../src/stockage.ts';

/**
 * Ce que `assertRejects` faisait : attend que `f` rejette, avec une `Classe` (et un message qui
 * contient `fragment`), et rend l'erreur pour les assertions suivantes.
 */
async function rejete(
  f: () => Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: constructeur d'erreur quelconque
  Classe: new (...args: any[]) => Error,
  fragment?: string,
  // biome-ignore lint/suspicious/noExplicitAny: l'erreur est lue champ par champ par les assertions
): Promise<any> {
  try {
    await f();
  } catch (e) {
    expect(e).toBeInstanceOf(Classe);
    if (fragment) expect((e as Error).message).toContain(fragment);
    return e;
  }
  throw new Error('aucun rejet');
}

const message: MessageBrevo = {
  sender: { name: 'Atelier via facturx', email: 'relances@facturx.test' },
  to: [{ email: 'compta@client-demo.fr' }],
  replyTo: { email: 'facturation@exemple.fr' },
  subject: 'Relance',
  htmlContent: '<p>Bonjour</p>',
  textContent: 'Bonjour',
  attachment: [{ name: 'F-2026-0001.pdf', content: btoa('%PDF-1.7\n') }],
};

const CLE = 'cle-brevo-factice-0123456789';

interface Appel {
  url: string;
  methode: string;
  entetes: Headers;
  corps: string;
}

/** Remplace `fetch` par `reponse` le temps de `f` ; rend les appels reçus. */
async function avecFetch(
  reponse: (appel: Appel) => Response | Promise<Response>,
  f: () => Promise<void>,
): Promise<Appel[]> {
  const appels: Appel[] = [];
  const reel = globalThis.fetch;
  globalThis.fetch = async (entree, options) => {
    const appel: Appel = {
      url: String(entree),
      methode: options?.method ?? 'GET',
      entetes: new Headers(options?.headers),
      corps: String(options?.body),
    };
    appels.push(appel);
    return await reponse(appel);
  };
  try {
    await f();
  } finally {
    globalThis.fetch = reel;
  }
  return appels;
}

it('brevo : POST sur l’API des e-mails transactionnels, la clé dans api-key', async () => {
  const appels = await avecFetch(
    () => Response.json({ messageId: '<202611061200.1@smtp-relay.mailin.fr>' }, { status: 201 }),
    async () => {
      const reponse = await brevo(CLE).envoyer(message);
      expect(reponse).toEqual({ messageId: '<202611061200.1@smtp-relay.mailin.fr>' });
    },
  );
  expect(appels.length).toEqual(1);
  expect(appels[0]?.url).toEqual('https://api.brevo.com/v3/smtp/email');
  expect(appels[0]?.methode).toEqual('POST');
  expect(appels[0]?.entetes.get('api-key')).toEqual(CLE);
  expect(appels[0]?.entetes.get('content-type')).toEqual('application/json');
  expect(JSON.parse(appels[0]?.corps ?? '')).toEqual(message);
  // La clé voyage dans l'en-tête, jamais dans le corps ni dans l'adresse.
  expect(!appels[0]?.corps.includes(CLE)).toBeTruthy();
  expect(!appels[0]?.url.includes(CLE)).toBeTruthy();
});

it('brevo : un refus lève une erreur qui porte le statut, ni le corps ni la clé', async () => {
  // Brevo cite parfois dans son message l'adresse refusée, voire un fragment de la requête.
  const corpsDeBrevo = {
    code: 'unauthorized',
    message: `Key not found: ${CLE} ; destinataire compta@client-demo.fr`,
  };
  for (const statut of [400, 401, 402, 403, 429, 500, 503]) {
    await avecFetch(
      () => Response.json(corpsDeBrevo, { status: statut }),
      async () => {
        const erreur = await rejete(() => brevo(CLE).envoyer(message), ErreurBrevo);
        expect(erreur).toBeInstanceOf(ErreurBrevo);
        expect(erreur.statut).toEqual(statut);
        // Tout ce que `traiter` pourrait journaliser de l'exception : nom, message, pile, propriétés.
        const visible = JSON.stringify({
          nom: erreur.name,
          message: erreur.message,
          pile: erreur.stack,
          proprietes: Object.fromEntries(Object.entries(erreur)),
        });
        expect(!visible.includes(CLE), 'la clé').toBeTruthy();
        expect(!visible.includes('Key not found'), 'le corps de la réponse').toBeTruthy();
        expect(
          !visible.includes('client-demo'),
          'le destinataire cité par la réponse',
        ).toBeTruthy();
        expect(visible.includes(String(statut))).toBeTruthy();
      },
    );
  }
});

it('brevo : pas de réponse (réseau coupé, délai dépassé) : issue inconnue, ni refus ni clé citée', async () => {
  const pannes: Record<string, () => Error> = {
    'réseau coupé': () => new TypeError(`error sending request: api-key ${CLE}`),
    'délai dépassé': () => new DOMException(`signal timed out ${CLE}`, 'TimeoutError'),
    'requête abandonnée': () => new DOMException('aborted', 'AbortError'),
  };
  for (const [cas, panne] of Object.entries(pannes)) {
    await avecFetch(
      () => {
        throw panne();
      },
      async () => {
        const erreur = await rejete(() => brevo(CLE).envoyer(message), EnvoiIncertain);
        expect(erreur).toBeInstanceOf(EnvoiIncertain);
        expect(!(erreur instanceof ErreurBrevo), cas).toBeTruthy();
        expect(
          !JSON.stringify({ message: erreur.message, pile: erreur.stack }).includes(CLE),
          cas,
        ).toBeTruthy();
        // La cause n'est pas conservée : elle pourrait citer ce que `fetch` a vu de la requête.
        expect(erreur.cause, cas).toEqual(undefined);
      },
    );
  }
});

it('brevo : la requête porte un délai, que l’abandon de la requête interrompt', async () => {
  let signal: AbortSignal | null | undefined;
  const reel = globalThis.fetch;
  globalThis.fetch = (_entree, options) => {
    signal = options?.signal;
    return Promise.resolve(Response.json({ messageId: 'x' }, { status: 201 }));
  };
  try {
    await brevo(CLE).envoyer(message);
  } finally {
    globalThis.fetch = reel;
  }
  expect(signal instanceof AbortSignal).toBeTruthy();
  expect(signal?.aborted).toEqual(false);
});

it('brevo : un succès sans identifiant lisible : issue inconnue, l’e-mail a pu partir', async () => {
  for (const reponse of [
    () => Response.json({}, { status: 201 }),
    () => Response.json({ messageId: 12 }, { status: 201 }),
    () => Response.json({ messageId: '' }, { status: 201 }),
    () => new Response('pas du JSON', { status: 201 }),
    () => new Response(null, { status: 204 }),
  ]) {
    await avecFetch(reponse, async () => {
      await rejete(() => brevo(CLE).envoyer(message), EnvoiIncertain);
    });
  }
});

it('simule : un identifiant simule-<uuid>, comme Brevo en rendrait un', async () => {
  const { messageId } = await simule().envoyer(message);
  expect(/^simule-[0-9a-f-]{36}$/.test(messageId), messageId).toBeTruthy();
  expect((await simule().envoyer(message)).messageId !== messageId).toBeTruthy();
});

it('simule : refuse ce que Brevo refuserait (message mal formé, domaine refus.test)', async () => {
  const mauvais: Record<string, MessageBrevo> = {
    'sans destinataire': { ...message, to: [] },
    'deux destinataires': { ...message, to: [{ email: 'a@b.fr' }, { email: 'c@d.fr' }] },
    'sans réponse': { ...message, replyTo: { email: '' } },
    'sans expéditeur': { ...message, sender: { name: 'x', email: '' } },
    'sans objet': { ...message, subject: '' },
    'objet sur deux lignes': { ...message, subject: 'a\r\nBcc: c@d.fr' },
    'sans pièce jointe': { ...message, attachment: [] },
    'pièce jointe qui n’est pas un PDF': {
      ...message,
      attachment: [{ name: 'f.pdf', content: btoa('MZ binaire') }],
    },
    'pièce jointe sans nom en .pdf': {
      ...message,
      attachment: [{ name: 'f.exe', content: btoa('%PDF-1.7\n') }],
    },
    'domaine refus.test': { ...message, to: [{ email: 'client@refus.test' }] },
  };
  for (const [cas, m] of Object.entries(mauvais)) {
    const erreur = await rejete(() => simule().envoyer(m), ErreurBrevo);
    expect(erreur.statut, cas).toEqual(400);
  }
});

it('simule : une adresse de incertain.test est sans réponse, issue inconnue', async () => {
  const erreur = await rejete(
    () => simule().envoyer({ ...message, to: [{ email: 'client@incertain.test' }] }),
    EnvoiIncertain,
  );
  expect(!(erreur instanceof ErreurBrevo)).toBeTruthy();
});

it('tracant : la trace est déposée avant l’envoi, et sans trace rien ne part', async () => {
  const ordre: string[] = [];
  const interne = {
    envoyer(m: MessageBrevo) {
      ordre.push(`envoi ${m.subject}`);
      return Promise.resolve({ messageId: 'id-1' });
    },
  };
  const deposer = (m: MessageBrevo) => {
    ordre.push(`trace ${m.subject}`);
    return Promise.resolve();
  };
  expect(await tracant(interne, deposer).envoyer(message)).toEqual({ messageId: 'id-1' });
  expect(ordre).toEqual(['trace Relance', 'envoi Relance']);

  // Une trace qui ne se dépose pas est une panne : le message n'est pas remis.
  ordre.length = 0;
  await rejete(
    () => tracant(interne, () => Promise.reject(new Error('Storage'))).envoyer(message),
    Error,
    'Storage',
  );
  expect(ordre).toEqual([]);

  // L'issue de l'expéditeur (un refus) traverse la trace, qui a été déposée.
  const refus = { envoyer: () => Promise.reject(new ErreurBrevo(400)) };
  await rejete(() => tracant(refus, deposer).envoyer(message), ErreurBrevo);
  expect(ordre).toEqual(['trace Relance']);
});

/** Le stockage n'est pas touché par ces tests : une trace déposée y lèverait. */
const stockageVide = {} as Stockage;

it('expediteurConfigure : la clé « simule » choisit le simulateur, une autre le vrai client', async () => {
  // Rien n'est envoyé ici : le simulateur dépose ses traces dans le stockage (tests de pile).
  expect(typeof expediteurConfigure({ brevoApiKey: 'simule' }, stockageVide).envoyer).toEqual(
    'function',
  );
  // La vraie clé, elle, vaut aussi en production.
  vi.stubEnv('NODE_ENV', 'production');
  try {
    const appels = await avecFetch(
      () => Response.json({ messageId: 'reel' }, { status: 201 }),
      async () => {
        expect(
          await expediteurConfigure({ brevoApiKey: CLE }, stockageVide).envoyer(message),
        ).toEqual({ messageId: 'reel' });
      },
    );
    expect(appels[0]?.entetes.get('api-key')).toEqual(CLE);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('expediteurConfigure : sans clé, la route ne part pas en simulation', () => {
  for (const valeur of ['', '  ']) {
    let erreur: unknown;
    try {
      expediteurConfigure({ brevoApiKey: valeur }, stockageVide);
    } catch (e) {
      erreur = e;
    }
    expect(erreur).toBeInstanceOf(Error);
    expect((erreur as Error).message.includes('BREVO_API_KEY')).toBeTruthy();
    expect(!(erreur instanceof ErreurBrevo)).toBeTruthy();
  }
});

it('expediteurConfigure : « simule » est refusé quand NODE_ENV vaut production', () => {
  vi.stubEnv('NODE_ENV', 'production');
  try {
    let erreur: unknown;
    try {
      expediteurConfigure({ brevoApiKey: 'simule' }, stockageVide);
    } catch (e) {
      erreur = e;
    }
    expect(erreur).toBeInstanceOf(Error);
    expect((erreur as Error).message.includes('simule')).toBeTruthy();
  } finally {
    vi.unstubAllEnvs();
  }
});
