/**
 * Le compte, côté navigateur : restaurer la session au démarrage, créer un compte, se connecter,
 * réinitialiser le mot de passe, changer d'adresse ou de mot de passe, se déconnecter. Tout passe par
 * le serveur du compte (`serveur.ts`, `/serveur/*`) ; la session est un cookie `HttpOnly` que le
 * script ne voit pas, et que révèle seul le cookie témoin `facturx_connecte` (`session.ts`).
 *
 * On n'arrive ici que par `import()` (main.tsx quand une session est probable ou qu'un lien de
 * courriel ramène, le dialogue de connexion sinon). Les erreurs du serveur sont traduites en phrases
 * de l'interface ; `connecter`, `inscrire` et `deconnecter` rechargent la page, qui repart d'une
 * session propre — sauf la reconnexion au même compte après une session expirée, qui garde la
 * saisie en cours là où elle est.
 */

import { type Strings, t } from '../i18n.js';
import { estDuCompte } from '../persistence.js';
import { indexedDbPersistence as local, storage, utiliser } from '../storage.js';
import {
  arreterLaConservation,
  type CompteUi,
  ecrituresNonPassees,
  enregistrerMaintenant,
  store,
  toast,
  ui,
} from '../store.js';
import { estReseau } from './erreurs.js';
import { clesDuNavigateur, type Miroir, persistenceCompte } from './persistence.js';
import { ErreurServeur, type Serveur, serveurHttp } from './serveur.js';
import {
  effacerRetourDeLien,
  oublierSession,
  type RetourDeLien,
  retourDeLien,
  sessionProbable,
  sessionSupabaseLaissee,
} from './session.js';

/** Version des CGU que l'utilisateur accepte en s'inscrivant ; le serveur refuse l'inscription sans elle. */
export const CGU_VERSION = '2026-12' as const;

/** Longueur minimale d'un mot de passe, à l'inscription et au changement (pas à la connexion). */
export const MOT_DE_PASSE_MIN = 10;

/** Au-delà, le démarrage renonce au compte plutôt que de retenir l'affichage du Studio. */
const DELAI_DEMARRAGE_MS = 10_000;

/** Le message d'un lien qui n'ouvre rien reste affiché assez longtemps pour être lu en entier. */
const DUREE_MESSAGE_LIEN_MS = 15_000;

/** Au-delà, la déconnexion n'attend plus les écritures : ce qui n'est pas parti est dit. */
const ATTENTE_ENVOIS_MS = 10_000;

/** Le message d'une saisie mise de côté reste le temps de lire, et de choisir de la rouvrir. */
const DUREE_MISE_DE_COTE_MS = 30_000;

/** Le client du serveur, créé au premier appel (un seul, sur l'origine du site). */
let instance: Serveur | undefined;
const serveur = (): Serveur => {
  instance ??= serveurHttp();
  return instance;
};

/** La langue du Studio, que le compte garde pour ses courriels (D76). */
const langue = (): 'fr' | 'en' => (t.lang === 'en' ? 'en' : 'fr');

/**
 * Inscrit dans le compte la langue du Studio quand elle diffère de la sienne (ou qu'il n'en a pas) :
 * le serveur écrit les courriels du compte dans cette langue. Lancé sans être attendu et sans rien
 * lever : l'échec n'est pas grave, le démarrage suivant recommence, et il ne doit ni le retarder ni
 * le casser.
 */
function alignerLangue(langueDuCompte: 'fr' | 'en' | null | undefined): void {
  if (langueDuCompte === langue()) return;
  Promise.resolve()
    .then(() => serveur().changerLangue(langue()))
    .catch(() => {});
}

/**
 * Ce que le démarrage a appris en route : la session existe-t-elle, a-t-il renoncé à attendre, une
 * session d'avant (témoin ou clé de supabase-js) est-elle perdue ?
 */
interface Etat {
  session: boolean;
  expire: boolean;
  perdue: boolean;
}

