import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { creerApp, type EnvServeur } from '../src/app.ts';
import { brevoEnvoyeur, mailpitEnvoyeur } from '../src/auth/courriels.ts';
import {
  type Auth,
  creerAuth,
  exigerSession,
  type FauxGoogle,
  fermerAuth,
} from '../src/auth/index.ts';
import { systeme } from '../src/db.ts';
import type { Stockage } from '../src/stockage.ts';
import {
  baseDeTest,
  configDeTest,
  courriels,
  creerUtilisateur,
  detruireBases,
  nombreDeCourriels,
  urlDe,
  validateurDeTest,
} from './aide.ts';

const ORIGINE = configDeTest.facturxOrigine;
const COOKIE_SESSION = '__Secure-facturx.session_token';

let sql: Sql;
let auth: Auth;
let app: Hono<EnvServeur>;

beforeAll(async () => {
  sql = await baseDeTest();
  const config = { ...configDeTest, databaseUrl: urlDe(sql) };
  auth = creerAuth(config, sql, mailpitEnvoyeur);
  app = creerApp({ config, sql, stockage: {} as Stockage, auth, validateur: validateurDeTest });
  // Une route de données type : la session exigée, l'utilisateur rendu.
  app.get('/serveur/essai/moi', exigerSession, (c) => c.json(c.get('utilisateur')));
});

const fetchReel = globalThis.fetch;

/** Les appels à Have I Been Pwned (`range` de pwnedpasswords.com). */
function appelsHibp(espion: { mock: { calls: unknown[][] } }): string[] {
  return espion.mock.calls.map((a) => String(a[0])).filter((u) => u.includes('pwnedpasswords'));
}

/** Un `fetch` qui répond à HIBP avec `reponse` et laisse passer le reste (Mailpit). */
function simulerHibp(reponse: () => Promise<Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((entree, init) => {
    if (String(entree).includes('pwnedpasswords')) return reponse();
    return fetchReel(entree, init);
  });
}

/** La ligne `SUFFIXE:n` que HIBP rendrait pour `motDePasse`. */
function ligneHibp(motDePasse: string): string {
  const empreinte = createHash('sha1').update(motDePasse).digest('hex').toUpperCase();
  return `${empreinte.slice(5)}:12345\r\n`;
}

// Par défaut (`sans-hibp.ts`), aucun mot de passe n'est fuité : les tests ne dépendent pas du réseau.
afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await fermerAuth(auth);
  await detruireBases();
});

// Chaque test a sa propre adresse IP : les limites de débit (3 connexions par 10 s et par adresse)
// ne se croisent pas d'un test à l'autre.
let compteurIp = 0;
function nouvelleIp(): string {
  compteurIp++;
  return `10.0.${Math.floor(compteurIp / 250)}.${(compteurIp % 250) + 1}`;
}

function adresse(prefixe: string): string {
  return `${prefixe}-${randomUUID().slice(0, 8)}@exemple.fr`;
}

