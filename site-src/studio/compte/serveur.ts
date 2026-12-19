/**
 * Le client du serveur du compte (`/serveur/*`, sur l'origine du site) : une méthode typée par route,
 * sur `fetch`. Les modules du compte reçoivent un `Serveur`, ou le prennent par `serveurHttp()`.
 *
 * Contrat commun (voir `serveur/src/app.ts`) :
 *   - la session est le cookie `__Secure-facturx.session_token` (`HttpOnly`) : le script ne le voit
 *     jamais, `credentials: 'same-origin'` le joint, et le navigateur pose l'en-tête `Origin` que le
 *     serveur exige de toute requête autre que `GET` ou `HEAD` ;
 *   - un refus a toujours le format `{ code, message, details? }` : il lève `ErreurServeur`. Une
 *     session absente ou expirée donne 401 `SESSION`, partout. Quand rien n'a répondu (hors ligne,
 *     délai dépassé, réponse coupée), l'erreur a le statut 0 et le code `RESEAU` ;
 *   - une liste rend `{ lignes, suivant? }` : `suivant` est le curseur opaque de la page d'après
 *     (`?depuis=`). Chaque liste du `Serveur` rend sa page quand on l'appelle, et toutes ses pages par
 *     `.tout()` ;
 *   - un `DELETE` d'une ligne absente ou invisible répond 404 : les méthodes `supprimer…` le tiennent
 *     pour fait et rendent `false` (le serveur ne distingue pas « absent » de « d'une autre entreprise »).
 *
 * Ce module reste dans le navigateur : aucune API de Node, aucune dépendance. Les tests injectent
 * leur `fetch` (`serveurHttp(base, { fetch })`).
 */

// ---------- erreurs ----------

/**
 * Le refus du serveur, ou l'absence de réponse. `status` : celui de la réponse, 0 sans réponse ;
 * `code` : celui du corps (`SESSION`, `ANOMALIES`, `REGLE`…), `RESEAU` sans réponse, `INCONNU` quand le
 * corps n'est pas au format du serveur (une passerelle qui répond à sa place) ; `details` : tel quel.
 */
export class ErreurServeur extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ErreurServeur';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ---------- les formes des réponses ----------

/** Une page d'une liste : `suivant` manque à la dernière. */
export interface Page<T> {
  lignes: T[];
  suivant?: string;
}

/**
 * Une liste du serveur : appelée, elle rend une page (`depuis` : le `suivant` de la précédente) ;
 * `.tout()` suit les pages jusqu'à la dernière, et rend toutes les lignes.
 */
export interface Liste<T, F = Record<string, never>> {
  (filtres?: F & { depuis?: string }): Promise<Page<T>>;
  tout(filtres?: F): Promise<T[]>;
}

/** Une ligne telle que la base la rend (JSON : noms de colonnes, `bigint` en nombre, dates en ISO). */
export type Ligne = Record<string, unknown>;

/** `GET /serveur/compte`. */
export interface CompteServeur {
  userId: string;
  email: string;
  confirme: boolean;
  /** La langue du compte (D76), celle de ses courriels ; `null` s'il n'en a pas. */
  langue: 'fr' | 'en' | null;
  entrepriseId: string;
  /** La demande de suppression en vigueur (ISO), ou `null`. */
  suppressionDemandeeLe: string | null;
  /** Le compte a-t-il un mot de passe ? Faux pour un compte créé par Google seul. */
  motDePasse: boolean;
}

export interface Entreprise {
  profil: Ligne;
  apparence_defaut: Ligne | null;
}

export interface Numerotation {
  gabarit: string;
  prochain: number;
  annuelle: boolean;
  annee: number | null;
}

export interface ResumeBrouillon {
  id: string;
  version: number;
  modifie_le: string;
  numero: string | null;
  client: string | null;
}

export interface Brouillon {
  id: string;
  form: Ligne;
  appearance: Ligne | null;
  version: number;
}

export interface LigneClient {
  id: string;
  party: Ligne;
  nom: string;
  email: string | null;
  modifie_le: string;
}

