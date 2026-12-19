/**
 * Le dialogue de connexion : se connecter, créer un compte, retrouver son mot de passe.
 *
 * Il importe `index.ts`, donc le client du serveur : l'application ne le charge que par `import()`, à la
 * première ouverture (app.tsx). Le volet ouvert est `ui.connexion`, que n'importe quel module peut
 * fixer — une session expirée rouvre ainsi la connexion sans passer par un bouton.
 *
 * Chaque erreur d'un champ s'affiche sous lui (`aria-describedby`, `aria-invalid`) ; celles du
 * serveur ou du réseau qui ne visent aucun champ restent en bas du formulaire. « Continuer avec
 * Google » n'apparaît que si le serveur a Google (`googleDisponible`) ; tant qu'on ne le sait pas, ni
 * le bouton ni le séparateur ne s'affichent, pour qu'ils ne surgissent pas puis ne disparaissent.
 */

import { useEffect, useId, useState } from 'preact/hooks';
import { t } from '../i18n.js';
import { toast, ui, useStudio, type VoletConnexion } from '../store.js';
import { Button, ChampMotDePasse, Dialog, Field, Input, Segmented } from '../ui.js';
import {
  CGU_VERSION,
  connecter,
  continuerAvecGoogle,
  googleDisponible,
  inscrire,
  MOT_DE_PASSE_MIN,
  reinitialiser,
  reinitialiserAvecLien,
} from './index.js';
import { Jauge } from './jauge.js';
import type { CodeGoogle } from './session.js';

const fermer = (): void => ui({ connexion: undefined, avisConnexion: undefined });

/** Là où une erreur s'affiche : sous un champ, ou en bas du formulaire (`general`). */
type Champ = 'email' | 'motDePasse' | 'confirmation' | 'cgu' | 'general';
type Erreurs = Partial<Record<Champ, string>>;

/** Ce que le serveur a refusé, et le champ qu'il vise ; le reste va en bas du formulaire. */
function champDe(message: string): Champ {
  const e = t.compte.errors;
  if (message === e.invalidEmail || message === e.exists) return 'email';
  if (message === e.tooShort || message === e.weak || message === e.fuite) return 'motDePasse';
  return 'general';
}

/** La phrase de l'avis d'un retour de Google en échec. */
function avisGoogle(code: CodeGoogle): string {
  const g = t.compte.google;
  return {
    ANNULE: g.annule,
    AUCUN_COMPTE: g.aucunCompte,
    INSCRIPTIONS_FERMEES: t.compte.errors.signupClosed,
    ADRESSE_NON_VERIFIEE: g.nonVerifiee,
    ETAT: g.etat,
    AUTRE: t.compte.errors.other,
  }[code];
}

/** Les identifiants donnés, séparés d'une espace ; rien s'il n'y en a aucun. */
const decrit = (...ids: (string | false | undefined)[]): string | undefined =>
  ids.filter(Boolean).join(' ') || undefined;

/** L'erreur d'un champ, sous lui ; son identifiant est celui que le champ cite. */
function erreurSous(id: string, texte: string | undefined) {
  return (
    texte && (
      <p id={id} class="field-issue" role="alert">
        {texte}
      </p>
    )
  );
}

