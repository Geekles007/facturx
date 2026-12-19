/**
 * Faut-il charger le code du compte ? Ce module en décide, et ne doit donc rien importer du code du
 * compte : le Studio sans compte ne télécharge ni `serveur.ts` ni `compte/index.ts`.
 */

/**
 * Vrai si ce site a été construit avec un compte (`FACTURX_COMPTE=1`, voir `scripts/build-site.mjs`,
 * qui l'injecte comme `__FACTURX_COMPTE__`) ; même règle dans `scripts/publier-site.mjs`.
 */
export function compteActif(): boolean {
  return __FACTURX_COMPTE__;
}

/** Le cookie témoin que le serveur pose à la connexion (non `HttpOnly`) : `facturx_connecte=1`. */
const TEMOIN = 'facturx_connecte';

/** La clé de `localStorage` où `supabase-js` conservait la session : `sb-<projet>-auth-token`. */
const estCleDeSession = (cle: string): boolean =>
  cle.startsWith('sb-') && cle.endsWith('-auth-token');

/**
 * Vrai si une session a probablement été ouverte par ce navigateur : le cookie témoin est là. Le cookie
 * de la session elle-même est `HttpOnly`, et le script ne le voit pas ; le témoin peut survivre à une
 * session expirée (le serveur l'efface au premier refus), d'où « probablement ». Sans lui, le Studio
 * reste local. Un accès refusé vaut « pas de session ».
 */
export function sessionProbable(): boolean {
  try {
    return globalThis.document.cookie.split(';').some((c) => c.trim() === `${TEMOIN}=1`);
  } catch {
    // Pas de `document` (hors d'un navigateur) ou cookies refusés : pas de compte.
    return false;
  }
}

/**
 * Vrai si `supabase-js` a laissé sa session dans `localStorage` (`sb-<projet>-auth-token`) : ce
 * navigateur était connecté avant la sortie de Supabase. Cette session ne vaut rien auprès du serveur
 * (ruling R33) : le Studio le dit une fois, puis la clé est retirée (`oublierSession`). Faux quand le
 * stockage manque ou refuse l'accès.
 */
export function sessionSupabaseLaissee(): boolean {
  try {
    const stockage = globalThis.localStorage;
    if (!stockage) return false;
    for (let i = 0; i < stockage.length; i++) {
      const cle = stockage.key(i);
      if (cle && estCleDeSession(cle)) return true;
    }
  } catch {
    // Stockage bloqué : rien à lire.
  }
  return false;
}

/**
 * Efface le cookie témoin, et la session que `supabase-js` a pu laisser dans `localStorage` (d'avant la
 * sortie de Supabase) : la déconnexion ne dépend pas du serveur. Le cookie de la session est
 * `HttpOnly` : seul le serveur l'efface (`deconnecter`).
 */
export function oublierSession(): void {
  try {
    // biome-ignore lint/suspicious/noDocumentCookie: l'API Cookie Store manque à Firefox et Safari ; l'écriture est celle d'une suppression.
    globalThis.document.cookie = `${TEMOIN}=; Max-Age=0; Path=/; SameSite=Strict; Secure`;
  } catch {
    // Rien de plus à faire : le rechargement qui suit reprend sans compte ou redemande la connexion.
  }
  try {
    const stockage = globalThis.localStorage;
    if (!stockage) return;
    const cles: string[] = [];
    for (let i = 0; i < stockage.length; i++) {
      const cle = stockage.key(i);
      if (cle && estCleDeSession(cle)) cles.push(cle);
    }
    for (const cle of cles) stockage.removeItem(cle);
  } catch {
    // Stockage bloqué (navigation privée stricte) : il n'y a rien à retirer que l'on puisse lire.
  }
}

/** Les actions que portent les liens des courriels du serveur (`serveur/src/auth/index.ts`). */
export type ActionDeLien = 'confirmer' | 'reinitialiser' | 'changer-adresse' | 'confirmer-adresse';