export interface LigneProduit {
  id: string;
  fiche: Ligne;
  nom: string;
  modifie_le: string;
}

/** Les moyens de paiement que la base admet. */
export type MoyenPaiement = 'virement' | 'cheque' | 'especes' | 'carte' | 'prelevement' | 'autre';

export interface Paiement extends Ligne {
  id: string;
}

/** Une ligne de `suivi_factures` : toutes les colonnes, en snake_case. */
export interface LigneDeSuivi {
  facture_id: string;
  entreprise_id: string;
  numero: string;
  type_code: string;
  date_emission: string;
  date_echeance: string | null;
  client_id: string | null;
  client_nom: string;
  client_email: string | null;
  devise: string;
  ht: number;
  ttc: number;
  net_a_payer: number;
  encaisse: number;
  avoirs: number;
  reste_du: number;
  statut: string;
  jours_retard: number | null;
}

export interface FiltresDeSuivi {
  statut?: string[];
  client_id?: string;
  facture_id?: string;
  /** Bornes sur `date_emission`, puis sur `date_echeance` (`AAAA-MM-JJ`). */
  debut?: string;
  fin?: string;
  echeance_debut?: string;
  echeance_fin?: string;
  ordre?: 'emission' | 'retard' | 'echeance';
}

export interface LigneDeTableau {
  devise: string;
  facture_ht: number;
  encaisse: number;
  reste_a_encaisser: number;
  retard_montant: number;
  retard_nombre: number;
}

export interface FiltresDeFactures {
  /** Colonnes à rendre (liste blanche côté serveur) ; toutes sans cela. */
  colonnes?: string[];
  /** Ne rend que la facture émise depuis ce brouillon. */
  brouillon_id?: string;
}

/** Les tables de l'export (`GET /serveur/donnees/export/:table`). */
export type TableExport =
  | 'entreprises'
  | 'numerotation'
  | 'brouillons'
  | 'factures'
  | 'paiements'
  | 'relances'
  | 'membres'
  | 'clients'
  | 'produits';

/** Le mode d'une clé d'API : `live` émet de vraies factures, `test` des spécimens sans rien enregistrer. */
export type ModeCle = 'live' | 'test';

/** Une clé d'API telle que la rend le serveur : jamais la clé complète, seulement son préfixe. */
export interface CleApi {
  id: string;
  nom: string;
  mode: ModeCle;
  /** Les 12 premiers caractères de la clé (`fx_live_AbCd`). */
  prefixe: string;
  cree_le: string;
  derniere_utilisation_le: string | null;
  revoquee_le: string | null;
}

/** `GET /serveur/donnees/api` : l'offre, sa période (`AAAA-MM-JJ`) et ce qui en est consommé. */
export interface UsageApi {
  offre: string;
  periode_debut: string;
  periode_fin: string;
  factures: { quota: number; consommees: number };
  /** `quota` : `null`, les validations n'ont pas de plafond (D82). */
  validations: { quota: number | null; consommees: number };
  cles_live: { quota: number; actives: number };
}

export interface InfoFichier {
  chemin: string;
  taille: number;
  modifie_le: string;
}

/** Les options d'un appel : le délai au-delà duquel on renonce (alors `RESEAU`). */
export interface OptionsAppel {
  delaiMs?: number;
}

/**
 * Le corps d'une inscription : la version des CGU acceptées est exigée par le serveur (`AAAA-MM`).
 * `siteWeb` est le champ piège à robots, envoyé tel quel (`site_web`) : vide pour une personne.
 */
export interface Inscription {
  email: string;
  motDePasse: string;
  cguVersion: string;
  siteWeb: string;
}

/**
 * Ce que demande « Continuer avec Google » : `cguVersion` n'est donnée que depuis Créer un compte
 * (elle fait aussi `requestSignUp`) ; Google ne crée un compte que de ce volet.
 */
