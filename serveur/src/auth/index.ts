/**
 * Les comptes (spec § 6) : Better Auth, monté sur `/serveur/auth/*`, sur nos tables de la migration
 * 0001 (`utilisateurs`, `comptes_auth`, `sessions`, `verifications`, `limites_debit`).
 *
 * Better Auth a son propre pool `pg`, dont chaque connexion démarre en `facturx_systeme`
 * (`-c role=…`) : la connexion du serveur (`facturx_serveur`, `noinherit`) ne lit rien seule, et
 * Better Auth ne sait pas poser `set local role` à chaque transaction.
 *
 * Les liens des courriels mènent au Studio, qui appelle ensuite l'API de Better Auth :
 *   `{FACTURX_ORIGINE}/studio/#action=…&jeton=…&langue=…` (ou `/en/studio/` en anglais ; le jeton est
 * dans le fragment, hors des journaux du site), où `action` vaut
 *   - `confirmer` : confirmer l'adresse d'inscription, `POST /serveur/auth/verifier { jeton }` ;
 *   - `reinitialiser` : choisir un nouveau mot de passe,
 *     `POST /serveur/auth/reset-password { token: jeton, newPassword }` ;
 *   - `changer-adresse` : l'ancienne adresse confirme le changement, `POST …/verifier { jeton }`,
 *     qui envoie le second lien à la nouvelle adresse ;
 *   - `confirmer-adresse` : la nouvelle adresse se confirme, `POST …/verifier { jeton }` ;
 *     l'adresse change alors, pas avant.
 * La langue d'un courriel est celle du compte (D76, `utilisateurs.langue`) : l'anglais quand elle vaut
 * `en`, le français sinon, y compris pour un compte qui n'en a pas. Le Studio la donne à l'inscription
 * (`langue` dans le corps de `sign-up/email`) et la change par `POST /serveur/auth/update-user
 * { langue }` : à l'ouverture quand elle a changé, et avant un changement d'adresse. Une autre valeur
 * que `fr` ou `en` est refusée (400 `LANGUE`).
 *
 * Google (seulement si `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` sont posés), par redirection :
 *   1. le Studio appelle `POST /serveur/auth/sign-in/social { provider: 'google', callbackURL,
 *      errorCallbackURL, requestSignUp?: true, additionalData: { cgu_version, langue? } }` et suit
 *      l'adresse rendue (`url`) ; `requestSignUp` ne part que du volet Créer un compte. Le crochet
 *      `before` vérifie les CGU (`AAAA-MM`, exigées avec `requestSignUp` : 400 `CGU_ABSENTES`) et la
 *      langue (400 `LANGUE`), et les range dans l'état OAuth côté serveur ; un `idToken` (connexion
 *      sans redirection, que nous n'utilisons pas) est refusé (400 `JETON_ID_REFUSE`) ;
 *   2. Google ramène le navigateur sur `GET /serveur/auth/callback/google`, qui ouvre la session et
 *      redirige vers `callbackURL`, ou vers `errorCallbackURL?error=…` :
 *      - `signup_disabled` : adresse sans compte, sans `requestSignUp` (le Studio dit `AUCUN_COMPTE`) ;
 *      - `INSCRIPTIONS_FERMEES` : une création alors que `FACTURX_INSCRIPTIONS` ne vaut pas `1` ;
 *      - `ADRESSE_NON_VERIFIEE` : Google ne garantit pas l'adresse ; rien n'est créé ni rattaché.
 *   Une adresse qui a déjà un compte confirmé s'y rattache (`accountLinking`). Un compte jamais
 *   confirmé (un tiers a pu le créer avec l'adresse de la victime : prise de compte anticipée) compte
 *   pour aucun : depuis Se connecter, `signup_disabled` ; depuis Créer un compte, il est repris (mot
 *   de passe et sessions supprimés, CGU et langue de la personne de Google, adresse confirmée).
 *   `scopes` et `additionalParams` sont refusés au départ (400 `PARAMETRES_REFUSES`). De Google,
 *   on ne garde que l'adresse et l'identifiant (`comptes_auth.compte_id`) : ni nom, ni photo, ni jeton.
 */

import { randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import {
  APIError,
  addOAuthServerContext,
  createAuthMiddleware,
  getOAuthState,
} from 'better-auth/api';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import { serialize } from 'hono/utils/cookie';
import pg from 'pg';
import type { Sql } from 'postgres';
import type { CodeErreur, EnvServeur } from '../app.js';
import { resumer } from '../app.js';
import type { Config } from '../config.js';
import { systeme } from '../db.js';
import type { Envoyeur } from './courriels.js';
import { estFuite } from './fuites.js';
import { composer, type Gabarit, langueDuCompte } from './gabarits.js';
import { estBcrypt, hacher, verifier } from './mots-de-passe.js';

export type { Envoyeur } from './courriels.js';

/**
 * Soixante jours, prolongés à l'usage (au plus une fois par jour, `MAJ_SESSION`). Supabase
 * n'expirait jamais une session : soixante jours gardent connecté un usage mensuel du Studio.
 */
const DUREE_SESSION = 60 * 24 * 60 * 60;
/** Un jour : une session plus vieille est prolongée de `DUREE_SESSION` à la requête suivante. */
const MAJ_SESSION = 24 * 60 * 60;

/** Le cookie témoin, lisible du Studio : une session est ouverte, le code du compte peut se charger. */
export const TEMOIN = 'facturx_connecte';
const ATTRIBUTS_TEMOIN = { path: '/', sameSite: 'strict', secure: true, httpOnly: false } as const;

/** Le `Set-Cookie` qui efface le cookie témoin (même ligne que `deleteCookie` en pose dans `session`). */
export function effacerTemoin(): string {
  return serialize(TEMOIN, '', { ...ATTRIBUTS_TEMOIN, maxAge: 0 });
}

/**
 * Les routes de Better Auth (1.7.30) dont ni le Studio ni le serveur ne se servent : elles répondent
 * 404 (`disabledPaths`, comparé au chemin exact). Gardées : `sign-up/email`, `sign-in/email`,
 * `sign-out`, `get-session`, `verify-email` (appelée en interne par `/serveur/auth/verifier` ; ses
 * `GET` directs sont en 404 dans `app.ts`), `send-verification-email`, `request-password-reset`,
 * `reset-password`, `change-password`, `change-email` et `update-user`. `list-sessions` rendrait au
 * script de la page les jetons des autres sessions. `/sign-in/social` n'est coupée que sans Google
 * (`routesCoupees`) : elle ne sert qu'à lui. Les routes à paramètre (`callback/:id`,
 * `reset-password/:token`) ne se coupent pas ainsi : sans fournisseur social configuré, le retour
 * `callback/google` ne trouve aucun fournisseur, et la seconde est en 404 dans `app.ts`.
 */
const ROUTES_COUPEES = [
  '/list-sessions',
  '/list-accounts',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/link-social',
  '/unlink-account',
  '/get-access-token',
  '/refresh-token',
  '/account-info',
  '/delete-user',
  '/delete-user/callback',
  '/update-session',
  '/verify-password',
  '/ok',
  '/error',
];

/** Le chemin de la route relais des erreurs OAuth (`app.ts`), cible de `onAPIError.errorURL`. */
export const CHEMIN_RELAIS = '/serveur/connexion/retour';

/** Les routes coupées : celles de `ROUTES_COUPEES`, plus `/sign-in/social` tant que Google n'est pas configuré. */
function routesCoupees(config: Config): string[] {
  return config.google ? ROUTES_COUPEES : [...ROUTES_COUPEES, '/sign-in/social'];
}

/**
 * Le faux Google des tests : il remplace l'échange du code et la lecture du profil, sans appel
 * réseau. Seul `creerAuth(…, { google })` l'installe ; aucune variable d'environnement ni option de
 * `Config` ne l'active.
 */
export interface FauxGoogle {
  email: string;
  emailVerifie: boolean;
  /** L'identifiant Google du compte (`sub`), qui devient `comptes_auth.compte_id`. */
  id: string;
}

/** Ce que `creerAuth` accepte en plus de la production : les points d'appui des tests. */
export interface Essais {
  google?: FauxGoogle;
}

/** Les routes dont la réponse perd le jeton de session (voir le crochet `after`). */
const SANS_JETON = new Set(['/sign-in/email', '/sign-up/email', '/get-session']);

function estObjet(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !(v instanceof Response) && !(v instanceof Error);
}

/** La version des CGU acceptée, `AAAA-MM`, comme le déclencheur d'inscription l'exige. */
const VERSION_CGU = /^[0-9]{4}-[0-9]{2}$/;

/** Longueur minimale d'un nouveau mot de passe (inscription, réinitialisation, changement). */
const LONGUEUR_MINIMALE = 10;

/** Les routes qui fixent un nouveau mot de passe, et le champ du corps qui le porte. */
const NOUVEAU_MOT_DE_PASSE: Record<string, string> = {
  '/sign-up/email': 'password',
  '/reset-password': 'newPassword',
  '/change-password': 'newPassword',
};

/**
 * Le champ leurre de l'inscription : invisible dans le Studio, un robot le remplit. Il n'est pas un
 * champ de l'utilisateur ; le crochet `before` le retire du corps avant Better Auth.
 */
const PIEGE = 'site_web';

/** Ce que l'état OAuth retient du départ vers Google, après vérification (crochet `before`). */
interface DepartGoogle {
  cgu_version?: string;
  langue?: 'fr' | 'en';
}

/** Les colonnes de jetons d'un compte Google : vides, rien de Google n'est gardé que l'identifiant. */
const SANS_JETONS = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  scope: null,
};