async function appeler(
  chemin: string,
  {
    methode = 'POST',
    corps,
    cookie,
    ip,
  }: { methode?: string; corps?: unknown; cookie?: string; ip: string },
): Promise<Response> {
  const headers: Record<string, string> = { origin: ORIGINE, 'x-real-ip': ip };
  if (corps !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return app.request(chemin, {
    method: methode,
    headers,
    ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
  });
}

/** Les `Set-Cookie` d'une réponse, par nom. */
function setCookies(rep: Response): Map<string, string> {
  const m = new Map<string, string>();
  for (const ligne of rep.headers.getSetCookie()) m.set(ligne.split('=')[0] as string, ligne);
  return m;
}

/** L'en-tête `Cookie` que le navigateur renverrait après `rep` (les cookies non vides). */
function enTeteCookie(rep: Response): string {
  return rep.headers
    .getSetCookie()
    .map((ligne) => ligne.split(';')[0] as string)
    .filter((paire) => !paire.endsWith('='))
    .join('; ');
}

/** Les paramètres du lien vers le Studio d'un courriel : ils sont dans le fragment, jamais dans la requête. */
interface LienStudio {
  chemin: string;
  requete: string;
  param(nom: string): string | null;
}

function lien(texte: string): LienStudio {
  const trouve = texte.match(/http:\/\/localhost:3000\/(?:en\/)?studio\/[^\s"<>]*/);
  if (!trouve) throw new Error(`aucun lien vers le Studio dans :\n${texte}`);
  const url = new URL(trouve[0]);
  const fragment = new URLSearchParams(url.hash.slice(1));
  return { chemin: url.pathname, requete: url.search, param: (nom) => fragment.get(nom) };
}

async function inscrire(
  email: string,
  ip: string,
  motDePasse = 'motdepasse-1',
  langue?: unknown,
  requete = '',
) {
  return appeler(`/serveur/auth/sign-up/email${requete}`, {
    ip,
    corps: {
      email,
      password: motDePasse,
      name: '',
      cgu_version: '2026-11',
      ...(langue === undefined ? {} : { langue }),
    },
  });
}

async function connecter(email: string, motDePasse: string, ip: string) {
  return appeler('/serveur/auth/sign-in/email', { ip, corps: { email, password: motDePasse } });
}

/** Inscrit et confirme un compte, puis le connecte : l'en-tête `Cookie` de sa session. */
async function compteConnecte(
  email: string,
  ip: string,
  motDePasse = 'motdepasse-1',
  langue?: 'fr' | 'en',
) {
  expect((await inscrire(email, ip, motDePasse, langue)).status).toBe(200);
  const [c] = await courriels(email);
  const jeton = lien(c?.texte ?? '').param('jeton');
  const conf = await appeler('/serveur/auth/verifier', { ip, corps: { jeton } });
  expect(conf.status).toBe(200);
  const rep = await connecter(email, motDePasse, ip);
  expect(rep.status).toBe(200);
  return enTeteCookie(rep);
}

async function utilisateur(email: string) {
  const lignes = await systeme(
    sql,
    (q) =>
      q`select id, email, email_verifie, cgu_version, langue from utilisateurs where email = ${email}`,
  );
  return lignes[0];
}

/** Un compte repris de Supabase : son empreinte bcrypt, telle que `auth.users` la tenait. */
async function compteMigre(email: string, motDePasse: string): Promise<string> {
  const id = await creerUtilisateur(sql, email, { confirme: true });
  const empreinte = bcrypt.hashSync(motDePasse, 4);
  await systeme(
    sql,
    (q) => q`insert into comptes_auth (utilisateur_id, compte_id, fournisseur, mot_de_passe)
             values (${id}, ${id}, 'credential', ${empreinte})`,
  );
  return id;
}

async function empreinte(id: string): Promise<string> {
  const [l] = await systeme(
    sql,
    (q) => q`select mot_de_passe from comptes_auth where utilisateur_id = ${id}`,
  );
  return l?.mot_de_passe as string;
}

describe('inscription', () => {
  it('FACTURX_INSCRIPTIONS fermé : 403 INSCRIPTIONS_FERMEES, ni compte ni courriel ; la connexion reste', async () => {
    const config = { ...configDeTest, databaseUrl: urlDe(sql), facturxInscriptions: false };
    const fermee = creerAuth(config, sql, mailpitEnvoyeur);
    const appFermee = creerApp({
      config,
      sql,
      stockage: {} as Stockage,
      auth: fermee,
      validateur: validateurDeTest,
    });
    try {
      const ip = nouvelleIp();
      const email = adresse('fermee');
      const rep = await appFermee.request('/serveur/auth/sign-up/email', {
        method: 'POST',
        headers: { origin: ORIGINE, 'x-real-ip': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'motdepasse-1', name: '', cgu_version: '2026-11' }),
      });
      expect(rep.status).toBe(403);
      expect(((await rep.json()) as { code: string }).code).toBe('INSCRIPTIONS_FERMEES');
      expect(await utilisateur(email)).toBeUndefined();
      expect(await nombreDeCourriels(email)).toBe(0);

      // Un compte existant (repris de Supabase) se connecte toujours.
      const migre = adresse('fermee-migre');
      await compteMigre(migre, 'secret');
      const connexion = await appFermee.request('/serveur/auth/sign-in/email', {
        method: 'POST',
        headers: { origin: ORIGINE, 'x-real-ip': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ email: migre, password: 'secret' }),
      });
      expect(connexion.status).toBe(200);
    } finally {
      await fermerAuth(fermee);
    }
  });

  it('inscription sans CGU refusée', async () => {
    const ip = nouvelleIp();
    const email = adresse('sans-cgu');
    const sans = await appeler('/serveur/auth/sign-up/email', {
      ip,
      corps: { email, password: 'motdepasse-1', name: '' },
    });
    expect(sans.status).toBe(400);
    const mauvaise = await appeler('/serveur/auth/sign-up/email', {
      ip,
      corps: { email, password: 'motdepasse-1', name: '', cgu_version: 'oui' },
    });
    expect(mauvaise.status).toBe(400);
    expect(await utilisateur(email)).toBeUndefined();
    expect(await nombreDeCourriels(email)).toBe(0);
  });

  it('inscription, lien reçu, confirmation, connexion', async () => {
    const ip = nouvelleIp();
    const email = adresse('inscription');
    const rep = await inscrire(email, ip);
    expect(rep.status).toBe(200);
    // Pas de session avant la confirmation.
    expect(setCookies(rep).has(COOKIE_SESSION)).toBe(false);
    const u = await utilisateur(email);
    expect(u?.email_verifie).toBe(false);
    expect(u?.cgu_version).toBe('2026-11');
    // Le déclencheur d'inscription a créé l'entreprise du compte.
    const membres = await systeme(sql, (q) => q`select 1 from membres where user_id = ${u?.id}`);
    expect(membres).toHaveLength(1);

    // Connexion refusée tant que l'adresse n'est pas confirmée.
    expect((await connecter(email, 'motdepasse-1', ip)).status).toBe(403);

    const [c] = await courriels(email);
    expect(c?.objet).toMatch(/Confirmez/);
    const url = lien(c?.texte ?? '');
    expect(url.chemin).toBe('/studio/');
    // Le jeton n'est jamais dans la requête : elle arrive dans les journaux d'accès du site.
    expect(url.requete).toBe('');
    expect(url.param('langue')).toBe('fr');
    expect(url.param('action')).toBe('confirmer');
    expect(c?.html).toContain(url.param('jeton'));

    const conf = await appeler('/serveur/auth/verifier', {
      ip,
      corps: { jeton: url.param('jeton') },
    });
    expect(conf.status).toBe(200);
    expect((await utilisateur(email))?.email_verifie).toBe(true);

    const connexion = await connecter(email, 'motdepasse-1', ip);
    expect(connexion.status).toBe(200);
    const poses = setCookies(connexion);
    const session = poses.get(COOKIE_SESSION) ?? '';
    expect(session).toMatch(/; HttpOnly/);
    expect(session).toMatch(/; Secure/);
    expect(session).toMatch(/; SameSite=Strict/);
    expect(session).toMatch(/; Path=\//);
    expect(session).not.toMatch(/Domain=/i);
    const temoin = poses.get('facturx_connecte') ?? '';
    expect(temoin).toMatch(/^facturx_connecte=1;/);
    expect(temoin).toMatch(/; Path=\//);
    expect(temoin).toMatch(/; Secure/);
    expect(temoin).toMatch(/; SameSite=Strict/);
    expect(temoin).not.toMatch(/HttpOnly/);
    expect(temoin).not.toMatch(/Domain=/i);

    // Le jeton de session ne figure que dans le cookie, jamais dans un corps lisible par la page.
    const jeton = decodeURIComponent(session.split(';')[0]?.split('=')[1] ?? '').split('.')[0];
    expect(jeton).not.toBe('');
    const corpsConnexion = (await connexion.json()) as Record<string, unknown>;
    expect(corpsConnexion.user).toBeDefined();
    expect(JSON.stringify(corpsConnexion)).not.toContain(jeton);
    const lue = await appeler('/serveur/auth/get-session', {
      methode: 'GET',
      ip,
      cookie: enTeteCookie(connexion),
    });
    const corpsSession = (await lue.json()) as { session: { id: string } };
    expect(corpsSession.session.id).toBeDefined();
    expect(JSON.stringify(corpsSession)).not.toContain(jeton);

    const moi = await appeler('/serveur/essai/moi', {
      methode: 'GET',
      ip,
      cookie: enTeteCookie(connexion),
    });
    expect(moi.status).toBe(200);
    expect(await moi.json()).toEqual({ userId: u?.id, email, confirme: true, langue: null });
  });

  it('POST /verifier : un jeton invalide ou absent est refusé, sans jeton dans l\u2019adresse', async () => {
    const ip = nouvelleIp();
    const mauvais = await appeler('/serveur/auth/verifier', {
      ip,
      corps: { jeton: 'pas-un-jeton' },
    });
    expect(mauvais.status).toBeGreaterThanOrEqual(400);
    expect(mauvais.status).toBeLessThan(500);
    expect(await mauvais.json()).toMatchObject({ code: expect.any(String) });
    const absent = await appeler('/serveur/auth/verifier', { ip, corps: {} });
    expect(absent.status).toBe(400);
    expect(await absent.json()).toMatchObject({ code: 'CORPS' });
    // Sans en-tête Origin, la route est refusée comme toute requête POST.
    const sansOrigine = await app.request('/serveur/auth/verifier', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': ip },
      body: JSON.stringify({ jeton: 'x' }),
    });
    expect(sansOrigine.status).toBe(403);
  });

  it('GET verify-email et reset-password/<jeton> : 404, le jeton reste valable', async () => {
    const ip = nouvelleIp();
    const email = adresse('get-jeton');
    expect((await inscrire(email, ip)).status).toBe(200);
    const [c] = await courriels(email);
    const jeton = lien(c?.texte ?? '').param('jeton') as string;
    for (const chemin of [
      `/serveur/auth/verify-email?token=${jeton}`,
      `/serveur/auth/reset-password/${jeton}?callbackURL=/studio/`,
      `/serveur/auth/verify-email/?token=${jeton}`,
      `/serveur/auth/Verify-Email?token=${jeton}`,
      `/serveur/auth/reset-password?token=${jeton}`,
    ]) {
      const rep = await appeler(chemin, { methode: 'GET', ip });
      expect(rep.status).toBe(404);
      expect(await rep.json()).toMatchObject({ code: 'INTROUVABLE' });
      expect(rep.headers.getSetCookie()).toEqual([]);
    }
    expect((await utilisateur(email))?.email_verifie).toBe(false);
    // Le même jeton, posté comme le fait le Studio, confirme toujours l'adresse.
    const conf = await appeler('/serveur/auth/verifier', { ip, corps: { jeton } });
    expect(conf.status).toBe(200);
    expect((await utilisateur(email))?.email_verifie).toBe(true);
  });

  it('le courriel suit la langue du compte, donnée à l’inscription : en anglais, lien vers /en/studio/', async () => {
    const ip = nouvelleIp();
    const email = adresse('anglais');
    // Le paramètre `langue` de la demande ne compte plus : c'est celle du compte.
    expect((await inscrire(email, ip, 'motdepasse-1', 'en', '?langue=fr')).status).toBe(200);
    expect((await utilisateur(email))?.langue).toBe('en');
    const [c] = await courriels(email);
    expect(c?.objet).toBe('Confirm your email address');
    expect(c?.html).toContain('<html lang="en">');
    expect(c?.html).toContain(email);
    const url = lien(c?.texte ?? '');
    expect(url.chemin).toBe('/en/studio/');
    expect(url.param('langue')).toBe('en');
  });

  it('un compte sans langue reçoit ses courriels en français, dans le cadre de facturx (D76)', async () => {
    const ip = nouvelleIp();
    const email = adresse('sans-langue');
    expect((await inscrire(email, ip, 'motdepasse-1', undefined, '?langue=en')).status).toBe(200);
    expect((await utilisateur(email))?.langue).toBeNull();
    const [c] = await courriels(email);
    expect(c?.objet).toBe('Confirmez votre adresse e-mail');
    expect(c?.html).toContain('<html lang="fr">');
    expect(c?.html).toContain('Confirmer mon adresse');
    expect(c?.html).toContain('facturx · facturxsdk.com');
    // Le lien sous le bouton et en clair, échappé dans le HTML ; brut dans le texte.
    const url = lien(c?.texte ?? '');
    expect(url.chemin).toBe('/studio/');
    expect(c?.html).toContain(`jeton=${url.param('jeton')}`);
  });

  it('une langue autre que fr ou en est refusée à l’inscription (400 LANGUE), sans compte', async () => {
    for (const langue of ['de', 42, null, { a: 1 }]) {
      const email = adresse('langue-refusee');
      const rep = await inscrire(email, nouvelleIp(), 'motdepasse-1', langue);
      expect(rep.status, String(langue)).toBe(400);
      expect(await rep.json()).toMatchObject({ code: 'LANGUE' });
      expect(await utilisateur(email)).toBeUndefined();
    }
  });

  it('mot de passe de 7 caractères refusé à l’inscription', async () => {
    const ip = nouvelleIp();
    const email = adresse('court');
    const rep = await inscrire(email, ip, 'abcdefg');
    expect(rep.status).toBe(400);
    expect(((await rep.json()) as { code: string }).code).toBe('PASSWORD_TOO_SHORT');
    expect(await utilisateur(email)).toBeUndefined();
  });

  it('la version des CGU ne se change pas après l’inscription', async () => {
    const ip = nouvelleIp();
    const email = adresse('cgu-figee');
    const cookie = await compteConnecte(email, ip);
    const rep = await appeler('/serveur/auth/update-user', {
      ip,
      cookie,
      corps: { cgu_version: '2027-01' },
    });
    expect(rep.status).toBe(400);
    expect((await utilisateur(email))?.cgu_version).toBe('2026-11');
  });
});

describe('la langue du compte (D76)', () => {
  it('update-user la change, la session la rend, et les courriels suivants la suivent', async () => {
    const ip = nouvelleIp();
    const email = adresse('change-langue');
    const cookie = await compteConnecte(email, ip);
    expect((await utilisateur(email))?.langue).toBeNull();

    const rep = await appeler('/serveur/auth/update-user', { ip, cookie, corps: { langue: 'en' } });
    expect(rep.status).toBe(200);
    expect((await utilisateur(email))?.langue).toBe('en');
    const moi = await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie });
    expect(await moi.json()).toMatchObject({ langue: 'en' });

    // La réinitialisation, demandée d'une page française, part dans la langue du compte.
    const demande = await appeler('/serveur/auth/request-password-reset?langue=fr', {
      ip: nouvelleIp(),
      corps: { email },
    });
    expect(demande.status).toBe(200);
    const recus = await courriels(email, 2);
    expect(recus[1]?.objet).toBe('Reset your password');
    expect(lien(recus[1]?.texte ?? '').chemin).toBe('/en/studio/');
  });

  it('update-user refuse une autre langue (400 LANGUE) et garde la sienne', async () => {
    const ip = nouvelleIp();
    const email = adresse('langue-invalide');
    const cookie = await compteConnecte(email, ip, 'motdepasse-1', 'fr');
    for (const langue of ['EN', '', 7, null]) {
      const rep = await appeler('/serveur/auth/update-user', { ip, cookie, corps: { langue } });
      expect(rep.status, String(langue)).toBe(400);
      expect(await rep.json()).toMatchObject({ code: 'LANGUE' });
    }
    expect((await utilisateur(email))?.langue).toBe('fr');
  });
});