export interface DemandeGoogle {
  callbackURL: string;
  errorCallbackURL: string;
  cguVersion?: string;
  langue: 'fr' | 'en';
}

// ---------- l'interface ----------

/** Une méthode par route des tâches 5, 7, 9 et 10. */
export interface Serveur {
  // --- Better Auth (`/serveur/auth/*`) ; les courriels partent dans la langue du compte (D76) ---
  /**
   * `POST /auth/sign-up/email` : crée le compte, avec sa langue, et envoie le lien de confirmation.
   * Pas de session.
   */
  inscrire(inscription: Inscription, langue: 'fr' | 'en'): Promise<void>;
  /**
   * `POST /auth/sign-in/social` : l'adresse de Google où envoyer le navigateur. Ni `idToken`, ni
   * `scopes`, ni `additionalParams` : le serveur les refuse.
   */
  connexionGoogle(demande: DemandeGoogle): Promise<{ url: string; redirect: boolean }>;
  /** `GET /connexion/fournisseurs` (public) : lesquels sont actifs sur ce serveur. */
  fournisseurs(): Promise<{ google: boolean }>;
  /** `POST /auth/sign-in/email` : ouvre la session (cookies). 403 tant que l'adresse n'est pas confirmée. */
  connecter(identifiants: { email: string; motDePasse: string }): Promise<void>;
  /** `POST /auth/sign-out`. */
  deconnecter(): Promise<void>;
  /**
   * `POST /auth/verifier { jeton }` (le jeton reste hors de l'adresse, donc des journaux d'accès) :
   * confirme l'adresse (lien `confirmer`), envoie le second lien d'un changement d'adresse
   * (`changer-adresse`) ou fait changer l'adresse (`confirmer-adresse`). Pas de connexion automatique.
   */
  confirmerAdresse(jeton: string): Promise<void>;
  /** `POST /auth/send-verification-email` : un nouveau lien de confirmation (3 par minute au plus). */
  renvoyerConfirmation(email: string): Promise<void>;
  /** `POST /auth/request-password-reset`. */
  demanderReinitialisation(email: string): Promise<void>;
  /** `POST /auth/reset-password` : le jeton du lien `reinitialiser` ; 10 caractères au moins. */
  reinitialiser(jeton: string, nouveauMotDePasse: string): Promise<void>;
  /** `POST /auth/change-password`, connecté : les autres sessions du compte sont révoquées. */
  changerMotDePasse(ancien: string, nouveau: string): Promise<void>;
  /** `POST /auth/change-email`, connecté : le lien part à l'ancienne adresse (`changer-adresse`). */
  demanderChangementAdresse(nouvelleAdresse: string): Promise<void>;
  /** `POST /auth/update-user { langue }`, connecté : la langue du compte, celle de ses courriels. */
  changerLangue(langue: 'fr' | 'en'): Promise<void>;

  // --- compte, entreprise, numérotation ---
  /** `GET /compte` : 401 `SESSION` sans session. */
  lireCompte(): Promise<CompteServeur>;
  /** `POST /compte/suppression` : la date de la demande en vigueur après l'appel, ou `null`. */
  suppressionDuCompte(
    action: 'demander' | 'annuler',
  ): Promise<{ suppressionDemandeeLe: string | null }>;
  /** `GET /donnees/entreprise`. */
  lireEntreprise(): Promise<Entreprise>;
  /** `PATCH /donnees/entreprise` : au moins une clé. */
  modifierEntreprise(patch: {
    profil?: Ligne;
    apparence_defaut?: Ligne | null;
  }): Promise<Entreprise>;
  /** `GET /donnees/numerotation`. */
  lireNumerotation(): Promise<Numerotation>;
  /** `PATCH /donnees/numerotation` : un recul est refusé (409 `REGLE`, `NUMEROTATION_RECUL`). */
  modifierNumerotation(patch: {
    gabarit?: string;
    prochain?: number;
    annuelle?: boolean;
  }): Promise<Numerotation>;

