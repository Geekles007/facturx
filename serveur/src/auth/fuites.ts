/**
 * Les mots de passe fuités (Have I Been Pwned, « range API »). Seuls les cinq premiers caractères de
 * l'empreinte SHA-1 du mot de passe quittent le serveur ; le suffixe est cherché dans la réponse.
 *
 * Le greffon `haveIBeenPwned` de Better Auth n'est pas utilisé : il refuse l'inscription quand le
 * service est en panne et n'a pas de délai. Ici une panne ou un délai dépassé laisse passer : mieux
 * vaut un compte avec un mot de passe non vérifié qu'une inscription impossible.
 */
import { createHash } from 'node:crypto';

const DELAI_PAR_DEFAUT_MS = 3_000;

/**
 * `true` seulement si le service répond à temps et liste le suffixe du mot de passe ; `false` sur
 * toute erreur (réseau, statut, réponse illisible) ou au-delà de `delaiMs`.
 */
export async function estFuite(
  motDePasse: string,
  delaiMs: number = DELAI_PAR_DEFAUT_MS,
): Promise<boolean> {
  try {
    const empreinte = createHash('sha1').update(motDePasse).digest('hex').toUpperCase();
    const prefixe = empreinte.slice(0, 5);
    const suffixe = empreinte.slice(5);
    const reponse = await fetch(`https://api.pwnedpasswords.com/range/${prefixe}`, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'facturx' },
      signal: AbortSignal.timeout(delaiMs),
    });
    if (!reponse.ok) return false;
    const texte = await reponse.text();
    for (const ligne of texte.split(/\r?\n/)) {
      const [candidat, nombre] = ligne.split(':');
      // Les lignes de remplissage (`Add-Padding`) portent un compte de 0 : elles ne comptent pas.
      if (candidat?.trim().toUpperCase() === suffixe && Number(nombre) > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}