/**
 * Le compte de la session en cours, ou rien. Le cookie témoin présent mais la session refusée
 * (401), ou la session que supabase-js a laissée (d'avant la sortie de Supabase, que le serveur ne
 * connaît pas) : la session est perdue. Témoin et clé sont effacés, et `etat.perdue` le retient pour
 * que `demarrer` le dise. Une panne du serveur ne dit rien de la session : le témoin reste.
 */
async function lire(etat: Etat): Promise<CompteUi | undefined> {
  if (!sessionProbable()) {
    if (sessionSupabaseLaissee()) {
      etat.perdue = true;
      oublierSession();
    }
    return undefined;
  }
  let compte: Awaited<ReturnType<Serveur['lireCompte']>>;
  try {
    compte = await serveur().lireCompte();
  } catch (e) {
    if (e instanceof ErreurServeur && e.status === 401) {
      etat.perdue = true;
      oublierSession();
    }
    return undefined;
  }
  etat.session = true;
  // Ici et non dans `connecter` : la connexion recharge la page, ce qui couperait l'appel.
  alignerLangue(compte.langue);
  return {
    email: compte.email,
    confirme: compte.confirme,
    entrepriseId: compte.entrepriseId,
    motDePasse: compte.motDePasse,
    suppressionDemandeeLe: compte.suppressionDemandeeLe ?? undefined,
    session: 'active',
  };
}

/** Le jeton du lien de réinitialisation, gardé en mémoire le temps de choisir le nouveau mot de passe. */
let jetonDeReinitialisation: string | undefined;

/** Dit pourquoi un lien n'a rien fait : périmé ou déjà servi, ou un serveur qui ne répond pas. */
function direLienEnEchec(e: unknown): void {
  const phrases = t.compte;
  if (estReseau(e)) toast(phrases.errors.network, 'error', DUREE_MESSAGE_LIEN_MS);
  else if (e instanceof ErreurServeur && e.status === 429) {
    toast(phrases.errors.rateLimit, 'error', DUREE_MESSAGE_LIEN_MS);
  } else if (e instanceof ErreurServeur && e.status >= 400 && e.status < 500) {
    toast(phrases.link.expired, 'error', DUREE_MESSAGE_LIEN_MS);
  } else toast(phrases.errors.other, 'error', DUREE_MESSAGE_LIEN_MS);
}

/**
 * Traite le lien d'un courriel (le jeton vient du fragment de l'adresse, jamais d'une requête) :
 * confirmer l'adresse, faire les deux temps d'un changement d'adresse, ou ouvrir le formulaire du nouveau
 * mot de passe. Le jeton part au serveur par `fetch` ; aucune navigation ne le porte. Ne lève jamais.
 */
async function suivreLien(retour: RetourDeLien): Promise<void> {
  const phrases = t.compte.link;
  if (retour.action === 'google-erreur') {
    // Aucun compte : la porte d'entrée est le volet Créer un compte ; sinon on reprend la connexion.
    ui({
      connexion: retour.code === 'AUCUN_COMPTE' ? 'inscription' : 'connexion',
      avisConnexion: { google: retour.code },
    });
    return;
  }
  if (retour.action === 'reinitialiser') {
    jetonDeReinitialisation = retour.jeton;
    ui({ connexion: 'nouveau' });
    return;
  }
  try {
    await serveur().confirmerAdresse(retour.jeton);
  } catch (e) {
    direLienEnEchec(e);
    return;
  }
  const dit = {
    confirmer: phrases.confirmee,
    'changer-adresse': phrases.autreAdresse,
    'confirmer-adresse': phrases.adresseChangee,
  }[retour.action];
  toast(dit, 'info', DUREE_MESSAGE_LIEN_MS);
}

/**
 * Relève la session, l'entreprise du compte, met la conservation du serveur derrière `storage` et
 * renseigne `ui.compte`. Sans session, ou si le serveur ne répond pas, ne renvoie rien : le Studio
 * démarre alors en mode local. Une session d'avant que le serveur ne reconnaît plus (le témoin et un
 * 401, ou la clé de supabase-js) n'y passe pas en silence : la connexion s'ouvre et dit que la
 * session a expiré ; la fermer laisse le Studio en mode local. Un lien de courriel est traité
 * d'abord, puis effacé de l'adresse. Ne lève jamais.
 */