  // --- brouillons ---
  /** `GET /donnees/brouillons`. */
  listerBrouillons: Liste<ResumeBrouillon>;
  /** `GET /donnees/brouillons/:id` : `undefined` si absent (404). */
  lireBrouillon(id: string): Promise<Brouillon | undefined>;
  /** `POST /donnees/brouillons/:id` : version 1 ; 409 `DOUBLON` si l'identifiant est pris. */
  creerBrouillon(id: string, b: { form: Ligne; appearance: Ligne | null }): Promise<Brouillon>;
  /** `PUT /donnees/brouillons/:id` : 409 `BROUILLON_MODIFIE` (`details.version`) si `version` est périmée. */
  enregistrerBrouillon(
    id: string,
    b: { form: Ligne; appearance: Ligne | null; version: number },
  ): Promise<{ version: number }>;
  /** `DELETE /donnees/brouillons/:id` : `false` s'il n'y était déjà plus. */
  supprimerBrouillon(id: string): Promise<boolean>;

  // --- clients et produits ---
  /** `GET /donnees/clients`. */
  listerClients: Liste<LigneClient>;
  /** `PUT /donnees/clients/:id` (upsert). */
  enregistrerClient(
    id: string,
    c: { party: Ligne; nom: string; email?: string | null; modifie_le?: string },
  ): Promise<LigneClient>;
  /** `DELETE /donnees/clients/:id` : `false` s'il n'y était déjà plus. */
  supprimerClient(id: string): Promise<boolean>;
  /** `GET /donnees/produits`. */
  listerProduits: Liste<LigneProduit>;
  /** `PUT /donnees/produits/:id` (upsert). */
  enregistrerProduit(
    id: string,
    p: { fiche: Ligne; nom: string; modifie_le?: string },
  ): Promise<LigneProduit>;
  /** `DELETE /donnees/produits/:id` : `false` s'il n'y était déjà plus. */
  supprimerProduit(id: string): Promise<boolean>;

  // --- factures et suivi ---
  /** `GET /donnees/factures` : lignes de `factures` (colonnes au choix). */
  listerFactures: Liste<Ligne, FiltresDeFactures>;
  /** `GET /donnees/factures/:id` : `undefined` si absente ou d'une autre entreprise (404). */
  lireFacture(id: string, colonnes?: string[]): Promise<Ligne | undefined>;
  /** `GET /donnees/factures/:id/pdf` : une URL signée de 60 secondes ; 404 `PDF_INDISPONIBLE` sans fichier. */
  urlPdf(factureId: string): Promise<{ url: string; expire_le: string }>;
  /** `GET /donnees/suivi`. */
  listerSuivi: Liste<LigneDeSuivi, FiltresDeSuivi>;
  /** `GET /donnees/tableau?debut=&fin=` : une ligne par devise, sans pagination. */
  lireTableau(periode: { debut: string; fin: string }): Promise<{ lignes: LigneDeTableau[] }>;
  /** `GET /donnees/factures/:id/paiements` (annulés compris). */
  listerPaiements(factureId: string): Promise<Paiement[]>;
  /** `POST /donnees/factures/:id/paiements` : les règles de la base sont des 409/422 `REGLE`. */
  enregistrerPaiement(
    factureId: string,
    p: { date: string; montant: number; moyen: MoyenPaiement; note?: string | null },
  ): Promise<Paiement>;
  /** `POST /donnees/paiements/:id/annulation` : 409 `REGLE` (`DEJA_ANNULE`) s'il l'est déjà. */
  annulerPaiement(paiementId: string): Promise<{ id: string; annule_le: string }>;
  /** `GET /donnees/factures/:id/relances`. */
  listerRelances(factureId: string): Promise<Ligne[]>;
  /** `GET /donnees/export/:table`. */
  exporterTable(table: TableExport): Liste<Ligne>;