describe('comptes migrés', () => {
  it('compte migré, mot de passe de 6 caractères', async () => {
    const ip = nouvelleIp();
    const email = adresse('migre');
    const id = await compteMigre(email, 'abcdef');
    expect(await empreinte(id)).toMatch(/^\$2/);

    expect((await connecter(email, 'abcdefg', ip)).status).toBe(401);
    expect(await empreinte(id)).toMatch(/^\$2/);

    const rep = await connecter(email, 'abcdef', ip);
    expect(rep.status).toBe(200);
    expect(setCookies(rep).has(COOKIE_SESSION)).toBe(true);
    const nouvelle = await empreinte(id);
    expect(nouvelle).not.toMatch(/^\$2/);

    // L'empreinte scrypt reconnaît le même mot de passe.
    expect((await connecter(email, 'abcdef', nouvelleIp())).status).toBe(200);
    expect(await empreinte(id)).toBe(nouvelle);
  });

  it('adresse en majuscules', async () => {
    const ip = nouvelleIp();
    const email = adresse('marie');
    await compteMigre(email, 'motdepasse-1');
    const majuscules = email.replace('marie', 'Marie').replace('exemple.fr', 'Exemple.fr');
    expect(majuscules).not.toBe(email);
    expect((await connecter(majuscules, 'motdepasse-1', ip)).status).toBe(200);

    // Une inscription en majuscules range l'adresse en minuscules.
    const autre = adresse('jean');
    const rep = await inscrire(autre.toUpperCase(), nouvelleIp());
    expect(rep.status).toBe(200);
    expect((await utilisateur(autre))?.email).toBe(autre);
  });
});

describe('mots de passe', () => {
  it('inscription : 9 caractères refusés, 10 acceptés', async () => {
    const court = adresse('court');
    const refus = await inscrire(court, nouvelleIp(), 'abcdefghi');
    expect(refus.status).toBe(400);
    expect(await utilisateur(court)).toBeUndefined();
    const dix = adresse('dix');
    expect((await inscrire(dix, nouvelleIp(), 'abcdefghij')).status).toBe(200);
    expect((await utilisateur(dix))?.email).toBe(dix);
  });

  it('inscription : mot de passe fuité refusé (400 MOT_DE_PASSE_FUITE)', async () => {
    simulerHibp(async () => new Response(ligneHibp('motdepasse-fuite')));
    const email = adresse('fuite');
    const rep = await inscrire(email, nouvelleIp(), 'motdepasse-fuite');
    expect(rep.status).toBe(400);
    const corps = (await rep.json()) as { code: string; message: string };
    expect(corps.code).toBe('MOT_DE_PASSE_FUITE');
    expect(corps.message).toBe(
      'Ce mot de passe figure dans une fuite de données connue : choisissez-en un autre.',
    );
    expect(await utilisateur(email)).toBeUndefined();
    expect(await nombreDeCourriels(email)).toBe(0);
  });

  it('inscription : HIBP injoignable ne bloque pas', async () => {
    simulerHibp(async () => {
      throw new TypeError('réseau coupé');
    });
    const email = adresse('hibp-coupe');
    expect((await inscrire(email, nouvelleIp(), 'motdepasse-fuite')).status).toBe(200);
    expect((await utilisateur(email))?.email).toBe(email);
  });

  it('inscription : HIBP en erreur 503 ne bloque pas', async () => {
    simulerHibp(async () => new Response('indisponible', { status: 503 }));
    const email = adresse('hibp-503');
    expect((await inscrire(email, nouvelleIp(), 'motdepasse-fuite')).status).toBe(200);
  });

  it('réinitialisation et changement : mot de passe fuité refusé', async () => {
    const ip = nouvelleIp();
    const email = adresse('fuite-maj');
    const cookie = await compteConnecte(email, ip);

    simulerHibp(async () => new Response(ligneHibp('motdepasse-fuite')));
    const changement = await appeler('/serveur/auth/change-password', {
      ip,
      cookie,
      corps: { currentPassword: 'motdepasse-1', newPassword: 'motdepasse-fuite' },
    });
    expect(changement.status).toBe(400);
    expect(((await changement.json()) as { code: string }).code).toBe('MOT_DE_PASSE_FUITE');
    // L'ancien mot de passe sert encore.
    expect((await connecter(email, 'motdepasse-1', nouvelleIp())).status).toBe(200);

    expect(
      (await appeler('/serveur/auth/request-password-reset', { ip, corps: { email } })).status,
    ).toBe(200);
    const courrielsRecus = await courriels(email);
    const jeton = lien(courrielsRecus.at(-1)?.texte ?? '').param('jeton');
    const reinit = await appeler('/serveur/auth/reset-password', {
      ip,
      corps: { token: jeton, newPassword: 'motdepasse-fuite' },
    });
    expect(reinit.status).toBe(400);
    expect(((await reinit.json()) as { code: string }).code).toBe('MOT_DE_PASSE_FUITE');
    // Le jeton n'a pas été consommé : un autre mot de passe passe.
    const bon = await appeler('/serveur/auth/reset-password', {
      ip,
      corps: { token: jeton, newPassword: 'un-autre-mdp-1' },
    });
    expect(bon.status).toBe(200);
  });

  it('connexion : un mot de passe court repris de Supabase passe, sans appel à HIBP', async () => {
    const email = adresse('migre-court');
    await compteMigre(email, 'secret');
    const espion = simulerHibp(async () => new Response(ligneHibp('secret')));
    const rep = await connecter(email, 'secret', nouvelleIp());
    expect(rep.status).toBe(200);
    expect(appelsHibp(espion)).toEqual([]);
  });

  it('inscription : site_web rempli → 200 comme une inscription, aucun utilisateur, aucun courriel', async () => {
    const email = adresse('robot');
    const rep = await appeler('/serveur/auth/sign-up/email', {
      ip: nouvelleIp(),
      corps: {
        email,
        password: 'motdepasse-1',
        name: '',
        cgu_version: '2026-11',
        site_web: 'http://spam.example',
      },
    });
    expect(rep.status).toBe(200);
    const corps = (await rep.json()) as { token: unknown; user: { email: string } };
    expect(corps.token).toBeNull();
    expect(corps.user.email).toBe(email);
    expect(setCookies(rep).has(COOKIE_SESSION)).toBe(false);
    expect(await utilisateur(email)).toBeUndefined();
    const [decompte] = await systeme(
      sql,
      (q) => q`select count(*)::int as n from utilisateurs where email = ${email}`,
    );
    expect(decompte?.n).toBe(0);
    expect(await nombreDeCourriels(email)).toBe(0);
  });

  it('inscription : site_web vide est retiré du corps, l’inscription aboutit', async () => {
    const email = adresse('humain');
    const rep = await appeler('/serveur/auth/sign-up/email', {
      ip: nouvelleIp(),
      corps: { email, password: 'motdepasse-1', name: '', cgu_version: '2026-11', site_web: '' },
    });
    expect(rep.status).toBe(200);
    expect((await utilisateur(email))?.email).toBe(email);
    expect(await nombreDeCourriels(email)).toBe(1);
  });
});