/** Refuse une version des CGU absente ou mal formée (400 `CGU_ABSENTES`). */
function exigerVersionCgu(version: unknown): asserts version is string {
  if (typeof version !== 'string' || !VERSION_CGU.test(version)) {
    throw new APIError('BAD_REQUEST', {
      code: 'CGU_ABSENTES',
      message: 'L’acceptation des CGU (version AAAA-MM) est requise.',
    });
  }
}

/** Refuse une langue autre que `fr` ou `en` (400 `LANGUE`). */
function exigerLangue(langue: unknown): asserts langue is 'fr' | 'en' {
  if (langue !== 'fr' && langue !== 'en') {
    throw new APIError('BAD_REQUEST', {
      code: 'LANGUE',
      message: 'La langue du compte est fr ou en.',
    });
  }
}

/** Les routes qui écrivent la langue du compte, et dont le crochet `before` vérifie la valeur. */
const ECRIVENT_LA_LANGUE = new Set(['/sign-up/email', '/update-user']);

/** Le lien du Studio pour `action`, dans la langue du courriel. */
function lienStudio(config: Config, langue: 'fr' | 'en', action: string, jeton: string): string {
  const url = new URL(`${langue === 'en' ? '/en' : ''}/studio/`, config.facturxOrigine);
  // Dans le fragment, que le navigateur n'envoie jamais : le jeton n'entre pas dans les journaux
  // d'accès du site (nginx, GoAccess). C'est le Studio qui le lit, puis le retire de l'adresse.
  url.hash = new URLSearchParams({ action, jeton, langue }).toString();
  return url.href;
}

/**
 * Ce que porte un jeton de vérification (un JWT signé de Better Auth) : le type de demande
 * (`change-email-verification` pour le second temps du changement d'adresse) et l'adresse d'origine
 * (`email`, l'ancienne adresse d'un changement). On lit la charge sans vérifier la signature : Better
 * Auth vient de signer ce jeton, et il ne sert qu'à choisir et remplir le gabarit.
 */