export async function demarrer(): Promise<CompteUi | undefined> {
  const retour = retourDeLien();
  const etat: Etat = { session: false, expire: false, perdue: false };
  let minuterie: ReturnType<typeof setTimeout> | undefined;
  const delai = new Promise<undefined>((resolve) => {
    minuterie = setTimeout(() => {
      etat.expire = true;
      resolve(undefined);
    }, DELAI_DEMARRAGE_MS);
  });
  try {
    const compte = await Promise.race([
      (async () => {
        if (retour) await suivreLien(retour);
        return lire(etat);
      })(),
      delai,
    ]);
    if (compte) {
      // Entreprise, brouillons, clients, catalogue, fichiers : tout va désormais au serveur.
      utiliser(
        persistenceCompte(serveur(), compte.entrepriseId, {
          surSaisieMiseDeCote: direSaisieMiseDeCote,
        }),
      );
      ui({ compte });
    } else if (etat.perdue && retour?.action !== 'google-erreur') {
      // L'avis d'un retour de Google passe avant : il dit ce que la personne vient de tenter.
      ui({ connexion: 'connexion', avisConnexion: 'session-expiree' });
    }
    return compte;
  } catch {
    return undefined;
  } finally {
    clearTimeout(minuterie);
    if (retour) effacerRetourDeLien();
  }
}

/**
 * Une saisie que le serveur n'avait pas reçue a été mise de côté (le miroir du brouillon était
 * illisible au démarrage), ou l'était déjà : le Studio le dit, et propose de la rouvrir
 * comme un nouveau brouillon (`compte/brouillons.tsx`, chargé à ce moment-là).
 */
export function direSaisieMiseDeCote(): void {
  const phrases = t.compte.conservation;
  toast(phrases.miseDeCote, 'info', DUREE_MISE_DE_COTE_MS, {
    label: phrases.rouvrirMiseDeCote,
    run: () => import('./brouillons.js').then((m) => m.reprendreLaSaisieMiseDeCote()),
  });
}

// ---------- authentification ----------

/** Le code d'erreur de Better Auth (ou du serveur) → la phrase de l'interface. */
const ERREURS: Record<string, keyof Strings['compte']['errors']> = {
  INVALID_EMAIL_OR_PASSWORD: 'credentials',
  EMAIL_NOT_VERIFIED: 'notConfirmed',
  USER_ALREADY_EXISTS: 'exists',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'exists',
  PASSWORD_TOO_SHORT: 'tooShort',
  PASSWORD_TOO_LONG: 'weak',
  INVALID_EMAIL: 'invalidEmail',
  // Le serveur ferme les inscriptions jusqu'à la réouverture de la bascule (`FACTURX_INSCRIPTIONS`).
  INSCRIPTIONS_FERMEES: 'signupClosed',
  // Le mot de passe figure dans une fuite connue (Have I Been Pwned, côté serveur).
  MOT_DE_PASSE_FUITE: 'fuite',
  // Le mot de passe actuel, au changement de mot de passe.
  INVALID_PASSWORD: 'currentWrong',
  // La session manque ou a expiré : seul ce code (jamais un mot de passe refusé) le dit.
  SESSION: 'session',
  UNAUTHORIZED: 'session',
  SESSION_EXPIRED: 'session',
  // Better Auth demande une connexion récente pour une opération sensible.
  SESSION_NOT_FRESH: 'reauth',
};

/**
 * Une phrase de l'interface pour l'erreur du serveur (jamais son texte). Un mot de passe refusé à la
 * connexion (401 `INVALID_EMAIL_OR_PASSWORD`) n'est pas une session expirée : seul le code `SESSION` en est une.
 */
function erreur(cause: unknown): Error {
  const phrases = t.compte.errors;
  if (!(cause instanceof ErreurServeur)) return new Error(phrases.other);
  if (cause.code === 'RESEAU') return new Error(phrases.network);
  if (cause.code === 'INVALID_TOKEN' || cause.code === 'TOKEN_EXPIRED') {
    return new Error(t.compte.link.expired);
  }
  const cle = ERREURS[cause.code];
  if (cle) return new Error(phrases[cle]);
  if (cause.status === 429) return new Error(phrases.rateLimit);
  return new Error(phrases.other);
}