describe('réinitialisation', () => {
  it('réinitialisation', async () => {
    const ip = nouvelleIp();
    const email = adresse('oubli');
    await compteMigre(email, 'ancien-mdp');

    const demande = await appeler('/serveur/auth/request-password-reset', {
      ip,
      corps: { email },
    });
    expect(demande.status).toBe(200);
    const [c] = await courriels(email);
    expect(c?.objet).toMatch(/mot de passe/i);
    const url = lien(c?.texte ?? '');
    expect(url.param('action')).toBe('reinitialiser');
    const jeton = url.param('jeton');

    const court = await appeler('/serveur/auth/reset-password', {
      ip,
      corps: { token: jeton, newPassword: 'abcdefghi' },
    });
    expect(court.status).toBe(400);

    const rep = await appeler('/serveur/auth/reset-password', {
      ip,
      corps: { token: jeton, newPassword: 'nouveau-mdp-1' },
    });
    expect(rep.status).toBe(200);
    expect((await connecter(email, 'ancien-mdp', nouvelleIp())).status).toBe(401);
    expect((await connecter(email, 'nouveau-mdp-1', nouvelleIp())).status).toBe(200);

    // Le jeton ne sert qu'une fois.
    const encore = await appeler('/serveur/auth/reset-password', {
      ip: nouvelleIp(),
      corps: { token: jeton, newPassword: 'troisieme-mdp-1' },
    });
    expect(encore.status).toBe(400);
  });
});

describe('changement d’adresse', () => {
  it('changement d’adresse : rien ne change avant les deux confirmations', async () => {
    const ip = nouvelleIp();
    const ancienne = adresse('ancienne');
    const nouvelle = adresse('nouvelle');
    const cookie = await compteConnecte(ancienne, ip, 'motdepasse-1', 'en');
    const id = (await utilisateur(ancienne))?.id;

    const demande = await appeler('/serveur/auth/change-email', {
      ip,
      cookie,
      corps: { newEmail: nouvelle.toUpperCase() },
    });
    expect(demande.status).toBe(200);

    // 1. L'ancienne adresse reçoit la demande de confirmation ; rien n'a changé.
    const recus = await courriels(ancienne, 2);
    const premier = recus[1];
    // Dans la langue du compte, citant les deux adresses.
    expect(premier?.objet).toBe('Confirm your email change');
    expect(premier?.texte).toContain(ancienne);
    expect(premier?.texte).toContain(nouvelle);
    expect(lien(premier?.texte ?? '').chemin).toBe('/en/studio/');
    const url1 = lien(premier?.texte ?? '');
    expect(url1.param('action')).toBe('changer-adresse');
    expect(await nombreDeCourriels(nouvelle)).toBe(0);
    expect((await utilisateur(ancienne))?.id).toBe(id);

    // 2. L'ancienne confirme : la nouvelle reçoit son lien ; rien n'a changé.
    const conf1 = await appeler('/serveur/auth/verifier', {
      ip,
      cookie,
      corps: { jeton: url1.param('jeton') },
    });
    expect(conf1.status).toBe(200);
    expect((await utilisateur(ancienne))?.id).toBe(id);
    expect(await utilisateur(nouvelle)).toBeUndefined();
    const [second] = await courriels(nouvelle);
    expect(second?.objet).toBe('Confirm your email change');
    expect(second?.texte).toContain(ancienne);
    expect(second?.texte).toContain(nouvelle);
    const url2 = lien(second?.texte ?? '');
    expect(url2.chemin).toBe('/en/studio/');
    expect(url2.param('action')).toBe('confirmer-adresse');

    // 3. La nouvelle confirme : l'adresse change, en minuscules, toujours confirmée.
    const conf2 = await appeler('/serveur/auth/verifier', {
      ip,
      corps: { jeton: url2.param('jeton') },
    });
    expect(conf2.status).toBe(200);
    expect(await utilisateur(ancienne)).toBeUndefined();
    const apres = await utilisateur(nouvelle);
    expect(apres?.id).toBe(id);
    expect(apres?.email_verifie).toBe(true);
  });
});