function chargeDuJeton(jeton: string): { requestType?: string; email?: string } {
  try {
    const charge = JSON.parse(Buffer.from(jeton.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return {
      ...(typeof charge?.requestType === 'string' ? { requestType: charge.requestType } : {}),
      ...(typeof charge?.email === 'string' ? { email: charge.email } : {}),
    };
  } catch {
    return {};
  }
}

/** L'utilisateur tel que Better Auth le passe aux fonctions d'envoi, avec sa langue (`langue`). */
interface Destinataire {
  email: string;
  langue?: unknown;
}

function construire(config: Config, pool: pg.Pool, sql: Sql, envoyer: Envoyeur, essais: Essais) {
  /**
   * Envoie `gabarit` à `a`, dans la langue du compte `user`. `email` et `nouvelleAdresse` sont les
   * adresses que le courriel cite (celle du compte ; pour un changement, l'ancienne et la nouvelle).
   */
  async function envoyerGabarit(
    user: Destinataire,
    gabarit: Gabarit,
    action: string,
    jeton: string,
    adresses: { a: string; email: string; nouvelleAdresse?: string },
  ): Promise<void> {
    const langue = langueDuCompte(user.langue);
    const lien = lienStudio(config, langue, action, jeton);
    const { a, email, nouvelleAdresse } = adresses;
    await envoyer({ a, ...composer(gabarit, langue, { lien, email, nouvelleAdresse }) });
  }

  /**
   * Après une connexion réussie, une empreinte bcrypt (compte repris de Supabase) est remplacée par
   * une empreinte scrypt. La mise à jour ne touche que l'empreinte lue : une connexion concurrente
   * qui l'a déjà remplacée n'est pas écrasée. Un échec n'empêche pas la connexion : il est journalisé,
   * et la prochaine connexion réessaie.
   */
  async function convertirEmpreinte(userId: string, motDePasse: string): Promise<void> {
    try {
      const [compte] = await systeme(
        sql,
        (q) => q`select mot_de_passe from comptes_auth
                 where utilisateur_id = ${userId} and fournisseur = 'credential'`,
      );
      const ancienne = compte?.mot_de_passe as string | null | undefined;
      if (!ancienne || !estBcrypt(ancienne)) return;
      const nouvelle = await hacher(motDePasse);
      await systeme(
        sql,
        (q) => q`update comptes_auth set mot_de_passe = ${nouvelle}, modifie_le = now()
                 where utilisateur_id = ${userId} and fournisseur = 'credential'
                   and mot_de_passe = ${ancienne}`,
      );
    } catch (e) {
      console.error(JSON.stringify({ auth: 'conversion-empreinte', erreur: resumer(e) }));
    }
  }

  const auth = betterAuth({
    appName: 'facturx',
    baseURL: config.facturxOrigine,
    basePath: '/serveur/auth',
    secret: config.facturxSecretAuth,
    trustedOrigins: [config.facturxOrigine],
    database: pool,
    telemetry: { enabled: false },
    disabledPaths: routesCoupees(config),
    // Une erreur levée avant que l'état OAuth soit lu (état absent, périmé ou illisible) ne connaît pas
    // le `errorCallbackURL` du Studio : elle atterrit sur la relais, pas sur `/serveur/auth/error`.
    onAPIError: { errorURL: `${config.facturxOrigine}${CHEMIN_RELAIS}` },
    // Google : le seul fournisseur social, présent seulement si configuré. De Google, on ne garde que
    // l'adresse et l'identifiant : la portée est `openid email` (sans `profile`), et aucun jeton n'est
    // gardé (`databaseHooks.account`).
    ...(config.google
      ? {
          socialProviders: {
            google: {
              clientId: config.google.clientId,
              clientSecret: config.google.clientSecret,
              disableDefaultScope: true,
              scope: ['openid', 'email'],
              // Sans `requestSignUp: true` (volet Créer un compte), une adresse inconnue est
              // refusée (`signup_disabled`) au lieu de créer un compte.
              disableImplicitSignUp: true,
            },
          },
        }
      : {}),
    // Une ligne JSON par erreur, le message seul : les arguments de Better Auth peuvent porter une
    // requête SQL et ses valeurs (adresse, empreinte, jeton).
    logger: {
      level: 'error',
      log: (niveau, message) => console.error(JSON.stringify({ auth: niveau, message })),
    },

    user: {
      modelName: 'utilisateurs',
      fields: {
        name: 'nom',
        email: 'email',
        emailVerified: 'email_verifie',
        image: 'image',
        createdAt: 'cree_le',
        updatedAt: 'modifie_le',
      },
      additionalFields: {
        // Requise à toute création de compte, mais pas déclarée `required` : au retour de Google, Better
        // Auth contrôlerait les champs requis sur le seul profil de Google, avant nos crochets. Elle
        // est exigée par le crochet `before` (`sign-up/email`, et `sign-in/social` avec
        // `requestSignUp`), par `databaseHooks.user.create.before` (Google) et, en dernier, par le
        // déclencheur d'inscription (CGU_ABSENTES). Le crochet `before` refuse aussi de la changer.
        cgu_version: { type: 'string', required: false, input: true },
        // `fr`, `en` ou rien (D76) ; le crochet `before` refuse toute autre valeur.
        langue: { type: 'string', required: false, input: true },
      },
      // Google doit garantir l'adresse, à la création, au rattachement comme à chaque connexion :
      // sinon, n'importe qui pourrait entrer dans le compte d'une adresse qu'il ne détient pas.
      validateUserInfo: ({ user, source }) => {
        if (source.method === 'oauth' && user.emailVerified !== true) {
          return {
            error: 'ADRESSE_NON_VERIFIEE',
            errorDescription: 'Google ne garantit pas cette adresse.',
          };
        }
      },
      // Better Auth envoie d'abord la demande à l'ancienne adresse (`changement-ancienne`) ; une fois
      // confirmée, le lien de la nouvelle (`changement-nouvelle`, par `sendVerificationEmail`) ;
      // l'adresse ne change qu'à la confirmation de la nouvelle. Pour un compte non confirmé, seule la
      // nouvelle confirme : sans session (connexion refusée tant qu'il n'est pas confirmé), ce cas ne
      // se présente pas.
      changeEmail: {
        enabled: true,
        sendChangeEmailConfirmation: async ({ user, newEmail, token }) => {
          await envoyerGabarit(user, 'changement-ancienne', 'changer-adresse', token, {
            a: user.email,
            email: user.email,
            nouvelleAdresse: newEmail,
          });
        },
      },
    },
    session: {
      modelName: 'sessions',
      fields: {
        userId: 'utilisateur_id',
        token: 'jeton',
        expiresAt: 'expire_le',
        ipAddress: 'adresse_ip',
        userAgent: 'agent',
        createdAt: 'cree_le',
        updatedAt: 'modifie_le',
      },
      expiresIn: DUREE_SESSION,
      updateAge: MAJ_SESSION,
    },
    account: {
      modelName: 'comptes_auth',
      // Google se rattache au compte de même adresse, même non confirmé : `databaseHooks.account`
      // lui retire alors son mot de passe et ses sessions. Les jetons rendus à chaque connexion ne
      // sont pas recopiés sur le compte (`updateAccountOnSignIn`).
      accountLinking: {
        enabled: true,
        trustedProviders: ['google'],
        requireLocalEmailVerified: false,
      },
      updateAccountOnSignIn: false,
      fields: {
        userId: 'utilisateur_id',
        accountId: 'compte_id',
        providerId: 'fournisseur',
        password: 'mot_de_passe',
        accessToken: 'jeton_acces',
        refreshToken: 'jeton_rafraichissement',
        idToken: 'jeton_id',
        accessTokenExpiresAt: 'jeton_acces_expire_le',
        refreshTokenExpiresAt: 'jeton_rafraichissement_expire_le',
        scope: 'portee',
        createdAt: 'cree_le',
        updatedAt: 'modifie_le',
      },
    },
    verification: {
      modelName: 'verifications',
      fields: {
        identifier: 'identifiant',
        value: 'valeur',
        expiresAt: 'expire_le',
        createdAt: 'cree_le',
        updatedAt: 'modifie_le',
      },
    },
    // Les limites intégrées (connexion, inscription : 3 par 10 s et par adresse IP ; courriels : 3
    // par minute), en base : elles valent pour toutes les instances du serveur.
    rateLimit: {
      enabled: true,
      storage: 'database',
      modelName: 'limites_debit',
      fields: { key: 'cle', count: 'compte', lastRequest: 'derniere_requete' },
    },

    // La longueur minimale ne vaut que pour l'inscription, la réinitialisation et le changement :
    // Better Auth ne la contrôle pas à la connexion (`sign-in/email` ne vérifie que la longueur
    // maximale), et un compte repris de Supabase avec 6 caractères se connecte.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: LONGUEUR_MINIMALE,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
      password: { hash: hacher, verify: verifier },
      sendResetPassword: async ({ user, token }) => {
        await envoyerGabarit(user, 'reinitialisation', 'reinitialiser', token, {
          a: user.email,
          email: user.email,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      sendVerificationEmail: async ({ user, token }) => {
        const charge = chargeDuJeton(token);
        if (charge.requestType === 'change-email-verification') {
          // `user.email` est ici la nouvelle adresse ; l'ancienne est celle du jeton.
          await envoyerGabarit(user, 'changement-nouvelle', 'confirmer-adresse', token, {
            a: user.email,
            email: charge.email ?? user.email,
            nouvelleAdresse: user.email,
          });
        } else {
          await envoyerGabarit(user, 'confirmation', 'confirmer', token, {
            a: user.email,
            email: user.email,
          });
        }
      },
    },

    advanced: {
      database: { generateId: 'uuid' },
      // Cookies propres à l'hôte (aucun `Domain`), `Secure`, `HttpOnly`, `SameSite=Strict`.
      // L'adresse du client, clé des limites de débit : celle que le proxy de Coolify (Traefik)
      // pose dans `X-Real-Ip`, qu'il écrase (le client ne peut pas la choisir ; docs/compte.md,
      // « Coolify »). `X-Forwarded-For` n'est pas lu : il ne servirait que si `X-Real-Ip` manquait,
      // c'est-à-dire sans ce proxy, et son contenu viendrait alors du client. Sans adresse lisible,
      // Better Auth met tous les clients dans un seul compteur (trois connexions par 10 s pour tout
      // le site) : une panne visible plutôt qu'une limite contournable.
      ipAddress: { ipAddressHeaders: ['x-real-ip'] },
      useSecureCookies: true,
      cookiePrefix: 'facturx',
      defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: 'strict', path: '/' },
      // Le cookie d'état OAuth : Google ramène le navigateur par une navigation de haut niveau
      // depuis un autre site, où un cookie `Strict` ne part pas. `Lax` le laisse partir (GET seulement).
      cookies: { state: { attributes: { sameSite: 'lax' } } },
    },

    databaseHooks: {
      user: {
        create: {
          // Un compte créé au retour de Google : les CGU et la langue viennent de l'état OAuth
          // (vérifiées au départ, revérifiées ici), ni nom ni photo de Google.
          before: async (utilisateur) => {
            const etat = await getOAuthState();
            if (!etat) return;
            if (!config.facturxInscriptions) {
              throw new APIError('FORBIDDEN', {
                code: 'INSCRIPTIONS_FERMEES',
                message: 'Les inscriptions sont fermées pour le moment.',
              });
            }
            const depart = (etat.serverContext ?? {}) as DepartGoogle;
            exigerVersionCgu(depart.cgu_version);
            if (depart.langue !== undefined) exigerLangue(depart.langue);
            return {
              data: {
                ...utilisateur,
                name: '',
                image: null,
                cgu_version: depart.cgu_version,
                ...(depart.langue ? { langue: depart.langue } : {}),
              },
            };
          },
        },
      },
      account: {
        create: {
          // Un compte Google, créé ou rattaché. Un compte jamais confirmé (peut-être créé par un tiers
          // avec l'adresse de la victime : prise de compte anticipée) compte pour aucun compte :
          //   - depuis Se connecter, refus `signup_disabled`, comme pour une adresse inconnue, et le
          //     compte reste tel quel ;
          //   - depuis Créer un compte (`requestSignUp` et des CGU valides dans l'état), le compte
          //     est repris : son mot de passe et ses sessions sont supprimés, et les CGU et la langue
          //     deviennent celles de la personne qui prouve l'adresse par Google. Better Auth
          //     confirme ensuite l'adresse, que Google garantit (`validateUserInfo`).
          // Ces écritures ne sont pas dans la même transaction que l'insertion du compte Google.
          before: async (compte, ctx) => {
            if (compte.providerId !== 'google') return;
            const adaptateur = ctx?.context.internalAdapter;
            if (!adaptateur) throw new Error('Rattachement Google sans contexte de requête.');
            const proprietaire = await adaptateur.findUserById(compte.userId);
            if (proprietaire && !proprietaire.emailVerified) {
              const etat = await getOAuthState();
              const depart = (etat?.serverContext ?? {}) as DepartGoogle;
              const inscription =
                etat?.requestSignUp === true &&
                typeof depart.cgu_version === 'string' &&
                VERSION_CGU.test(depart.cgu_version);
              if (!inscription) {
                throw new APIError('UNAUTHORIZED', {
                  code: 'signup_disabled',
                  message: 'Aucun compte confirmé à cette adresse.',
                });
              }
              // Comme pour une création : fermées, la reprise est refusée et le compte reste tel quel.
              if (!config.facturxInscriptions) {
                throw new APIError('FORBIDDEN', {
                  code: 'INSCRIPTIONS_FERMEES',
                  message: 'Les inscriptions sont fermées pour le moment.',
                });
              }
              for (const autre of await adaptateur.findAccounts(compte.userId)) {
                if (autre.providerId === 'credential') await adaptateur.deleteAccount(autre.id);
              }
              await adaptateur.deleteUserSessions(compte.userId);
              await adaptateur.updateUser(compte.userId, {
                cgu_version: depart.cgu_version,
                ...(depart.langue ? { langue: depart.langue } : {}),
              });
              // La trace de l'acceptation des CGU, que le déclencheur d'inscription a écrite pour le tiers.
              await systeme(
                sql,
                (q) => q`update membres set cgu_version = ${depart.cgu_version as string},
                                            cgu_acceptees_le = now()
                         where user_id = ${compte.userId}`,
              );
            }
            return { data: { ...compte, ...SANS_JETONS } };
          },
        },
      },
    },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-in/social') {
          const corps = estObjet(ctx.body) ? ctx.body : {};
          // La connexion par jeton d'identité (One Tap) contourne le cookie d'état et la règle de
          // création ; le Studio ne s'en sert pas.
          if (corps.idToken !== undefined) {
            throw new APIError('BAD_REQUEST', {
              code: 'JETON_ID_REFUSE',
              message: 'Google passe par la redirection, sans jeton d’identité.',
            });
          }
          // Ni portée ni paramètre de plus : la demande faite à Google est celle du serveur.
          if (corps.scopes !== undefined || corps.additionalParams !== undefined) {
            throw new APIError('BAD_REQUEST', {
              code: 'PARAMETRES_REFUSES',
              message: 'La demande à Google ne se complète pas.',
            });
          }
          const donnees = estObjet(corps.additionalData) ? corps.additionalData : {};
          const depart: DepartGoogle = {};
          if (corps.requestSignUp === true) {
            exigerVersionCgu(donnees.cgu_version);
            depart.cgu_version = donnees.cgu_version;
          }
          if ('langue' in donnees) {
            exigerLangue(donnees.langue);
            depart.langue = donnees.langue;
          }
          // Rangées côté serveur : `additionalData` reste à la main du client.
          await addOAuthServerContext({ ...depart });
        }
        // Fermées tant que `FACTURX_INSCRIPTIONS` ne vaut pas `1` (config.ts) : avant tout le reste,
        // pour qu'aucun compte ne se crée ni qu'aucun courriel ne parte.
        if (ctx.path === '/sign-up/email' && !config.facturxInscriptions) {
          throw new APIError('FORBIDDEN', {
            code: 'INSCRIPTIONS_FERMEES',
            message: 'Les inscriptions sont fermées pour le moment.',
          });
        }
        // Le piège à robots : un champ `site_web` rempli répond comme une inscription qui attend sa
        // confirmation (le jeton de session n'est de toute façon pas rendu), sans rien créer ni envoyer.
        // Rempli ou vide, le champ ne va pas plus loin que ce crochet.
        let corps = ctx.body as Record<string, unknown> | undefined;
        if (ctx.path === '/sign-up/email' && estObjet(corps) && PIEGE in corps) {
          const { [PIEGE]: leurre, ...reste } = corps;
          if (typeof leurre === 'string' && leurre !== '') {
            const maintenant = new Date().toISOString();
            return ctx.json({
              token: null,
              user: {
                id: randomUUID(),
                email: typeof reste.email === 'string' ? reste.email.toLowerCase() : '',
                name: typeof reste.name === 'string' ? reste.name : '',
                image: null,
                emailVerified: false,
                createdAt: maintenant,
                updatedAt: maintenant,
              },
            });
          }
          corps = reste;
        }
        if (ctx.path === '/sign-up/email') {
          exigerVersionCgu((ctx.body as { cgu_version?: unknown } | undefined)?.cgu_version);
        }
        // La langue du compte : `fr` ou `en`. À l'inscription, la clé peut manquer (le compte n'en a
        // pas) ; présente, elle doit valoir `fr` ou `en` : `langue: null` est refusé (400 LANGUE).
        if (ECRIVENT_LA_LANGUE.has(ctx.path) && ctx.body && 'langue' in ctx.body) {
          exigerLangue((ctx.body as { langue?: unknown }).langue);
        }
        // La version des CGU est celle acceptée à l'inscription : le compte ne la change pas.
        if (ctx.path === '/update-user' && ctx.body && 'cgu_version' in ctx.body) {
          throw new APIError('BAD_REQUEST', {
            code: 'CGU_FIGEES',
            message: 'La version des CGU ne se change pas.',
          });
        }
        // Un nouveau mot de passe ne doit pas figurer dans une fuite connue. La connexion n'est pas
        // concernée (comptes repris de Supabase). Un mot de passe trop court n'est pas envoyé au
        // service : Better Auth le refuse ensuite. Une panne du service laisse passer (`estFuite`).
        const champ = NOUVEAU_MOT_DE_PASSE[ctx.path];
        const nouveau = champ ? corps?.[champ] : undefined;
        if (typeof nouveau === 'string' && nouveau.length >= LONGUEUR_MINIMALE) {
          if (await estFuite(nouveau)) {
            throw new APIError('BAD_REQUEST', {
              code: 'MOT_DE_PASSE_FUITE',
              message:
                'Ce mot de passe figure dans une fuite de données connue : choisissez-en un autre.',
            });
          }
        }
        if (corps !== ctx.body && corps) return { context: { body: corps } };
      }),
      after: createAuthMiddleware(async (ctx) => {
        const nouvelle = ctx.context.newSession;
        if (nouvelle) {
          ctx.setCookie(TEMOIN, '1', { ...ATTRIBUTS_TEMOIN, maxAge: DUREE_SESSION });
          if (ctx.path === '/sign-in/email') {
            const motDePasse = (ctx.body as { password?: unknown }).password;
            if (typeof motDePasse === 'string') {
              await convertirEmpreinte(nouvelle.user.id, motDePasse);
            }
          }
        }
        if (ctx.path === '/sign-out') {
          ctx.setCookie(TEMOIN, '', { ...ATTRIBUTS_TEMOIN, maxAge: 0 });
        }
        // Le jeton de session ne vit que dans le cookie `HttpOnly`. Better Auth le recopie dans le
        // corps de trois routes ouvertes (`SANS_JETON` : l'inscription, quand elle ouvre une session,
        // la connexion et `get-session`), où le JavaScript de la page le lirait : il en est retiré.
        // `list-sessions`, qui rend les jetons de toutes les sessions, est coupée (`ROUTES_COUPEES`).
        const rendu = ctx.context.returned;
        if (SANS_JETON.has(ctx.path) && estObjet(rendu)) {
          const { token: _, ...reste } = rendu;
          if (estObjet(reste.session)) {
            const { token: __, ...session } = reste.session;
            return ctx.json({ ...reste, session });
          }
          return ctx.json(reste);
        }
      }),
    },
  });

  const faux = essais.google;
  if (faux && config.google) {
    // Le point d'appui des tests : l'échange du code (`validateAuthorizationCode`, qui irait chez
    // Google) et la lecture du profil (`getUserInfo`, qui lirait le jeton d'identité) du fournisseur
    // déjà construit sont remplacés. Le reste du retour (état, PKCE, rattachement, session) est celui
    // de Better Auth. Ce `then` est inscrit avant toute requête, qui attend le même contexte.
    void auth.$context.then((contexte) => {
      const fournisseur = contexte.socialProviders.find((p) => p.id === 'google');
      if (!fournisseur) return;
      fournisseur.validateAuthorizationCode = async () => ({ accessToken: 'faux-google' });
      fournisseur.getUserInfo = async () => ({
        user: { email: faux.email, emailVerified: faux.emailVerifie },
        data: { sub: faux.id, email: faux.email, email_verified: faux.emailVerifie },
      });
    });
  }
  return auth;
}