/** Refuse un mot de passe de moins de 10 caractères, avant que rien ne parte au serveur. */
function exigerLongueur(motDePasse: string): void {
  if (motDePasse.length < MOT_DE_PASSE_MIN) throw new Error(t.compte.errors.tooShort);
}

/**
 * Crée le compte. Le serveur refuse l'inscription sans la version des CGU. Renvoie `confirmation` :
 * un courriel est parti (y compris pour une adresse déjà connue, afin de ne pas révéler qui a un
 * compte) et la session ne s'ouvre qu'après la confirmation. 10 caractères au moins pour le mot de
 * passe. `siteWeb` est le champ piège à robots : vide pour une personne, envoyé tel quel.
 */
export async function inscrire(
  email: string,
  motDePasse: string,
  cguVersion: typeof CGU_VERSION,
  siteWeb: string,
): Promise<'confirmation' | 'connecte'> {
  exigerLongueur(motDePasse);
  try {
    await serveur().inscrire({ email, motDePasse, cguVersion, siteWeb }, langue());
  } catch (e) {
    throw erreur(e);
  }
  return 'confirmation';
}

/** Le seul site où « Continuer avec Google » envoie le navigateur, quoi que réponde le serveur. */
const ORIGINE_GOOGLE = 'https://accounts.google.com/';

/** Google est-il actif sur ce serveur ? Faux si le serveur ne répond pas : le bouton reste absent. */
export async function googleDisponible(): Promise<boolean> {
  try {
    return (await serveur().fournisseurs()).google === true;
  } catch {
    return false;
  }
}

/**
 * Envoie le navigateur chez Google. `inscription` porte les CGU (et `requestSignUp`) : Google ne crée
 * un compte que depuis Créer un compte. Au retour, Google ramène à l'adresse du Studio dans la langue
 * courante ; un échec passe par le relais du serveur, qui le rend en `#action=google-erreur`. L'adresse
 * rendue par le serveur n'est suivie que si elle est chez Google. Lève avec une phrase de l'interface.
 */
export async function continuerAvecGoogle(mode: 'connexion' | 'inscription'): Promise<void> {
  const studio = `${globalThis.location.origin}${t.lang === 'en' ? '/en/studio/' : '/studio/'}`;
  let url: string;
  try {
    ({ url } = await serveur().connexionGoogle({
      callbackURL: studio,
      errorCallbackURL: `/serveur/connexion/retour?langue=${langue()}`,
      ...(mode === 'inscription' ? { cguVersion: CGU_VERSION } : {}),
      langue: langue(),
    }));
  } catch (e) {
    throw erreur(e);
  }
  if (typeof url !== 'string' || !url.startsWith(ORIGINE_GOOGLE)) {
    throw new Error(t.compte.errors.other);
  }
  globalThis.location.assign(url);
}

/**
 * Ouvre la session, puis recharge la page. Après une session expirée, la reconnexion au même compte
 * ne recharge rien : la session redevient active, et `store.ts` envoie ce que le serveur avait
 * refusé, saisie comprise. Un autre compte recharge, et repart avec ses propres données. Aucune
 * longueur minimale ici : un compte repris de Supabase peut avoir un mot de passe de 6 caractères.
 */
export async function connecter(email: string, motDePasse: string): Promise<void> {
  try {
    await serveur().connecter({ email, motDePasse });
  } catch (e) {
    throw erreur(e);
  }
  const compte = store.get().ui.compte;
  if (compte?.session === 'expiree') {
    const memeCompte = await serveur()
      .lireCompte()
      .then(
        (c) => c.entrepriseId === compte.entrepriseId,
        () => false,
      );
    if (memeCompte) {
      ui({ compte: { ...compte, session: 'active' }, connexion: undefined });
      return;
    }
  }
  location.reload();
}

