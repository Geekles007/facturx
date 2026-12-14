/**
 * Le changement de mot de passe : le formulaire de la page Entreprise. Le mot de passe choisi après
 * un lien de réinitialisation passe par le dialogue de connexion (`connexion.tsx`, volet `nouveau`) :
 * ce lien arrive sans session.
 *
 * Chargé par `import()` avec le reste du compte.
 */

import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '../i18n.js';
import { toast } from '../store.js';
import { Button, Field, Input } from '../ui.js';
import { changerMotDePasse } from './index.js';

/**
 * Le mot de passe actuel, deux saisies du nouveau, puis `changerMotDePasse` (le serveur demande l'actuel,
 * et ferme les autres sessions). Les 8 caractères au moins sont contrôlés par `changerMotDePasse` : rien
 * ne part en dessous. Les erreurs sont dites sous le
 * formulaire ; une fois changé, le message le dit, les champs se vident, et `apres` est appelé.
 */
export function FormulaireMotDePasse({
  apres,
  autres,
}: {
  apres?: () => void;
  /** D'autres boutons, avant celui qui envoie (« Plus tard » dans le dialogue). */
  autres?: ComponentChildren;
}) {
  const phrases = t.compte.motDePasse;
  const [actuel, setActuel] = useState('');
  const [nouveau, setNouveau] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [occupe, setOccupe] = useState(false);
  const [erreur, setErreur] = useState<string>();

  const envoyer = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (occupe) return;
    if (!actuel) {
      setErreur(phrases.actuelManquant);
      return;
    }
    if (!nouveau || !confirmation) {
      setErreur(phrases.manquant);
      return;
    }
    if (nouveau !== confirmation) {
      setErreur(phrases.differents);
      return;
    }
    setErreur(undefined);
    setOccupe(true);
    try {
      await changerMotDePasse(nouveau, actuel);
      setActuel('');
      setNouveau('');
      setConfirmation('');
      toast(phrases.change);
      apres?.();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : t.compte.errors.other);
    } finally {
      setOccupe(false);
    }
  };

  return (
    <form class="compte-form" noValidate onSubmit={envoyer}>
      <div class="grid">
        <Field label={phrases.actuel} span={6}>
          {(id) => (
            <Input
              id={id}
              type="password"
              value={actuel}
              onValue={setActuel}
              autoComplete="current-password"
              aria-invalid={erreur !== undefined && actuel === '' ? true : undefined}
            />
          )}
        </Field>
        <Field label={phrases.nouveau} span={3}>
          {(id) => (
            <Input
              id={id}
              type="password"
              value={nouveau}
              onValue={setNouveau}
              autoComplete="new-password"
              aria-invalid={erreur !== undefined && nouveau === '' ? true : undefined}
            />
          )}
        </Field>
        <Field label={phrases.confirmation} span={3}>
          {(id) => (
            <Input
              id={id}
              type="password"
              value={confirmation}
              onValue={setConfirmation}
              autoComplete="new-password"
              aria-invalid={
                erreur !== undefined && (confirmation === '' || confirmation !== nouveau)
                  ? true
                  : undefined
              }
            />
          )}
        </Field>
      </div>
      {erreur && (
        <p class="field-issue" role="alert">
          {erreur}
        </p>
      )}
      <div class="row-actions">
        {autres}
        <Button type="submit" variant="primary" disabled={occupe}>
          {phrases.changer}
        </Button>
      </div>
    </form>
  );
}