export type Auth = ReturnType<typeof construire>;

const pools = new WeakMap<Auth, pg.Pool>();

export function creerAuth(config: Config, sql: Sql, envoyer: Envoyeur, essais: Essais = {}): Auth {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    options: '-c role=facturx_systeme',
    max: 5,
    idleTimeoutMillis: 20_000,
  });
  const auth = construire(config, pool, sql, envoyer, essais);
  pools.set(auth, pool);
  return auth;
}

/** Ferme le pool de Better Auth (arrêt du serveur, fin des tests). */
export async function fermerAuth(auth: Auth): Promise<void> {
  await pools.get(auth)?.end();
}

export interface Utilisateur {
  userId: string;
  email: string;
  confirme: boolean;
  /** La langue du compte (D76) : `fr`, `en`, ou `null` s'il n'en a pas. */
  langue: 'fr' | 'en' | null;
}

/**
 * L'utilisateur de la session que portent `headers` (le cookie), ou `undefined` (pas de cookie,
 * session expirée ou révoquée), et les `Set-Cookie` que Better Auth renvoie (session prolongée,
 * cookie effacé). Partagé par `session` (routes Hono) et `contexte` (fonctions `Request`).
 */
export async function lireSession(
  auth: Auth,
  headers: Headers,
): Promise<{ utilisateur: Utilisateur | undefined; cookies: string[] }> {
  const { headers: rendus, response } = await auth.api.getSession({
    headers,
    returnHeaders: true,
  });
  const cookies = rendus.getSetCookie();
  if (!response) return { utilisateur: undefined, cookies };
  return {
    utilisateur: {
      userId: response.user.id,
      email: response.user.email,
      confirme: response.user.emailVerified,
      langue:
        response.user.langue === 'fr' || response.user.langue === 'en'
          ? response.user.langue
          : null,
    },
    cookies,
  };
}

/**
 * L'utilisateur de la session de la requête, ou `undefined`. Les cookies que Better Auth renvoie
 * sont recopiés sur la réponse ; sans session, le cookie témoin est effacé aussi.
 */
export async function session(c: Context<EnvServeur>): Promise<Utilisateur | undefined> {
  const { utilisateur, cookies } = await lireSession(c.get('auth'), c.req.raw.headers);
  for (const v of cookies) c.header('set-cookie', v, { append: true });
  if (!utilisateur && getCookie(c, TEMOIN)) deleteCookie(c, TEMOIN, ATTRIBUTS_TEMOIN);
  return utilisateur;
}

/** Les routes de données : sans session, 401 `SESSION` ; sinon `c.get('utilisateur')`. */
export const exigerSession: MiddlewareHandler<EnvServeur> = async (c, next) => {
  const u = await session(c);
  if (!u) {
    return c.json(
      {
        code: 'SESSION' satisfies CodeErreur,
        message: 'Session absente ou expirée : reconnectez-vous.',
      },
      401,
    );
  }
  c.set('utilisateur', u);
  await next();
};