/** Renvoie le courriel de confirmation de l'adresse du compte (spec § 13, `NON_CONFIRME`). */
export async function renvoyerConfirmation(email: string): Promise<void> {
  try {
    await serveur().renvoyerConfirmation(email);
  } catch (e) {
    throw erreur(e);
  }
}

/** Envoie le lien de réinitialisation ; la réponse est la même que l'adresse ait un compte ou non. */
export async function reinitialiser(email: string): Promise<void> {
  try {
    await serveur().demanderReinitialisation(email);
  } catch (e) {
    throw erreur(e);
  }
}

/**
 * Enregistre le nouveau mot de passe choisi après un lien de réinitialisation (le jeton du lien, gardé
 * en mémoire par `demarrer`). Le jeton ne sert qu'une fois : réussi, il est oublié ; un jeton refusé
 * (périmé, déjà servi) dit qu'il faut redemander un lien. Les sessions du compte sont fermées.
 */
export async function reinitialiserAvecLien(motDePasse: string): Promise<void> {
  const jeton = jetonDeReinitialisation;
  if (!jeton) throw new Error(t.compte.link.expired);
  exigerLongueur(motDePasse);
  try {
    await serveur().reinitialiser(jeton, motDePasse);
  } catch (e) {
    // Un 429 n'invalide pas le jeton : on peut réessayer.
    if (e instanceof ErreurServeur && e.status >= 400 && e.status < 500 && e.status !== 429) {
      jetonDeReinitialisation = undefined;
    }
    throw erreur(e);
  }
  jetonDeReinitialisation = undefined;
}

// ---------- adresse et mot de passe ----------

/**
 * Demande le changement d'adresse du compte. Rien ne change tant qu'il n'est pas confirmé : le serveur
 * envoie un lien à l'adresse actuelle, qui en envoie un second à la nouvelle ; l'adresse affichée reste
 * celle d'aujourd'hui. Lève avec une phrase de l'interface.
 */
export async function changerAdresse(email: string): Promise<void> {
  const nouvelle = email.trim();
  const actuelle = store.get().ui.compte?.email ?? '';
  if (!nouvelle) throw new Error(t.compte.motDePasse.adresseManquante);
  if (nouvelle.toLowerCase() === actuelle.toLowerCase()) {
    throw new Error(t.compte.motDePasse.memeAdresse);
  }
  try {
    // La langue part avec l'adresse : les courriels du changement la lisent déjà.
    await serveur().changerLangue(langue());
    await serveur().demanderChangementAdresse(nouvelle);
  } catch (e) {
    throw erreur(e);
  }
}

/**
 * Change le mot de passe du compte connecté (il faut donner l'actuel) ; les autres sessions du compte
 * sont fermées. 10 caractères au moins : en dessous, rien n'est envoyé. Lève avec une phrase de l'interface.
 */
export async function changerMotDePasse(motDePasse: string, actuel: string): Promise<void> {
  exigerLongueur(motDePasse);
  try {
    await serveur().changerMotDePasse(actuel, motDePasse);
  } catch (e) {
    throw erreur(e);
  }
}

// ---------- déconnexion ----------

/** Ce qu'une clé d'écriture du magasin désigne, pour le dire à l'utilisateur. */
function elementDe(cle: string): string {
  const elements = t.compte.deconnexion.elements;
  if (cle === 'draft' || cle === 'company' || cle === 'numbering') return elements[cle];
  if (cle === 'appearance-default') return elements.apparence;
  const prefixe = cle.split(':')[0];
  if (prefixe === 'clients' || prefixe === 'products' || prefixe === 'files') {
    return elements[prefixe];
  }
  return elements.autre;
}

/**
 * Envoie ce qui attendait, au plus `ATTENTE_ENVOIS_MS`, puis dit ce qui n'a pas atteint le serveur :
 * les écritures du magasin restées en échec, et la saisie du brouillon que le miroir de ce
 * navigateur garde sans que le serveur l'ait reçue (y compris quand la conservation ne tourne pas :
 * serveur injoignable au démarrage, écran d'un compte en suppression), et les saisies mises de côté
 * (`verifierMiroir`). Un miroir illisible n'est pas compté : IndexedDB ne répond pas, et rien n'y sera
 * effacé non plus.
 */