  // --- les routes de comptes ---
  /** `POST /emettre` : `corps` est le JSON portable du brouillon ; 201 neuve, 200 rejouée. */
  emettre(corps: Blob | string, o?: OptionsAppel): Promise<{ id: string; numero: string }>;
  /** `POST /importer`. */
  importer(corps: Blob | string, o?: OptionsAppel): Promise<{ id: string; numero: string }>;
  /** `POST /relancer` : `incertain` quand l'envoi n'a pas pu être confirmé. */
  relancer(
    corps: {
      factureId: string;
      destinataire: string;
      objet: string;
      corps: string;
      /** La langue du texte : celle des libellés que le serveur ajoute (encadré, mention, pied). */
      langue?: 'fr' | 'en';
    },
    o?: OptionsAppel,
  ): Promise<{ id: string; niveau: number; incertain?: boolean }>;

  /** `GET /donnees/cles-api` : les clés (révoquées comprises), récentes d'abord. */
  clesApi(): Promise<CleApi[]>;
  /**
   * `POST /donnees/cles-api` : crée une clé ; la réponse porte la clé complète (`cle`), la seule fois
   * qu'elle est rendue. 402 `ABONNEMENT` (clés live de l'offre), 409 `REGLE` (10 clés actives),
   * 403 `NON_CONFIRME`, 400 `CORPS` (nom).
   */
  creerCleApi(nom: string, mode: ModeCle): Promise<CleApi & { cle: string }>;
  /** `POST /donnees/cles-api/:id/revocation` : révoque (idempotent) ; 404 si ce n'est pas une clé du compte. */
  revoquerCleApi(id: string): Promise<CleApi>;
  /** `GET /donnees/api` : l'offre et l'usage du mois. */
  usageApi(): Promise<UsageApi>;

  // --- fichiers de l'entreprise (logo, polices) ---
  /** `GET /donnees/fichiers`. */
  listerFichiers: Liste<InfoFichier>;
  /** `GET /donnees/fichiers/<chemin>` : les octets, ou `undefined` si absent (404). */
  lireFichier(chemin: string): Promise<Uint8Array | undefined>;
  /** `PUT /donnees/fichiers/<chemin>` : dépose ou remplace ; 400 `CHEMIN`, 413/422 `FICHIER`, 403 `SUPPRESSION`. */
  deposerFichier(chemin: string, octets: Uint8Array): Promise<InfoFichier>;
  /** `DELETE /donnees/fichiers/<chemin>` : `false` s'il n'y était déjà plus. */
  supprimerFichier(chemin: string): Promise<boolean>;
}

// ---------- les listes ----------

/** Plus de pages que cela : le curseur boucle, ou le compte est démesuré ; on s'arrête. */
const PAGES_MAX = 10_000;

/**
 * Une `Liste` à partir de la lecture d'une page (`depuis` et filtres → `Page`). Exportée : les tests
 * des modules qui reçoivent un `Serveur` simulé fabriquent leurs listes avec.
 */
export function faireListe<T, F = Record<string, never>>(
  page: (filtres: F & { depuis?: string }) => Promise<Page<T>>,
): Liste<T, F> {
  const lire = ((filtres?: F & { depuis?: string }) =>
    page((filtres ?? {}) as F & { depuis?: string })) as Liste<T, F>;
  lire.tout = async (filtres) => {
    const lignes: T[] = [];
    let depuis: string | undefined;
    for (let i = 0; i < PAGES_MAX; i++) {
      const p = await page({
        ...((filtres ?? {}) as F),
        ...(depuis === undefined ? {} : { depuis }),
      } as F & { depuis?: string });
      lignes.push(...p.lignes);
      if (p.suivant === undefined || p.suivant === depuis) return lignes;
      depuis = p.suivant;
    }
    throw new ErreurServeur(0, 'RESEAU', 'Liste interminable : le curseur ne finit pas.');
  };
  return lire;
}

// ---------- fetch ----------

type Valeur = string | number | boolean | string[] | undefined;

interface Appel {
  requete?: Record<string, Valeur>;
  /** Un objet : JSON. Un `Blob` ou un texte : tel quel, en JSON. Des octets : tels quels. */
  corps?: unknown;
  octets?: boolean;
  delaiMs?: number;
}