describe('sessions', () => {
  it('une session dure 60 jours, le témoin aussi, et se prolonge au plus une fois par jour', async () => {
    const SOIXANTE_JOURS = 60 * 24 * 60 * 60;
    const ip = nouvelleIp();
    const email = adresse('duree');
    expect((await inscrire(email, ip)).status).toBe(200);
    const [c] = await courriels(email);
    const jeton = lien(c?.texte ?? '').param('jeton');
    expect((await appeler('/serveur/auth/verifier', { ip, corps: { jeton } })).status).toBe(200);
    const rep = await connecter(email, 'motdepasse-1', ip);
    expect(rep.status).toBe(200);
    const poses = setCookies(rep);
    expect(poses.get(COOKIE_SESSION)).toMatch(new RegExp(`; Max-Age=${SOIXANTE_JOURS}(;|$)`));
    expect(poses.get('facturx_connecte')).toMatch(new RegExp(`; Max-Age=${SOIXANTE_JOURS}(;|$)`));

    const id = (await utilisateur(email))?.id;
    const [s] = await systeme(
      sql,
      (q) => q`select extract(epoch from expire_le - now())::int as reste
               from sessions where utilisateur_id = ${id}`,
    );
    expect(Math.abs(Number(s?.reste) - SOIXANTE_JOURS)).toBeLessThan(120);

    // Moins d'un jour d'âge : la session n'est pas prolongée (updateAge, un jour).
    const cookie = enTeteCookie(rep);
    await systeme(
      sql,
      (q) => q`update sessions set expire_le = now() + interval '59 days 12 hours'
               where utilisateur_id = ${id}`,
    );
    const jeune = await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie });
    expect(jeune.status).toBe(200);
    expect(setCookies(jeune).has(COOKIE_SESSION)).toBe(false);

    // Plus d'un jour d'âge : prolongée à 60 jours.
    await systeme(
      sql,
      (q) => q`update sessions set expire_le = now() + interval '58 days'
               where utilisateur_id = ${id}`,
    );
    const vieille = await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie });
    expect(vieille.status).toBe(200);
    expect(setCookies(vieille).get(COOKIE_SESSION)).toMatch(
      new RegExp(`; Max-Age=${SOIXANTE_JOURS}(;|$)`),
    );
  });

  it('les routes de Better Auth dont le Studio ne se sert pas répondent 404, même connecté', async () => {
    const ip = nouvelleIp();
    const cookie = await compteConnecte(adresse('routes'), ip);
    // `list-sessions` rendrait au script de la page les jetons de session des autres appareils.
    const liste = await appeler('/serveur/auth/list-sessions', { methode: 'GET', ip, cookie });
    expect(liste.status).toBe(404);
    expect(await liste.text()).not.toMatch(/token/i);
    for (const [methode, chemin] of [
      ['GET', 'list-accounts'],
      ['POST', 'revoke-session'],
      ['POST', 'revoke-sessions'],
      ['POST', 'revoke-other-sessions'],
      ['POST', 'link-social'],
      ['POST', 'unlink-account'],
      ['POST', 'get-access-token'],
      ['POST', 'refresh-token'],
      ['GET', 'account-info'],
      ['POST', 'delete-user'],
      ['GET', 'delete-user/callback'],
      ['POST', 'update-session'],
      ['POST', 'verify-password'],
      ['GET', 'ok'],
      ['GET', 'error'],
    ] as const) {
      const rep = await appeler(`/serveur/auth/${chemin}`, {
        methode,
        ip,
        cookie,
        ...(methode === 'POST' ? { corps: {} } : {}),
      });
      expect(`${chemin} ${rep.status}`).toBe(`${chemin} 404`);
    }
    // Celles dont il se sert répondent toujours.
    const session = await appeler('/serveur/auth/get-session', { methode: 'GET', ip, cookie });
    expect(session.status).toBe(200);
  });

  it('déconnexion efface les deux cookies', async () => {
    const ip = nouvelleIp();
    const cookie = await compteConnecte(adresse('sortie'), ip);
    const rep = await appeler('/serveur/auth/sign-out', { ip, cookie, corps: {} });
    expect(rep.status).toBe(200);
    const poses = setCookies(rep);
    expect(poses.get(COOKIE_SESSION)).toMatch(/Max-Age=0/);
    expect(poses.get('facturx_connecte')).toMatch(/^facturx_connecte=;.*Max-Age=0/);
    expect(poses.get('facturx_connecte')).toMatch(/; Path=\//);
    const moi = await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie });
    expect(moi.status).toBe(401);
  });

  it('session expirée : 401 SESSION', async () => {
    const ip = nouvelleIp();
    const email = adresse('expiree');
    const cookie = await compteConnecte(email, ip);
    expect((await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie })).status).toBe(200);

    const id = (await utilisateur(email))?.id;
    await systeme(
      sql,
      (q) => q`update sessions set expire_le = now() - interval '1 minute'
               where utilisateur_id = ${id}`,
    );
    const rep = await appeler('/serveur/essai/moi', { methode: 'GET', ip, cookie });
    expect(rep.status).toBe(401);
    // Le cookie témoin s'efface avec la session.
    expect(setCookies(rep).get('facturx_connecte')).toMatch(/Max-Age=0/);
    const corps = (await rep.json()) as { code: string; message: string };
    expect(corps.code).toBe('SESSION');
    expect(corps.message).not.toBe('');

    const sans = await appeler('/serveur/essai/moi', { methode: 'GET', ip });
    expect(sans.status).toBe(401);
    expect(((await sans.json()) as { code: string }).code).toBe('SESSION');
  });

  it('les limites de débit sont tenues en base', async () => {
    const ip = nouvelleIp();
    const email = adresse('debit');
    const statuts: number[] = [];
    for (let i = 0; i < 4; i++) statuts.push((await connecter(email, 'motdepasse-1', ip)).status);
    expect(statuts).toEqual([401, 401, 401, 429]);
    const lignes = await systeme(
      sql,
      (q) => q`select compte from limites_debit where cle like ${`${ip}|%`}`,
    );
    expect(lignes).toHaveLength(1);

    // La clé est l'adresse que le proxy pose dans `X-Real-Ip` (Traefik l'écrase : docs/compte.md,
    // « Coolify ») ; un `X-Forwarded-For` choisi par le client n'y change rien. Ici le client
    // bloqué ajoute une autre adresse en `X-Forwarded-For` : il reste bloqué.
    const forge = await app.request('/serveur/auth/sign-in/email', {
      method: 'POST',
      headers: {
        origin: ORIGINE,
        'content-type': 'application/json',
        'x-real-ip': ip,
        'x-forwarded-for': nouvelleIp(),
      },
      body: JSON.stringify({ email, password: 'motdepasse-1' }),
    });
    expect(forge.status).toBe(429);

    // Une autre adresse en `X-Real-Ip` (un autre client, vu du proxy) a son propre compteur.
    const reelle = nouvelleIp();
    const rep = await app.request('/serveur/auth/sign-in/email', {
      method: 'POST',
      headers: {
        origin: ORIGINE,
        'content-type': 'application/json',
        'x-real-ip': reelle,
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ email, password: 'motdepasse-1' }),
    });
    expect(rep.status).toBe(401);
    const parReelle = await systeme(
      sql,
      (q) => q`select 1 from limites_debit where cle like ${`${reelle}|%`}`,
    );
    expect(parReelle).toHaveLength(1);
  });
});

describe('brevoEnvoyeur', () => {
  const message = { a: 'marie@exemple.fr', objet: 'Objet', html: '<p>x</p>', texte: 'x' };

  it('envoie par l’API transactionnelle depuis COMPTE_EXPEDITEUR, la clé en en-tête', async () => {
    const appel = vi.fn(async () => new Response('{"messageId":"m"}', { status: 201 }));
    vi.stubGlobal('fetch', appel);
    try {
      await brevoEnvoyeur(configDeTest)(message);
    } finally {
      vi.unstubAllGlobals();
    }
    const [url, init] = appel.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((init.headers as Record<string, string>)['api-key']).toBe(configDeTest.brevoApiKey);
    expect(JSON.parse(init.body as string)).toEqual({
      sender: { email: configDeTest.compteExpediteur, name: 'facturx' },
      to: [{ email: 'marie@exemple.fr' }],
      subject: 'Objet',
      htmlContent: '<p>x</p>',
      textContent: 'x',
    });
  });

  it('un refus lève sans citer la réponse ni la clé', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('marie@exemple.fr refusée', { status: 400 })),
    );
    try {
      const e = await brevoEnvoyeur(configDeTest)(message).catch((x: Error) => x);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toContain('400');
      expect((e as Error).message).not.toContain('marie');
      expect((e as Error).message).not.toContain(configDeTest.brevoApiKey);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Google : configuration', () => {
  const corpsSocial = {
    provider: 'google',
    callbackURL: '/studio/',
    requestSignUp: true,
    additionalData: { cgu_version: '2026-12' },
  };

  it('sans Google : POST /serveur/auth/sign-in/social → 404', async () => {
    const { google: _, ...sansLaCle } = configDeTest;
    const config = { ...sansLaCle, databaseUrl: urlDe(sql) };
    const sansGoogle = creerAuth(config, sql, mailpitEnvoyeur);
    const appSans = creerApp({
      config,
      sql,
      stockage: {} as Stockage,
      auth: sansGoogle,
      validateur: validateurDeTest,
    });
    try {
      const rep = await appSans.request('/serveur/auth/sign-in/social', {
        method: 'POST',
        headers: { origin: ORIGINE, 'x-real-ip': nouvelleIp(), 'content-type': 'application/json' },
        body: JSON.stringify(corpsSocial),
      });
      expect(rep.status).toBe(404);
    } finally {
      await fermerAuth(sansGoogle);
    }
  });

  it('avec Google : sign-in/social rend l’adresse de Google, et pose facturx.state en Lax', async () => {
    const rep = await appeler('/serveur/auth/sign-in/social', {
      ip: nouvelleIp(),
      corps: corpsSocial,
    });
    expect(rep.status).toBe(200);
    const corps = (await rep.json()) as { url: string; redirect: boolean };
    expect(corps.url.startsWith('https://accounts.google.com/')).toBe(true);
    const adresseGoogle = new URL(corps.url);
    expect(adresseGoogle.searchParams.get('redirect_uri')).toBe(
      `${ORIGINE}/serveur/auth/callback/google`,
    );
    // Ni nom ni photo : la portée est `openid email`, sans `profile`.
    expect(adresseGoogle.searchParams.get('scope')?.split(' ').sort()).toEqual(['email', 'openid']);
    expect(setCookies(rep).get('__Secure-facturx.state')).toMatch(/SameSite=Lax/i);
  });

  it('sign-in/social : un autre fournisseur que google → 400 ou 404', async () => {
    const rep = await appeler('/serveur/auth/sign-in/social', {
      ip: nouvelleIp(),
      corps: { ...corpsSocial, provider: 'github' },
    });
    expect([400, 404]).toContain(rep.status);
  });

  it('FauxGoogle : le retour de Google crée la session sans appel réseau, seulement par `essais`', async () => {
    const faux = { email: adresse('faux'), emailVerifie: true, id: randomUUID() };
    // Le compte existe déjà (confirmé) : le retour le rattache. La création, le rattachement et les
    // refus sont dans le bloc `google`.
    await creerUtilisateur(sql, faux.email);
    const config = { ...configDeTest, databaseUrl: urlDe(sql) };
    const avecFaux = creerAuth(config, sql, mailpitEnvoyeur, { google: faux });
    const appFaux = creerApp({
      config,
      sql,
      stockage: {} as Stockage,
      auth: avecFaux,
      validateur: validateurDeTest,
    });
    const espion = vi.spyOn(globalThis, 'fetch');
    try {
      const ip = nouvelleIp();
      const entetes = { origin: ORIGINE, 'x-real-ip': ip, 'content-type': 'application/json' };
      const depart = await appFaux.request('/serveur/auth/sign-in/social', {
        method: 'POST',
        headers: entetes,
        body: JSON.stringify(corpsSocial),
      });
      const etat = new URL(((await depart.json()) as { url: string }).url).searchParams.get(
        'state',
      );
      const retour = await appFaux.request(`/serveur/auth/callback/google?code=x&state=${etat}`, {
        headers: { origin: ORIGINE, 'x-real-ip': ip, cookie: enTeteCookie(depart) },
      });
      expect(retour.status).toBe(302);
      expect(retour.headers.get('location')).not.toMatch(/error=/);
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(true);
      const [compte] = await systeme(
        sql,
        (q) => q`select c.compte_id, u.email_verifie
                 from comptes_auth c join utilisateurs u on u.id = c.utilisateur_id
                 where u.email = ${faux.email.toLowerCase()} and c.fournisseur = 'google'`,
      );
      expect(compte?.compte_id).toBe(faux.id);
      expect(compte?.email_verifie).toBe(true);
      expect(appelsGoogle(espion)).toEqual([]);
    } finally {
      await fermerAuth(avecFaux);
    }
  });
});

