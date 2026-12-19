/**
 * La jauge de solidité d'un mot de passe, sous le champ : quatre barres, le niveau (`solidite.ts`) et
 * la règle des 10 caractères. Partagée par le dialogue de connexion et la fiche du compte.
 */

import { t } from '../i18n.js';
import { solidite } from './solidite.js';

/** `id` est celui du texte : le champ le cite dans `aria-describedby`. */
export function Jauge({ id, motDePasse }: { id: string; motDePasse: string }) {
  const niveau = solidite(motDePasse);
  return (
    <div class="jauge" data-niveau={niveau}>
      <span class="jauge-barres" aria-hidden="true">
        <span />
        <span />
        <span />
        <span />
      </span>
      <span id={id} class="jauge-texte">
        {motDePasse && <strong>{`${t.compte.motDePasse.niveaux[niveau]} — `}</strong>}
        {t.compte.motDePasse.regle}
      </span>
    </div>
  );
}