/** Le texte de l'adresse : `base` + `chemin`, la requête sans ses valeurs vides. */
function adresse(base: string, chemin: string, requete?: Record<string, Valeur>): string {
  const params = new URLSearchParams();
  for (const [nom, v] of Object.entries(requete ?? {})) {
    if (v === undefined) continue;
    const texte = Array.isArray(v) ? v.join(',') : String(v);
    if (texte !== '') params.set(nom, texte);
  }
  const suite = params.toString();
  return `${base}${chemin}${suite === '' ? '' : `?${suite}`}`;
}

const estObjet = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Le refus d'une réponse en échec, d'après son corps : le format du serveur, ou `INCONNU`. */
async function refusDe(reponse: Response): Promise<ErreurServeur> {
  const lu: unknown = await reponse.json().catch(() => undefined);
  if (estObjet(lu) && typeof lu.code === 'string') {
    const message = typeof lu.message === 'string' ? lu.message : '';
    return new ErreurServeur(reponse.status, lu.code, message, lu.details);
  }
  return new ErreurServeur(
    reponse.status,
    'INCONNU',
    `Réponse inattendue du serveur (${reponse.status}).`,
  );
}

/**
 * Le client `fetch` du serveur, à l'adresse `base` (`/serveur`, relative à l'origine du site).
 * `options.fetch` : le `fetch` à employer (les tests y mettent un jeu de cookies et l'`Origin`).
 */