describe('relais des erreurs de Google', () => {
  const RELAIS = '/serveur/connexion/retour';
  const studio = (code: string, chemin = '/studio/') =>
    `${ORIGINE}${chemin}#action=google-erreur&code=${code}`;
  const relais = (requete: string) => app.request(`${RELAIS}?${requete}`);

  it('relais : access_denied devient google-erreur', async () => {
    const rep = await relais('error=access_denied');
    expect(rep.status).toBe(302);
    expect(rep.headers.get('location')).toBe(studio('ANNULE'));
  });

  it('relais : chaque code de Better Auth a son code du Studio', async () => {
    const attendus: Record<string, string> = {
      signup_disabled: 'AUCUN_COMPTE',
      INSCRIPTIONS_FERMEES: 'INSCRIPTIONS_FERMEES',
      ADRESSE_NON_VERIFIEE: 'ADRESSE_NON_VERIFIEE',
      state_not_found: 'ETAT',
      state_mismatch: 'ETAT',
      state_invalid: 'ETAT',
      please_restart_the_process: 'ETAT',
    };
    for (const [recu, code] of Object.entries(attendus)) {
      const rep = await relais(`error=${recu}`);
      expect([recu, rep.headers.get('location')]).toEqual([recu, studio(code)]);
    }
  });

  it('relais : code inconnu → AUTRE, description absente de Location', async () => {
    for (const requete of [
      'error=quelque_chose&error_description=Texte%20libre%20de%20Google',
      'error=access_denied&error_description=Texte%20libre%20de%20Google',
      'error=%3Cscript%3E',
      'error_description=seule',
      '',
    ]) {
      const rep = await relais(requete);
      const ou = rep.headers.get('location') ?? '';
      expect(rep.status, requete).toBe(302);
      expect(ou, requete).not.toMatch(/libre|seule|script/i);
      expect(ou, requete).toBe(
        studio(requete.startsWith('error=access_denied') ? 'ANNULE' : 'AUTRE'),
      );
    }
  });

  it('relais : langue=en mène à /en/studio/, toute autre langue au Studio français', async () => {
    expect((await relais('error=access_denied&langue=en')).headers.get('location')).toBe(
      studio('ANNULE', '/en/studio/'),
    );
    for (const langue of ['fr', 'de', '', 'EN', '//evil.example']) {
      const rep = await relais(`error=access_denied&langue=${encodeURIComponent(langue)}`);
      expect(rep.headers.get('location'), langue).toBe(studio('ANNULE'));
    }
  });

  it('relais : sans cookie d’état, le retour finit sur le Studio', async () => {
    await avecGoogle(profilGoogle('sans-etat'), async ({ app: appG }) => {
      for (const chemin of [
        '/serveur/auth/callback/google?code=x&state=inconnu',
        '/serveur/auth/callback/google?code=x',
      ]) {
        let rep = await appG.request(chemin);
        const etapes: string[] = [];
        for (let i = 0; i < 5 && rep.status >= 300 && rep.status < 400; i++) {
          const ou = rep.headers.get('location') ?? '';
          etapes.push(ou);
          if (!ou.startsWith('/') && !ou.startsWith(ORIGINE)) break;
          const url = new URL(ou, ORIGINE);
          if (url.hash || url.pathname.startsWith('/studio')) break;
          rep = await appG.request(url.pathname + url.search);
        }
        expect(etapes.join(' > '), chemin).not.toContain('/serveur/auth/error');
        expect(etapes.at(-1), chemin).toBe(studio('ETAT'));
      }
    });
  });
});

describe('fournisseurs et compte', () => {
  const FOURNISSEURS = '/serveur/connexion/fournisseurs';

  it('fournisseurs : google vrai avec config, faux sans', async () => {
    const { google: _, ...configSans } = { ...configDeTest, databaseUrl: urlDe(sql) };
    const appSans = creerApp({
      config: configSans,
      sql,
      stockage: {} as Stockage,
      auth,
      validateur: validateurDeTest,
    });
    const sans = await appSans.request(FOURNISSEURS);
    expect(sans.status).toBe(200);
    expect(await sans.json()).toEqual({ google: false });
    await avecGoogle(profilGoogle('fournisseurs'), async ({ app: appG }) => {
      const avec = await appG.request(FOURNISSEURS);
      expect(avec.status).toBe(200);
      expect(await avec.json()).toEqual({ google: true });
    });
  });

  it('compte : motDePasse faux pour un compte créé par Google', async () => {
    const profil = profilGoogle('sans-mot-de-passe');
    await avecGoogle(profil, async ({ app: appG, parcours }) => {
      const retour = await parcours(departGoogle(CREATION));
      expect(erreurDuRetour(retour)).toBeNull();
      const rep = await appG.request('/serveur/compte', {
        headers: { cookie: enTeteCookie(retour) },
      });
      expect(rep.status).toBe(200);
      expect(((await rep.json()) as { motDePasse: boolean }).motDePasse).toBe(false);
    });
  });
});

/** Les appels réseau vers Google (échange du code, clés publiques). */
function appelsGoogle(espion: { mock: { calls: unknown[][] } }): string[] {
  return espion.mock.calls.map((a) => String(a[0])).filter((u) => /google/.test(u));
}

/** Le départ vers Google tel que le Studio l'envoie : `requestSignUp` depuis Créer un compte seulement. */
function departGoogle(supplement: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'google',
    callbackURL: '/studio/',
    errorCallbackURL: '/studio/?google=erreur',
    ...supplement,
  };
}