/** Le logo « G » de Google, dans ses couleurs (charte de marque) ; servi par le site, sans requête. */
function LogoGoogle() {
  return (
    <svg class="logo-google" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

/**
 * Ce que le serveur a répondu la dernière fois sur Google : un dialogue rouvert part de là au lieu
 * de cacher le bouton le temps de redemander.
 */
let googleConnu: boolean | undefined;

export function Connexion() {
  const volet = useStudio((s) => s.ui.connexion);
  // Session expirée : on se reconnecte au compte affiché, dont l'adresse est déjà connue.
  const expiree = useStudio((s) => s.ui.compte?.session === 'expiree');
  // Au démarrage, une session d'avant n'est plus reconnue, ou Google a renvoyé une erreur : on le dit.
  const avis = useStudio((s) => s.ui.avisConnexion);
  const adresseDuCompte = useStudio((s) => s.ui.compte?.email);
  const [email, setEmail] = useState('');
  const [motDePasse, setMotDePasse] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [cgu, setCgu] = useState(false);
  // Le piège à robots : un champ qu'une personne ne voit pas, et qu'un robot remplit.
  const [siteWeb, setSiteWeb] = useState('');
  const [occupe, setOccupe] = useState(false);
  const [erreurs, setErreurs] = useState<Erreurs>({});
  const [message, setMessage] = useState<string>();
  const [google, setGoogle] = useState(googleConnu ?? false);
  // La case des CGU est nommée par son étiquette (le texte et le lien), et non par sa valeur.
  const idCgu = useId();
  const idErreurCgu = useId();
  const ouvert = volet !== undefined;

  // À la fermeture, rien ne reste : ni mot de passe, ni message d'une tentative précédente.
  useEffect(() => {
    if (volet) return;
    setEmail('');
    setMotDePasse('');
    setConfirmation('');
    setCgu(false);
    setSiteWeb('');
    setErreurs({});
    setMessage(undefined);
    setOccupe(false);
  }, [volet]);

  // Retour arrière depuis Google : le navigateur peut restituer la page telle qu'on l'a quittée
  // (cache avant/arrière), bouton inactif compris. Une page restituée se rend à nouveau disponible.
  useEffect(() => {
    const restituee = (e: PageTransitionEvent) => {
      if (e.persisted) setOccupe(false);
    };
    window.addEventListener('pageshow', restituee);
    return () => window.removeEventListener('pageshow', restituee);
  }, []);

  useEffect(() => {
    if (volet && expiree && adresseDuCompte) setEmail((saisie) => saisie || adresseDuCompte);
  }, [volet, expiree, adresseDuCompte]);

  // À chaque ouverture, le serveur dit s'il a Google ; il ne répond pas : pas de bouton.
  useEffect(() => {
    if (!ouvert) return;
    let actif = true;
    void googleDisponible().then((oui) => {
      googleConnu = oui;
      if (actif) setGoogle(oui);
    });
    return () => {
      actif = false;
    };
  }, [ouvert]);

  /** Change de volet en gardant l'adresse déjà saisie ; l'avis d'un retour de Google s'efface. */
  const aller = (suivant: VoletConnexion): void => {
    setMotDePasse('');
    setConfirmation('');
    setCgu(false);
    setErreurs({});
    setMessage(undefined);
    ui(
      typeof avis === 'object'
        ? { connexion: suivant, avisConnexion: undefined }
        : { connexion: suivant },
    );
  };

  /** Les erreurs de la saisie, avant que rien ne parte au serveur. */
  const verifier = (): Erreurs => {
    const trouvees: Erreurs = {};
    if (volet !== 'nouveau' && !email.trim()) trouvees.email = t.compte.missingEmail;
    if (volet === 'connexion' && !motDePasse) trouvees.motDePasse = t.compte.missingPassword;
    if (volet === 'inscription' || volet === 'nouveau') {
      if (!motDePasse) {
        trouvees.motDePasse =
          volet === 'nouveau' ? t.compte.motDePasse.manquant : t.compte.missingPassword;
      } else if (motDePasse.length < MOT_DE_PASSE_MIN) {
        trouvees.motDePasse = t.compte.errors.tooShort;
      }
      if (motDePasse && confirmation !== motDePasse) {
        trouvees.confirmation = t.compte.motDePasse.differents;
      }
    }
    if (volet === 'inscription' && !cgu) trouvees.cgu = t.compte.acceptRequired;
    return trouvees;
  };

  /** L'échec d'une demande : sous le champ qu'il vise, ou en bas du formulaire. */
  const dire = (error: unknown): void => {
    const texte = error instanceof Error ? error.message : t.compte.errors.other;
    setErreurs({ [champDe(texte)]: texte });
  };

  const envoyer = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (!volet || occupe) return;
    const trouvees = verifier();
    setErreurs(trouvees);
    if (Object.keys(trouvees).length > 0) return;
    const adresse = email.trim();
    setOccupe(true);
    try {
      if (volet === 'nouveau') {
        await reinitialiserAvecLien(motDePasse);
        toast(t.compte.motDePasse.change);
        aller('connexion');
      } else if (volet === 'connexion') {
        await connecter(adresse, motDePasse);
      } else if (volet === 'inscription') {
        if ((await inscrire(adresse, motDePasse, CGU_VERSION, siteWeb)) === 'confirmation')
          setMessage(t.compte.confirmationSent(adresse));
      } else {
        await reinitialiser(adresse);
        setMessage(t.compte.resetSent(adresse));
      }
    } catch (error) {
      dire(error);
    } finally {
      setOccupe(false);
    }
  };

  /**
   * Part chez Google. À l'inscription, le clic vaut acceptation des CGU, comme le dit la phrase sous le
   * bouton : la case ne vaut que pour l'inscription par mot de passe.
   */
  const passerParGoogle = async (): Promise<void> => {
    if ((volet !== 'connexion' && volet !== 'inscription') || occupe) return;
    setErreurs({});
    setOccupe(true);
    try {
      // Le navigateur quitte la page : le bouton reste inactif jusque-là.
      await continuerAvecGoogle(volet);
    } catch (error) {
      setErreurs({ general: error instanceof Error ? error.message : t.compte.errors.other });
      setOccupe(false);
    }
  };

  const cguHref = t.lang === 'en' ? '/en/cgu/' : '/cgu/';
  const avecJauge = volet === 'inscription' || volet === 'nouveau';

  return (
    <Dialog
      open={volet !== undefined}
      onClose={fermer}
      title={volet ? t.compte.dialogTitle[volet] : ''}
    >
      {volet && message && (
        <>
          <p role="status">{message}</p>
          <div class="row-actions">
            <Button variant="primary" onClick={fermer}>
              {t.app.close}
            </Button>
          </div>
        </>
      )}
      {volet && !message && (
        <form class="compte-form" noValidate onSubmit={envoyer}>
          {volet !== 'oubli' && volet !== 'nouveau' && (
            <Segmented<VoletConnexion>
              label={t.compte.menu}
              value={volet}
              onValue={aller}
              options={[
                { value: 'connexion', label: t.compte.signIn },
                { value: 'inscription', label: t.compte.createShort },
              ]}
            />
          )}
          {typeof avis === 'object' && (volet === 'connexion' || volet === 'inscription') && (
            <p class="compte-avis" role="status">
              {avisGoogle(avis.google)}
            </p>
          )}
          {volet === 'connexion' && expiree && (
            <p class="field-hint">{t.compte.conservation.reprise}</p>
          )}
          {volet === 'connexion' && !expiree && avis === 'session-expiree' && (
            <p class="field-hint" role="status">
              {t.compte.sessionExpireeAuDemarrage}
            </p>
          )}
          {volet === 'inscription' && <p class="field-hint">{t.compte.signUpIntro}</p>}
          {volet === 'oubli' && <p class="field-hint">{t.compte.forgotIntro}</p>}
          {volet === 'nouveau' && <p class="field-hint">{t.compte.motDePasse.recuperationIntro}</p>}
          {google && (volet === 'connexion' || volet === 'inscription') && (
            <>
              <button
                type="button"
                class="btn-ui md bouton-google"
                disabled={occupe}
                onClick={() => void passerParGoogle()}
              >
                <LogoGoogle />
                <span>{t.compte.google.bouton}</span>
              </button>
              {volet === 'inscription' && (
                <p class="field-hint compte-google-cgu">
                  {t.compte.google.accepteAvant}
                  <a href={cguHref} target="_blank" rel="noopener">
                    {t.compte.acceptLink}
                  </a>
                  {t.compte.google.accepteApres}
                </p>
              )}
              <div class="compte-ou">
                <span>{t.compte.google.ou}</span>
              </div>
            </>
          )}
          {volet !== 'nouveau' && (
            <Field label={t.compte.email}>
              {(id) => (
                <>
                  <Input
                    id={id}
                    type="email"
                    value={email}
                    onValue={setEmail}
                    autoComplete="email"
                    inputMode="email"
                    spellcheck={false}
                    aria-invalid={erreurs.email ? true : undefined}
                    aria-describedby={decrit(erreurs.email && `${id}-erreur`)}
                  />
                  {erreurSous(`${id}-erreur`, erreurs.email)}
                </>
              )}
            </Field>
          )}
          {volet !== 'oubli' && (
            <Field
              label={volet === 'nouveau' ? t.compte.motDePasse.nouveau : t.compte.password}
              action={
                volet === 'connexion' ? (
                  <button type="button" class="link-btn" onClick={() => aller('oubli')}>
                    {t.compte.forgot}
                  </button>
                ) : undefined
              }
            >
              {(id) => (
                <>
                  <ChampMotDePasse
                    id={id}
                    value={motDePasse}
                    onValue={setMotDePasse}
                    autoComplete={volet === 'connexion' ? 'current-password' : 'new-password'}
                    aria-invalid={erreurs.motDePasse ? true : undefined}
                    aria-describedby={decrit(
                      avecJauge && `${id}-jauge`,
                      erreurs.motDePasse && `${id}-erreur`,
                    )}
                  />
                  {avecJauge && <Jauge id={`${id}-jauge`} motDePasse={motDePasse} />}
                  {erreurSous(`${id}-erreur`, erreurs.motDePasse)}
                </>
              )}
            </Field>
          )}
          {avecJauge && (
            <Field
              label={
                volet === 'nouveau'
                  ? t.compte.motDePasse.confirmation
                  : t.compte.motDePasse.confirmer
              }
            >
              {(id) => (
                <>
                  <ChampMotDePasse
                    id={id}
                    value={confirmation}
                    onValue={setConfirmation}
                    autoComplete="new-password"
                    aria-invalid={erreurs.confirmation ? true : undefined}
                    aria-describedby={decrit(erreurs.confirmation && `${id}-erreur`)}
                  />
                  {erreurSous(`${id}-erreur`, erreurs.confirmation)}
                </>
              )}
            </Field>
          )}
          {volet === 'inscription' && (
            <div class="compte-piege" aria-hidden="true">
              <input
                type="text"
                name="site_web"
                tabIndex={-1}
                aria-hidden="true"
                autoComplete="off"
                data-1p-ignore=""
                data-lpignore="true"
                data-bwignore=""
                data-form-type="other"
                value={siteWeb}
                onInput={(event) => setSiteWeb((event.currentTarget as HTMLInputElement).value)}
              />
            </div>
          )}
          {volet === 'inscription' && (
            <div class="check-field">
              <label class="check-row">
                <input
                  type="checkbox"
                  checked={cgu}
                  aria-required="true"
                  aria-labelledby={idCgu}
                  aria-invalid={erreurs.cgu ? true : undefined}
                  aria-describedby={decrit(erreurs.cgu && idErreurCgu)}
                  onChange={(event) => setCgu((event.currentTarget as HTMLInputElement).checked)}
                />
                <span id={idCgu}>
                  {t.compte.acceptBefore}
                  <a href={cguHref} target="_blank" rel="noopener">
                    {t.compte.acceptLink}
                  </a>
                </span>
              </label>
              {erreurSous(idErreurCgu, erreurs.cgu)}
            </div>
          )}
          {erreurs.general && (
            <p class="field-issue" role="alert">
              {erreurs.general}
            </p>
          )}
          <div class="row-actions">
            {volet === 'oubli' && (
              <Button variant="ghost" onClick={() => aller('connexion')}>
                {t.app.back}
              </Button>
            )}
            <Button type="submit" variant="primary" disabled={occupe}>
              {t.compte.submit[volet]}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
