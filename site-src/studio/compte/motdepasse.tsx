/**
 * Le changement de mot de passe : le formulaire de la page Entreprise. Le mot de passe choisi après
 * un lien de réinitialisation passe par le dialogue de connexion (`connexion.tsx`, volet `nouveau`) :
 * ce lien arrive sans session.
 *
 * Chargé par `import()` avec le reste du compte.
 */

import { useState } from 'preact/hooks';
import { t } from '../i18n.js';
import { toast, useStudio } from '../store.js';
import { Button, ChampMotDePasse, Field } from '../ui.js';
import { changerMotDePasse, reinitialiser } from './index.js';
import { Jauge } from './jauge.js';

/**
 * Un compte ouvert avec Google n'a pas de mot de passe : rien à « changer », donc pas de mot de passe
 * actuel à demander. Le bouton envoie à l'adresse du compte le lien de réinitialisation, qui crée le mot
 * de passe quand il sert.
 */
function CreerMotDePasse({ email }: { email: string }) {
  const phrases = t.compte.motDePasse;
  const [occupe, setOccupe] = useState(false);
  const [envoye, setEnvoye] = useState(false);
  const [erreur, setErreur] = useState<string>();

  const envoyer = async (): Promise<void> => {
    if (occupe) return;
    setErreur(undefined);
    setOccupe(true);
    try {
      await reinitialiser(email);
      setEnvoye(true);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : t.compte.errors.other);
    } finally {
      setOccupe(false);
    }
  };

  return (
    <div class="compte-form">
      {envoye && <p role="status">{phrases.creerEnvoye(email)}</p>}
      {erreur && (
        <p class="field-issue" role="alert">
          {erreur}
        </p>
      )}
      <div class="row-actions">
        <Button variant="primary" disabled={occupe} onClick={() => void envoyer()}>
          {phrases.creer}
        </Button>
      </div>
    </div>
  );
}

/** La fiche du compte : le changement, ou, sans mot de passe (compte Google), la création. */
export function FormulaireMotDePasse({ apres }: { apres?: () => void }) {
  const compte = useStudio((s) => s.ui.compte);
  if (compte && !compte.motDePasse) return <CreerMotDePasse email={compte.email} />;
  return <FormulaireChangement apres={apres} />;
}

/**
 * Le mot de passe actuel, deux saisies du nouveau, puis `changerMotDePasse` (le serveur demande l'actuel,
 * et ferme les autres sessions). Les 10 caractères au moins sont contrôlés par `changerMotDePasse` : rien
 * ne part en dessous. Les erreurs sont dites sous le
 * formulaire ; une fois changé, le message le dit, les champs se vident, et `apres` est appelé.
 */
function FormulaireChangement({ apres }: { apres: (() => void) | undefined }) {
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
            <ChampMotDePasse
              id={id}
              value={actuel}
              onValue={setActuel}
              autoComplete="current-password"
              aria-invalid={erreur !== undefined && actuel === '' ? true : undefined}
            />
          )}
        </Field>
        <Field label={phrases.nouveau} span={3}>
          {(id) => (
            <>
              <ChampMotDePasse
                id={id}
                value={nouveau}
                onValue={setNouveau}
                autoComplete="new-password"
                aria-invalid={erreur !== undefined && nouveau === '' ? true : undefined}
                aria-describedby={`${id}-jauge`}
              />
              <Jauge id={`${id}-jauge`} motDePasse={nouveau} />
            </>
          )}
        </Field>
        <Field label={phrases.confirmation} span={3}>
          {(id) => (
            <ChampMotDePasse
              id={id}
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
        <Button type="submit" variant="primary" disabled={occupe}>
          {phrases.changer}
        </Button>
      </div>
    </form>
  );
}
