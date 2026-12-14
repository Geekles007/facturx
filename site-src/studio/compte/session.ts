/**
 * Faut-il charger le code du compte ? Ce module en décide, et ne doit donc rien importer du code du
 * compte : le Studio sans compte ne télécharge ni `serveur.ts` ni `compte/index.ts`.
 */

/**
 * Vrai si ce site a été construit avec un compte (`FACTURX_COMPTE=1`, voir `scripts/build-site.mjs`,
 * qui l'injecte comme `__FACTURX_COMPTE__`). Pendant la sortie de Supabase, un projet Supabase
 * renseigné l'offre encore (même règle dans `scripts/publier-site.mjs`).
 */
export function compteActif(): boolean {
  return __FACTURX_COMPTE__ || (__FACTURX_SUPABASE_URL__ !== '' && __FACTURX_SUPABASE_KEY__ !== '');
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

/** Le fragment que Supabase met après le premier des deux liens d'un changement d'adresse. */
const CONFIRMATION_PARTIELLE = /[#&]message=Confirmation(?:\+|%20)link(?:\+|%20)accepted/i;

/**
 * Nature du retour d'un lien reçu par e-mail (confirmation, réinitialisation, changement
 * d'adresse) : `code` quand Supabase renvoie le code du flux PKCE, `erreur` quand le lien est
 * périmé ou invalide, `message` pour le premier des deux liens d'un changement d'adresse —
 * Supabase le dit, en anglais, dans le fragment (`#message=Confirmation link accepted…`) ; un
 * autre `message` n'en est pas un, et ne fait pas charger `supabase-js` —, rien pour une adresse
 * ordinaire. Le fragment `#access_token=…` du flux implicite n'en est pas un : le client n'accepte
 * que PKCE, qui lie la session au navigateur de la demande, et un lien fabriqué avec les jetons d'un
 * autre compte ne peut donc pas y ouvrir de session.
 */
export function retourDeLien(): 'code' | 'erreur' | 'message' | undefined {
  try {
    const { search, hash } = globalThis.location;
    if (/[?#&]error_(?:code|description)=/.test(search + hash)) return 'erreur';
    if (/[?&]code=/.test(search)) return 'code';
    if (CONFIRMATION_PARTIELLE.test(hash)) return 'message';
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

/** Les paramètres que Supabase ajoute à l'adresse de retour. */
const PARAMETRES_DE_RETOUR = ['code', 'error', 'error_code', 'error_description', 'message'];

/**
 * Retire de l'adresse le code ou l'erreur du retour de lien, une fois traités : un rechargement
 * ne les rejoue pas. Une ancre ordinaire du fragment reste ; le fragment d'une erreur s'en va.
 */
export function effacerRetourDeLien(): void {
  try {
    const url = new URL(globalThis.location.href);
    for (const nom of PARAMETRES_DE_RETOUR) url.searchParams.delete(nom);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (PARAMETRES_DE_RETOUR.some((nom) => fragment.has(nom))) url.hash = '';
    globalThis.history.replaceState(globalThis.history.state, '', url.href);
  } catch {
    // Hors d'un navigateur, ou historique indisponible : l'adresse garde ses paramètres.
  }
}