export function serveurHttp(base = '/serveur', options: { fetch?: typeof fetch } = {}): Serveur {
  const adresseBase = base.replace(/\/+$/, '');

  /** Envoie la requête ; rend la réponse réussie, ou lève (`RESEAU` sans réponse). */
  async function envoyer(methode: string, chemin: string, appel: Appel = {}): Promise<Response> {
    const entetes: Record<string, string> = {};
    let corps: BodyInit | undefined;
    if (appel.corps !== undefined) {
      if (appel.octets) {
        corps = appel.corps as BodyInit;
        entetes['content-type'] = 'application/octet-stream';
      } else {
        corps =
          typeof appel.corps === 'string' || appel.corps instanceof Blob
            ? appel.corps
            : JSON.stringify(appel.corps);
        entetes['content-type'] = 'application/json';
      }
    }
    const controle = new AbortController();
    const minuterie =
      appel.delaiMs === undefined ? undefined : setTimeout(() => controle.abort(), appel.delaiMs);
    try {
      const reponse = await (options.fetch ?? fetch)(adresse(adresseBase, chemin, appel.requete), {
        method: methode,
        credentials: 'same-origin',
        headers: entetes,
        ...(corps === undefined ? {} : { body: corps }),
        signal: controle.signal,
      });
      if (!reponse.ok) throw await refusDe(reponse);
      return reponse;
    } catch (e) {
      if (e instanceof ErreurServeur) throw e;
      throw new ErreurServeur(0, 'RESEAU', e instanceof Error ? e.message : String(e));
    } finally {
      if (minuterie !== undefined) clearTimeout(minuterie);
    }
  }

  /** La réponse en JSON ; un corps coupé en route est une absence de réponse. */
  async function json<T>(methode: string, chemin: string, appel?: Appel): Promise<T> {
    const reponse = await envoyer(methode, chemin, appel);
    try {
      return (await reponse.json()) as T;
    } catch (e) {
      throw new ErreurServeur(0, 'RESEAU', e instanceof Error ? e.message : String(e));
    }
  }

  /** Comme `json`, sans rien lire du corps. */
  async function sans(methode: string, chemin: string, appel?: Appel): Promise<void> {
    const reponse = await envoyer(methode, chemin, appel);
    await reponse.body?.cancel().catch(() => undefined);
  }

  /** Un `GET` qui rend `undefined` pour un 404. */
  async function lireOuAbsent<T>(
    chemin: string,
    requete?: Record<string, Valeur>,
  ): Promise<T | undefined> {
    try {
      return await json<T>('GET', chemin, requete ? { requete } : undefined);
    } catch (e) {
      if (e instanceof ErreurServeur && e.status === 404) return undefined;
      throw e;
    }
  }

  /** Un `DELETE` : `false` pour un 404 (déjà absent). */
  async function supprimer(chemin: string): Promise<boolean> {
    try {
      await sans('DELETE', chemin);
      return true;
    } catch (e) {
      if (e instanceof ErreurServeur && e.status === 404) return false;
      throw e;
    }
  }

  /** Une liste paginée de `chemin`. */
  function liste<T, F = Record<string, never>>(chemin: string): Liste<T, F> {
    return faireListe<T, F>((filtres) =>
      json<Page<T>>('GET', chemin, { requete: filtres as Record<string, Valeur> }),
    );
  }

  /** Les identifiants et chemins vont dans l'adresse : encodés segment par segment. */
  const seg = (id: string): string => encodeURIComponent(id);

  /** Le chemin d'un fichier, segment par segment ; `.`, `..` et les segments vides sont refusés ici. */
  function cheminDeFichier(chemin: string): string {
    const segments = chemin.split('/');
    if (chemin === '' || segments.some((s) => s === '' || s === '.' || s === '..')) {
      throw new ErreurServeur(400, 'CHEMIN', 'Chemin de fichier refusé.');
    }
    return `/donnees/fichiers/${segments.map(seg).join('/')}`;
  }

  return {
    inscrire: ({ email, motDePasse, cguVersion, siteWeb }, langue) =>
      sans('POST', '/auth/sign-up/email', {
        corps: {
          email,
          password: motDePasse,
          name: '',
          cgu_version: cguVersion,
          langue,
          site_web: siteWeb,
        },
      }),
    connexionGoogle: ({ callbackURL, errorCallbackURL, cguVersion, langue }) =>
      json('POST', '/auth/sign-in/social', {
        corps: {
          provider: 'google',
          callbackURL,
          errorCallbackURL,
          ...(cguVersion === undefined ? {} : { requestSignUp: true }),
          additionalData: {
            ...(cguVersion === undefined ? {} : { cgu_version: cguVersion }),
            langue,
          },
        },
      }),
    fournisseurs: () => json('GET', '/connexion/fournisseurs'),
    connecter: ({ email, motDePasse }) =>
      sans('POST', '/auth/sign-in/email', { corps: { email, password: motDePasse } }),
    deconnecter: () => sans('POST', '/auth/sign-out', { corps: {} }),
    confirmerAdresse: (jeton) => sans('POST', '/auth/verifier', { corps: { jeton } }),
    renvoyerConfirmation: (email) =>
      sans('POST', '/auth/send-verification-email', { corps: { email } }),
    demanderReinitialisation: (email) =>
      sans('POST', '/auth/request-password-reset', { corps: { email } }),
    reinitialiser: (jeton, nouveauMotDePasse) =>
      sans('POST', '/auth/reset-password', {
        corps: { token: jeton, newPassword: nouveauMotDePasse },
      }),
    changerMotDePasse: (ancien, nouveau) =>
      sans('POST', '/auth/change-password', {
        corps: { currentPassword: ancien, newPassword: nouveau, revokeOtherSessions: true },
      }),
    demanderChangementAdresse: (nouvelleAdresse) =>
      sans('POST', '/auth/change-email', { corps: { newEmail: nouvelleAdresse } }),
    changerLangue: (langue) => sans('POST', '/auth/update-user', { corps: { langue } }),

    lireCompte: () => json('GET', '/compte'),
    suppressionDuCompte: (action) => json('POST', '/compte/suppression', { corps: { action } }),
    lireEntreprise: () => json('GET', '/donnees/entreprise'),
    modifierEntreprise: (patch) => json('PATCH', '/donnees/entreprise', { corps: patch }),
    lireNumerotation: () => json('GET', '/donnees/numerotation'),
    modifierNumerotation: (patch) => json('PATCH', '/donnees/numerotation', { corps: patch }),

    listerBrouillons: liste('/donnees/brouillons'),
    lireBrouillon: (id) => lireOuAbsent(`/donnees/brouillons/${seg(id)}`),
    creerBrouillon: (id, b) => json('POST', `/donnees/brouillons/${seg(id)}`, { corps: b }),
    enregistrerBrouillon: async (id, b) => {
      const { version } = await json<{ version: number }>('PUT', `/donnees/brouillons/${seg(id)}`, {
        corps: b,
      });
      return { version };
    },
    supprimerBrouillon: (id) => supprimer(`/donnees/brouillons/${seg(id)}`),

    listerClients: liste('/donnees/clients'),
    enregistrerClient: (id, c) => json('PUT', `/donnees/clients/${seg(id)}`, { corps: c }),
    supprimerClient: (id) => supprimer(`/donnees/clients/${seg(id)}`),
    listerProduits: liste('/donnees/produits'),
    enregistrerProduit: (id, p) => json('PUT', `/donnees/produits/${seg(id)}`, { corps: p }),
    supprimerProduit: (id) => supprimer(`/donnees/produits/${seg(id)}`),

    listerFactures: liste<Ligne, FiltresDeFactures>('/donnees/factures'),
    lireFacture: (id, colonnes) =>
      lireOuAbsent(`/donnees/factures/${seg(id)}`, colonnes ? { colonnes } : undefined),
    urlPdf: (factureId) => json('GET', `/donnees/factures/${seg(factureId)}/pdf`),
    listerSuivi: liste<LigneDeSuivi, FiltresDeSuivi>('/donnees/suivi'),
    lireTableau: ({ debut, fin }) => json('GET', '/donnees/tableau', { requete: { debut, fin } }),
    listerPaiements: (factureId) =>
      liste<Paiement>(`/donnees/factures/${seg(factureId)}/paiements`).tout(),
    enregistrerPaiement: (factureId, p) =>
      json('POST', `/donnees/factures/${seg(factureId)}/paiements`, { corps: p }),
    annulerPaiement: (paiementId) =>
      json('POST', `/donnees/paiements/${seg(paiementId)}/annulation`),
    listerRelances: (factureId) =>
      liste<Ligne>(`/donnees/factures/${seg(factureId)}/relances`).tout(),
    exporterTable: (table) => liste<Ligne>(`/donnees/export/${seg(table)}`),

    emettre: (corps, o) =>
      json('POST', '/emettre', { corps, ...(o?.delaiMs ? { delaiMs: o.delaiMs } : {}) }),
    importer: (corps, o) =>
      json('POST', '/importer', { corps, ...(o?.delaiMs ? { delaiMs: o.delaiMs } : {}) }),
    relancer: (corps, o) =>
      json('POST', '/relancer', { corps, ...(o?.delaiMs ? { delaiMs: o.delaiMs } : {}) }),

    clesApi: () => json('GET', '/donnees/cles-api'),
    creerCleApi: (nom, mode) => json('POST', '/donnees/cles-api', { corps: { nom, mode } }),
    revoquerCleApi: (id) => json('POST', `/donnees/cles-api/${seg(id)}/revocation`),
    usageApi: () => json('GET', '/donnees/api'),

    listerFichiers: liste('/donnees/fichiers'),
    lireFichier: async (chemin) => {
      try {
        const reponse = await envoyer('GET', cheminDeFichier(chemin));
        return new Uint8Array(await reponse.arrayBuffer());
      } catch (e) {
        if (e instanceof ErreurServeur) {
          if (e.status === 404) return undefined;
          throw e;
        }
        // Le corps s'est interrompu en route : pas de réponse.
        throw new ErreurServeur(0, 'RESEAU', e instanceof Error ? e.message : String(e));
      }
    },
    deposerFichier: (chemin, octets) =>
      json('PUT', cheminDeFichier(chemin), { corps: octets, octets: true }),
    supprimerFichier: (chemin) => supprimer(cheminDeFichier(chemin)),
  };
}