async function ceQuiNEstPasParti(entrepriseId: string): Promise<string[]> {
  let minuterie: ReturnType<typeof setTimeout> | undefined;
  const fini = await Promise.race([
    enregistrerMaintenant().then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      minuterie = setTimeout(() => resolve(false), ATTENTE_ENVOIS_MS);
    }),
  ]);
  clearTimeout(minuterie);
  const cles = ecrituresNonPassees();
  const ici = clesDuNavigateur(entrepriseId);
  const [miroir, abri] = await Promise.all([
    local.get<Miroir>(ici.miroir).catch(() => undefined),
    local.get<unknown>(ici.abri).catch(() => undefined),
  ]);
  if (miroir && !miroir.envoye) cles.unshift('draft');
  const elements = [...new Set(cles.map(elementDe))];
  if (Array.isArray(abri) && abri.length > 0) {
    elements.push(t.compte.deconnexion.elements.miseDeCote);
  }
  if (!fini) elements.push(t.compte.deconnexion.elements.enCours);
  return elements;
}

/**
 * Efface de ce navigateur ce que le compte y gardait (relevé aux tâches 15 et 16) : le miroir du
 * brouillon, son identifiant, la vue affichée, les valeurs locales (`kv-compte-*`) et les saisies
 * mises de côté. Les données du
 * Studio sans compte, celles d'un autre compte, et la marque d'import (`import-local-*`, Ruling 61)
 * restent : la marque décrit les données de ce navigateur — elles y restent tant que l'utilisateur
 * ne demande pas à les effacer (spec § 10) — et l'effacer ferait reproposer l'import, oublierait un
 * refus, et reprendrait une seconde fois le même brouillon local. Ne lève pas.
 */
async function oublierCeNavigateur(entrepriseId: string): Promise<void> {
  const cles = Object.values(clesDuNavigateur(entrepriseId));
  await Promise.all(cles.map((cle) => local.remove('kv', cle).catch(() => undefined)));
}

/**
 * Se déconnecter, sur un poste qui peut être partagé : une fois parties les écritures en attente,
 * la conservation s'arrête et les données du compte quittent ce navigateur. Ce qui n'a pas atteint
 * le serveur est d'abord dit : sans l'accord de l'utilisateur, rien n'est effacé et la session reste
 * ouverte. Puis la session de ce navigateur seulement se termine (les autres appareils restent
 * connectés), et la page se recharge, quoi que réponde le serveur : le cookie témoin est effacé
 * d'ici même. Sortir à moitié (menu du compte affiché, session perdue) serait pire que de ne pas
 * avoir révoqué la session côté serveur, qui expire seule. Rien ne lève.
 */
export async function deconnecter(): Promise<void> {
  const entrepriseId = store.get().ui.compte?.entrepriseId;
  if (entrepriseId) {
    toast(t.compte.deconnexion.enCours, 'info', ATTENTE_ENVOIS_MS);
    const restes = await ceQuiNEstPasParti(entrepriseId);
    if (store.get().ui.toast?.text === t.compte.deconnexion.enCours) ui({ toast: undefined });
    if (restes.length > 0 && !confirm(t.compte.deconnexion.nonEnvoye(restes))) return;
    arreterLaConservation();
    if (estDuCompte(storage)) {
      // Une écriture du brouillon encore en file réécrirait le miroir après l'effacement.
      let minuterie: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        storage.envoisTermines().catch(() => undefined),
        new Promise((fin) => {
          minuterie = setTimeout(fin, ATTENTE_ENVOIS_MS);
        }),
      ]);
      clearTimeout(minuterie);
    }
    await oublierCeNavigateur(entrepriseId);
  }
  try {
    await serveur().deconnecter();
  } catch {
    // Serveur injoignable : la session n'est pas révoquée, elle expirera seule ; on sort quand même.
  } finally {
    oublierSession();
    location.reload();
  }
}