const CREATION = { requestSignUp: true, additionalData: { cgu_version: '2026-12', langue: 'en' } };

/**
 * Un serveur dont le faux Google rend `profil`, le temps de `fn`. `parcours(corps)` simule le
 * parcours entier : `sign-in/social` (l'adresse de Google, son `state`, le cookie `facturx.state`),
 * puis le retour `callback/google` avec ce cookie.
 */
async function avecGoogle(
  profil: FauxGoogle,
  fn: (g: {
    app: Hono<EnvServeur>;
    depart: (corps: Record<string, unknown>) => Promise<Response>;
    parcours: (corps: Record<string, unknown>) => Promise<Response>;
  }) => Promise<void>,
  { inscriptions = true }: { inscriptions?: boolean } = {},
): Promise<void> {
  const config = { ...configDeTest, databaseUrl: urlDe(sql), facturxInscriptions: inscriptions };
  const authG = creerAuth(config, sql, mailpitEnvoyeur, { google: profil });
  const appG = creerApp({
    config,
    sql,
    stockage: {} as Stockage,
    auth: authG,
    validateur: validateurDeTest,
  });
  // Une adresse IP par départ : `sign-in/social` est limité à 3 appels par 10 s et par adresse.
  const depart = async (corps: Record<string, unknown>, ip = nouvelleIp()) =>
    appG.request('/serveur/auth/sign-in/social', {
      method: 'POST',
      headers: { origin: ORIGINE, 'x-real-ip': ip, 'content-type': 'application/json' },
      body: JSON.stringify(corps),
    });
  const parcours = async (corps: Record<string, unknown>) => {
    const ip = nouvelleIp();
    const rep = await depart(corps, ip);
    expect(rep.status).toBe(200);
    const etat = new URL(((await rep.json()) as { url: string }).url).searchParams.get('state');
    expect(etat).toBeTruthy();
    return appG.request(`/serveur/auth/callback/google?code=x&state=${etat}`, {
      headers: { 'x-real-ip': ip, cookie: enTeteCookie(rep) },
    });
  };
  try {
    await fn({ app: appG, depart: (corps) => depart(corps), parcours });
  } finally {
    await fermerAuth(authG);
  }
}

/** Le code d'erreur d'une redirection de retour (`?error=…`), ou `null`. */
function erreurDuRetour(rep: Response): string | null {
  const ou = rep.headers.get('location');
  return ou ? new URL(ou, ORIGINE).searchParams.get('error') : null;
}

function profilGoogle(prefixe: string, emailVerifie = true): FauxGoogle {
  return { email: adresse(prefixe), emailVerifie, id: randomUUID() };
}

async function comptesAuth(email: string) {
  return systeme(
    sql,
    (q) => q`select c.fournisseur, c.compte_id, c.mot_de_passe, c.jeton_acces,
                    c.jeton_rafraichissement, c.jeton_id, c.portee
             from comptes_auth c join utilisateurs u on u.id = c.utilisateur_id
             where u.email = ${email} order by c.fournisseur`,
  );
}