/** Les raisons pour lesquelles le relais de Google ramène au Studio (`/serveur/connexion/retour`). */
export const CODES_GOOGLE = [
  'ANNULE',
  'AUCUN_COMPTE',
  'INSCRIPTIONS_FERMEES',
  'ADRESSE_NON_VERIFIEE',
  'ETAT',
  'AUTRE',
] as const;
export type CodeGoogle = (typeof CODES_GOOGLE)[number];

/**
 * Ce qu'un retour apporte : un lien de courriel (l'action, son jeton, et la langue du courriel), ou
 * l'échec d'une connexion Google (son code, sans jeton).
 */
export type RetourDeLien =
  | { action: ActionDeLien; jeton: string; langue: 'fr' | 'en' }
  | { action: 'google-erreur'; code: CodeGoogle; langue: 'fr' | 'en' };

const ACTIONS: readonly string[] = [
  'confirmer',
  'reinitialiser',
  'changer-adresse',
  'confirmer-adresse',
];

/** Les noms que les retours mettent dans le fragment de l'adresse. */
const PARAMETRES_DE_RETOUR = ['action', 'jeton', 'langue', 'code'];

/**
 * Le retour d'un lien reçu par courriel : `#action=…&jeton=…&langue=…`. Le jeton est dans le
 * fragment, que le navigateur n'envoie pas : il ne figure dans aucun journal d'accès du site. Rien
 * pour une adresse ordinaire, ni pour une action inconnue ou sans jeton (hors `google-erreur`, qui n'en a pas : sans code connu, il vaut `AUTRE`). Ne retire rien de l'adresse :
 * `effacerRetourDeLien` le fait une fois le lien traité.
 */
export function retourDeLien(): RetourDeLien | undefined {
  try {
    const fragment = new URLSearchParams(globalThis.location.hash.slice(1));
    const action = fragment.get('action');
    const jeton = fragment.get('jeton');
    const langue = fragment.get('langue') === 'en' ? 'en' : 'fr';
    if (action === 'google-erreur') {
      const code = fragment.get('code') as CodeGoogle;
      return { action, code: CODES_GOOGLE.includes(code) ? code : 'AUTRE', langue };
    }
    if (!action || !ACTIONS.includes(action) || !jeton) return undefined;
    return { action: action as ActionDeLien, jeton, langue };
  } catch {
    // Hors d'un navigateur : aucun lien n'a ramené ici.
  }
  return undefined;
}

/**
 * Le lien « Créer un compte gratuit » de l'accueil ouvre le Studio sur `?compte=creer` : vrai si
 * c'est le cas. Le paramètre (quelle que soit sa valeur) quitte l'adresse dès qu'il est lu : un
 * rechargement ou un lien copié ne rouvrent pas le dialogue. Le dialogue de connexion reste chargé à
 * la demande (main.tsx n'y fait que poser `ui.connexion`). Faux hors d'un navigateur.
 */
export function creationDemandee(): boolean {
  try {
    const url = new URL(globalThis.location.href);
    if (!url.searchParams.has('compte')) return false;
    const demandee = url.searchParams.get('compte') === 'creer';
    url.searchParams.delete('compte');
    globalThis.history.replaceState(globalThis.history.state, '', url.href);
    return demandee;
  } catch {
    return false;
  }
}

/**
 * Retire de l'adresse l'action, le jeton, la langue et le code du lien, une fois traités : un rechargement, un
 * favori ou l'historique ne les rejouent pas, et le jeton ne reste pas affiché. Une ancre ordinaire du
 * fragment reste.
 */
export function effacerRetourDeLien(): void {
  try {
    const url = new URL(globalThis.location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (!PARAMETRES_DE_RETOUR.some((nom) => fragment.has(nom))) return;
    for (const nom of PARAMETRES_DE_RETOUR) fragment.delete(nom);
    const reste = fragment.toString();
    url.hash = reste;
    globalThis.history.replaceState(globalThis.history.state, '', url.href);
  } catch {
    // Hors d'un navigateur, ou historique indisponible : l'adresse garde son fragment.
  }
}