describe('google', () => {
  it('google : création depuis Créer un compte', async () => {
    const profil = profilGoogle('creation');
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle(CREATION));
      expect(retour.status).toBe(302);
      expect(erreurDuRetour(retour)).toBeNull();
      expect(new URL(retour.headers.get('location') ?? '', ORIGINE).pathname).toBe('/studio/');
      const cookies = setCookies(retour);
      expect(cookies.get(COOKIE_SESSION)).toMatch(/SameSite=Strict/i);
      expect(cookies.get('facturx_connecte')).toMatch(/^facturx_connecte=1/);
      const [u] = await systeme(
        sql,
        (q) => q`select email_verifie, cgu_version, langue, nom, image
                 from utilisateurs where email = ${profil.email}`,
      );
      // `nom` est `not null default ''` (migration 0001) : vide, comme à l'inscription par courriel.
      expect(u).toEqual({
        email_verifie: true,
        cgu_version: '2026-12',
        langue: 'en',
        nom: '',
        image: null,
      });
      expect(await comptesAuth(profil.email)).toEqual([
        {
          fournisseur: 'google',
          compte_id: profil.id,
          mot_de_passe: null,
          jeton_acces: null,
          jeton_rafraichissement: null,
          jeton_id: null,
          portee: null,
        },
      ]);
      expect(await nombreDeCourriels(profil.email)).toBe(0);
    });
  });

  it('google : une nouvelle connexion ne garde toujours aucun jeton', async () => {
    const profil = profilGoogle('reconnexion');
    await avecGoogle(profil, async ({ parcours }) => {
      expect(erreurDuRetour(await parcours(departGoogle(CREATION)))).toBeNull();
      const retour = await parcours(departGoogle());
      expect(retour.status).toBe(302);
      expect(erreurDuRetour(retour)).toBeNull();
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(true);
      const [compte] = await comptesAuth(profil.email);
      expect(compte?.jeton_acces).toBeNull();
      expect(compte?.jeton_id).toBeNull();
      expect(compte?.portee).toBeNull();
    });
  });

  it('google : sans requestSignUp, adresse inconnue → AUCUN_COMPTE, aucun compte créé', async () => {
    const profil = profilGoogle('inconnue');
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle({ additionalData: { langue: 'fr' } }));
      expect(retour.status).toBe(302);
      // Better Auth rend `signup_disabled` ; la relais (tâche 4) le montre sous `AUCUN_COMPTE`.
      expect(erreurDuRetour(retour)).toBe('signup_disabled');
      expect(new URL(retour.headers.get('location') ?? '', ORIGINE).pathname).toBe('/studio/');
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
      expect(await utilisateur(profil.email)).toBeUndefined();
    });
  });

  it('google : un compte confirmé existant se rattache depuis Se connecter', async () => {
    const profil = profilGoogle('rattache');
    const ip = nouvelleIp();
    await compteConnecte(profil.email, ip, 'motdepasse-rattache');
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle());
      expect(retour.status).toBe(302);
      expect(erreurDuRetour(retour)).toBeNull();
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(true);
    });
    const comptes = await comptesAuth(profil.email);
    expect(comptes.map((c) => c.fournisseur)).toEqual(['credential', 'google']);
    expect(comptes[1]?.jeton_acces).toBeNull();
    expect((await connecter(profil.email, 'motdepasse-rattache', ip)).status).toBe(200);
  });

  it('google : compte non confirmé depuis Se connecter → signup_disabled, compte intact', async () => {
    const profil = profilGoogle('non-confirme');
    const ip = nouvelleIp();
    expect((await inscrire(profil.email, ip, 'motdepasse-pirate', 'fr')).status).toBe(200);
    const avant = await utilisateur(profil.email);
    await systeme(
      sql,
      (q) => q`insert into sessions (utilisateur_id, jeton, expire_le)
               values (${avant?.id}, ${randomUUID()}, now() + interval '1 day')`,
    );
    const comptesAvant = await comptesAuth(profil.email);
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle());
      expect(erreurDuRetour(retour)).toBe('signup_disabled');
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
    });
    expect(await utilisateur(profil.email)).toEqual(avant);
    expect(await comptesAuth(profil.email)).toEqual(comptesAvant);
    const sessions = await systeme(
      sql,
      (q) => q`select count(*)::int as n from sessions where utilisateur_id = ${avant?.id}`,
    );
    expect(sessions[0]?.n).toBe(1);
  });

  it('google : un compte jamais confirmé perd son mot de passe au rattachement', async () => {
    const profil = profilGoogle('anticipe');
    const ip = nouvelleIp();
    // Quelqu'un a créé le compte avec l'adresse de la victime, un mot de passe, des CGU et une langue
    // à lui ; la victime passe par Créer un compte avec Google.
    expect((await inscrire(profil.email, ip, 'motdepasse-pirate', 'fr')).status).toBe(200);
    const avant = await utilisateur(profil.email);
    expect(avant?.email_verifie).toBe(false);
    // Une session qu'il aurait gardée (un compte non confirmé n'en ouvre pas, mais rien n'en reste).
    await systeme(
      sql,
      (q) => q`insert into sessions (utilisateur_id, jeton, expire_le)
               values (${avant?.id}, ${randomUUID()}, now() + interval '1 day')`,
    );
    expect(avant?.cgu_version).toBe('2026-11');
    const [membreAvant] = await systeme(
      sql,
      (q) => q`select cgu_version, cgu_acceptees_le from membres where user_id = ${avant?.id}`,
    );
    expect(membreAvant?.cgu_version).toBe('2026-11');
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle(CREATION));
      expect(retour.status).toBe(302);
      expect(erreurDuRetour(retour)).toBeNull();
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(true);
    });
    expect((await comptesAuth(profil.email)).map((c) => c.fournisseur)).toEqual(['google']);
    const apres = await utilisateur(profil.email);
    expect(apres?.id).toBe(avant?.id);
    expect(apres?.email_verifie).toBe(true);
    // Les CGU et la langue sont celles de la personne de Google, pas celles du tiers.
    expect(apres?.cgu_version).toBe('2026-12');
    expect(apres?.langue).toBe('en');
    // La trace d'acceptation des CGU des membres suit : version de Google, date postérieure au tiers.
    const [membreApres] = await systeme(
      sql,
      (q) => q`select cgu_version, cgu_acceptees_le from membres where user_id = ${avant?.id}`,
    );
    expect(membreApres?.cgu_version).toBe('2026-12');
    expect(new Date(membreApres?.cgu_acceptees_le).getTime()).toBeGreaterThan(
      new Date(membreAvant?.cgu_acceptees_le).getTime(),
    );
    // Seule reste la session ouverte par Google.
    const sessions = await systeme(
      sql,
      (q) => q`select count(*)::int as n from sessions where utilisateur_id = ${avant?.id}`,
    );
    expect(sessions[0]?.n).toBe(1);
    expect((await connecter(profil.email, 'motdepasse-pirate', ip)).status).toBe(401);
  });

  it('google : inscriptions fermées → la reprise d’un compte non confirmé est refusée, compte intact', async () => {
    const profil = profilGoogle('anticipe-ferme');
    const ip = nouvelleIp();
    expect((await inscrire(profil.email, ip, 'motdepasse-pirate', 'fr')).status).toBe(200);
    const avant = await utilisateur(profil.email);
    const comptesAvant = await comptesAuth(profil.email);
    await avecGoogle(
      profil,
      async ({ parcours }) => {
        const retour = await parcours(departGoogle(CREATION));
        expect(erreurDuRetour(retour)).toBe('INSCRIPTIONS_FERMEES');
        expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
      },
      { inscriptions: false },
    );
    expect(await utilisateur(profil.email)).toEqual(avant);
    expect(await comptesAuth(profil.email)).toEqual(comptesAvant);
  });

  it('google : CGU absentes ou mal formées → CGU_ABSENTES au départ', async () => {
    await avecGoogle(profilGoogle('cgu'), async ({ depart }) => {
      for (const additionalData of [undefined, {}, { cgu_version: '2026-1' }, { cgu_version: 7 }]) {
        const rep = await depart(departGoogle({ requestSignUp: true, additionalData }));
        expect(rep.status).toBe(400);
        expect(((await rep.json()) as { code: string }).code).toBe('CGU_ABSENTES');
      }
    });
  });

  it('google : langue autre que fr ou en → LANGUE au départ', async () => {
    await avecGoogle(profilGoogle('langue'), async ({ depart }) => {
      for (const corps of [
        { requestSignUp: true, additionalData: { cgu_version: '2026-12', langue: 'de' } },
        { additionalData: { langue: null } },
      ]) {
        const rep = await depart(departGoogle(corps));
        expect(rep.status).toBe(400);
        expect(((await rep.json()) as { code: string }).code).toBe('LANGUE');
      }
    });
  });

  it('google : scopes ou additionalParams au départ → PARAMETRES_REFUSES', async () => {
    await avecGoogle(profilGoogle('parametres'), async ({ depart }) => {
      for (const corps of [
        { ...CREATION, scopes: ['profile'] },
        { additionalParams: { prompt: 'none' } },
      ]) {
        const rep = await depart(departGoogle(corps));
        expect(rep.status).toBe(400);
        expect(((await rep.json()) as { code: string }).code).toBe('PARAMETRES_REFUSES');
      }
    });
  });

  it('google : additionalData ne remplace ni requestSignUp, ni serverContext, ni link', async () => {
    // Better Auth range `additionalData` à la racine de l'état, puis ses propres champs par-dessus :
    // ce test fige cet ordre (1.7.30).
    const profil = profilGoogle('etat');
    const victime = await creerUtilisateur(sql, adresse('etat-victime'));
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(
        departGoogle({
          additionalData: {
            requestSignUp: true,
            serverContext: { cgu_version: '2026-12' },
            link: { userId: victime, email: profil.email },
          },
        }),
      );
      expect(erreurDuRetour(retour)).toBe('signup_disabled');
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
    });
    expect(await utilisateur(profil.email)).toBeUndefined();
    const rattaches = await systeme(
      sql,
      (q) => q`select count(*)::int as n from comptes_auth
               where utilisateur_id = ${victime} or compte_id = ${profil.id}`,
    );
    expect(rattaches[0]?.n).toBe(0);
  });

  it('google : sign-in/social avec idToken → 400', async () => {
    await avecGoogle(profilGoogle('jeton'), async ({ depart }) => {
      const rep = await depart(departGoogle({ ...CREATION, idToken: { token: 'x.y.z' } }));
      expect(rep.status).toBe(400);
      expect(((await rep.json()) as { code: string }).code).toBe('JETON_ID_REFUSE');
    });
  });

  it('google : inscriptions fermées → INSCRIPTIONS_FERMEES pour une création, connexion d’un compte existant acceptée', async () => {
    const nouveau = profilGoogle('fermees');
    await avecGoogle(
      nouveau,
      async ({ parcours }) => {
        const retour = await parcours(departGoogle(CREATION));
        expect(erreurDuRetour(retour)).toBe('INSCRIPTIONS_FERMEES');
        expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
      },
      { inscriptions: false },
    );
    expect(await utilisateur(nouveau.email)).toBeUndefined();
    const existant = profilGoogle('fermees-existant');
    await creerUtilisateur(sql, existant.email);
    await avecGoogle(
      existant,
      async ({ parcours }) => {
        const retour = await parcours(departGoogle());
        expect(erreurDuRetour(retour)).toBeNull();
        expect(setCookies(retour).has(COOKIE_SESSION)).toBe(true);
      },
      { inscriptions: false },
    );
  });

  it('google : adresse non vérifiée par Google → ADRESSE_NON_VERIFIEE, rien de créé', async () => {
    const profil = profilGoogle('non-verifiee', false);
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle(CREATION));
      expect(erreurDuRetour(retour)).toBe('ADRESSE_NON_VERIFIEE');
      expect(setCookies(retour).has(COOKIE_SESSION)).toBe(false);
    });
    expect(await utilisateur(profil.email)).toBeUndefined();
    expect(await nombreDeCourriels(profil.email)).toBe(0);
    // Ni rattachement : un compte existant à cette adresse ne reçoit pas ce Google.
    const ip = nouvelleIp();
    expect((await inscrire(profil.email, ip, 'motdepasse-garde')).status).toBe(200);
    await avecGoogle(profil, async ({ parcours }) => {
      expect(erreurDuRetour(await parcours(departGoogle()))).toBe('ADRESSE_NON_VERIFIEE');
    });
    expect((await comptesAuth(profil.email)).map((c) => c.fournisseur)).toEqual(['credential']);
  });

  it('google : la réponse de retour ne porte pas le jeton de session dans son corps', async () => {
    const profil = profilGoogle('corps');
    await avecGoogle(profil, async ({ parcours }) => {
      const retour = await parcours(departGoogle(CREATION));
      const cookie = setCookies(retour).get(COOKIE_SESSION) ?? '';
      const jeton = decodeURIComponent(cookie.split(';')[0]?.split('=').slice(1).join('=') ?? '');
      const brut = jeton.split('.')[0] ?? '';
      expect(brut.length).toBeGreaterThan(10);
      const corps = await retour.text();
      expect(corps).not.toContain(brut);
      expect(retour.headers.get('location') ?? '').not.toContain(brut);
    });
  });
});
