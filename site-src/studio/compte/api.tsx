/**
 * La rubrique « API » du compte (spec API § 10) : l'usage du mois (factures et fichiers validés,
 * `n / quota`, renouvellement), les clés (nom, début, mode, dernière utilisation, révocation après
 * confirmation) et la création d'une clé (nom, mode).
 *
 * La clé complète n'est rendue qu'une fois, à la création : elle s'affiche dans un dialogue, avec un
 * bouton « Copier » et l'avertissement qu'elle ne sera plus montrée. Elle ne vit que dans l'état de ce
 * dialogue : fermé (ou la page fermée), elle est oubliée ; rien n'est écrit dans le navigateur
 * (ni `localStorage`, ni IndexedDB), et la liste, relue du serveur, n'en porte que le préfixe.
 *
 * Ouverte par l'entrée « API » de la navigation du compte, dans sa page modale. Chargé par `import()`
 * avec la navigation.
 */

import { useEffect, useState } from 'preact/hooks';
import { formatDate, t } from '../i18n.js';
import { Button, Dialog, Field, IconButton, Input, Select } from '../ui.js';
import { type CleApi, ErreurServeur, type ModeCle, serveurHttp, type UsageApi } from './serveur.js';
import { aujourdhuiParis } from './suivi.js';

const estObjet = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** La phrase de l'interface pour un refus du serveur (jamais son `message`, qui n'est qu'en français). */
export function messageDeLEchec(erreur: unknown): string {
  const phrases = t.compte.api.erreurs;
  if (!(erreur instanceof ErreurServeur)) return phrases.generique;
  if (erreur.code === 'RESEAU') return phrases.reseau;
  if (erreur.status === 401 || erreur.code === 'SESSION') return phrases.session;
  const details = estObjet(erreur.details) ? erreur.details : {};
  switch (erreur.code) {
    case 'ABONNEMENT':
      return phrases.abonnement(
        typeof details.cles_live === 'number' ? details.cles_live : undefined,
      );
    case 'REGLE':
      return details.regle === 'CLES_MAX' ? phrases.clesMax : phrases.generique;
    case 'NON_CONFIRME':
      return t.compte.erreurs.nonConfirme;
    case 'CORPS':
      return phrases.nom;
    default:
      return phrases.generique;
  }
}

/** Le jour (`AAAA-MM-JJ`) d'un horodatage du serveur (UTC), à Paris : 23 h 30 UTC est déjà le lendemain. */
const jourParis = (iso: string): string => aujourdhuiParis(new Date(iso));

/** Une ligne de l'usage : le libellé, `n / quota`, et la jauge ; sans plafond (`null`), `n` seul. */
function compteur(libelle: string, n: number, quota: number | null) {
  const phrases = t.compte.api.usage;
  return (
    <div class="api-compteur" key={libelle}>
      <dt class="api-compteur-libelle">{libelle}</dt>
      <dd class="api-compteur-valeur">
        {quota === null ? (
          <strong>{phrases.sansPlafond(n)}</strong>
        ) : (
          <>
            <strong>{phrases.sur(n, quota)}</strong>
            <progress max={quota} value={Math.min(n, quota)} aria-label={libelle} />
          </>
        )}
      </dd>
    </div>
  );
}

export function Api({ fermer }: { fermer: () => void }) {
  const phrases = t.compte.api;
  const [usage, setUsage] = useState<UsageApi>();
  const [cles, setCles] = useState<CleApi[]>();
  const [echecLecture, setEchecLecture] = useState(false);
  const [nom, setNom] = useState('');
  const [mode, setMode] = useState<ModeCle>('test');
  const [occupe, setOccupe] = useState(false);
  const [erreur, setErreur] = useState<string>();
  // La clé complète : seulement le temps du dialogue.
  const [cleCreee, setCleCreee] = useState<string>();
  // `oui` : copiée ; `non` : le presse-papiers a refusé (la clé reste à sélectionner à la main).
  const [copie, setCopie] = useState<'oui' | 'non'>();
  const [aRevoquer, setARevoquer] = useState<CleApi>();
  const [erreurRevocation, setErreurRevocation] = useState<string>();

  /** Relit l'usage et les clés ; vrai si les deux sont lues. */
  async function lire(): Promise<boolean> {
    const serveur = serveurHttp();
    try {
      const [u, c] = await Promise.all([serveur.usageApi(), serveur.clesApi()]);
      setUsage(u);
      setCles(c);
      setEchecLecture(false);
      return true;
    } catch {
      setEchecLecture(true);
      return false;
    }
  }

  useEffect(() => {
    void lire();
  }, []);

  const creer = async (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (occupe) return;
    const propre = nom.trim();
    if (Array.from(propre).length < 1 || Array.from(propre).length > 80) {
      setErreur(phrases.erreurs.nom);
      return;
    }
    setOccupe(true);
    setErreur(undefined);
    try {
      const creee = await serveurHttp().creerCleApi(propre, mode);
      setCleCreee(creee.cle);
      setCopie(undefined);
      setNom('');
    } catch (e) {
      setErreur(messageDeLEchec(e));
      setOccupe(false);
      return;
    }
    setOccupe(false);
    await lire();
  };

  const revoquer = async () => {
    const cle = aRevoquer;
    if (!cle || occupe) return;
    setOccupe(true);
    setErreurRevocation(undefined);
    try {
      const revoquee = await serveurHttp().revoquerCleApi(cle.id);
      setCles((liste) => liste?.map((c) => (c.id === revoquee.id ? revoquee : c)));
      setARevoquer(undefined);
      setOccupe(false);
      await lire();
    } catch (e) {
      setErreurRevocation(messageDeLEchec(e));
      setOccupe(false);
    }
  };

  const copier = () => {
    const cle = cleCreee;
    if (cle === undefined) return;
    const presse = navigator.clipboard;
    if (!presse) {
      setCopie('non');
      return;
    }
    presse.writeText(cle).then(
      () => setCopie('oui'),
      () => setCopie('non'),
    );
  };

  const nomOffre = usage
    ? (phrases.usage.offres[usage.offre as keyof typeof phrases.usage.offres] ?? usage.offre)
    : '';
  return (
    <div class="page-inner">
      <header class="page-tete">
        <h2>{phrases.titre}</h2>
        <IconButton icon="x" label={t.app.close} onClick={fermer} />
      </header>
      <div class="page-corps page-entreprise page-api">
        <p class="field-hint">{phrases.intro}</p>
        <p>
          <a href={t.lang === 'en' ? '/en/api/' : '/api/'} target="_blank" rel="noopener">
            {phrases.documentation}
          </a>
        </p>

        {echecLecture && (
          <p class="field-issue" role="alert">
            {phrases.lectureEchec}{' '}
            <Button size="sm" onClick={() => void lire()}>
              {phrases.reessayer}
            </Button>
          </p>
        )}

        <section class="section-entreprise" aria-labelledby="api-usage">
          <h3 id="api-usage">{phrases.usage.titre}</h3>
          {usage ? (
            <>
              <p>
                <strong>{phrases.usage.offre(nomOffre)}</strong>
                {' · '}
                {phrases.usage.renouvellement(formatDate(usage.periode_fin))}
              </p>
              <dl class="api-usage">
                {compteur(phrases.usage.factures, usage.factures.consommees, usage.factures.quota)}
                {compteur(
                  phrases.usage.validations,
                  usage.validations.consommees,
                  usage.validations.quota,
                )}
                {compteur(phrases.usage.clesLive, usage.cles_live.actives, usage.cles_live.quota)}
              </dl>
            </>
          ) : (
            !echecLecture && <p class="field-hint">{phrases.lecture}</p>
          )}
        </section>

        <section class="section-entreprise" aria-labelledby="api-cles">
          <h3 id="api-cles">{phrases.cles.titre}</h3>
          {cles === undefined ? (
            !echecLecture && <p class="field-hint">{phrases.lecture}</p>
          ) : cles.length === 0 ? (
            <p class="field-hint">{phrases.cles.aucune}</p>
          ) : (
            <ul class="liste-cles" aria-label={phrases.cles.liste}>
              {cles.map((cle) => (
                <li
                  key={cle.id}
                  class={`ligne-cle${cle.revoquee_le ? ' revoquee' : ''}`}
                  data-revoquee={cle.revoquee_le ? 'true' : 'false'}
                >
                  <div class="ligne-cle-nom">
                    <strong>{cle.nom}</strong>
                    <span class={`etiquette-mode ${cle.mode}`}>{phrases.cles.modes[cle.mode]}</span>
                  </div>
                  <code class="ligne-cle-prefixe" title={phrases.cles.prefixe}>
                    {cle.prefixe}…
                  </code>
                  <span class="ligne-cle-usage">
                    {cle.revoquee_le
                      ? phrases.cles.revoquee(formatDate(jourParis(cle.revoquee_le)))
                      : cle.derniere_utilisation_le
                        ? `${phrases.cles.derniere} : ${formatDate(jourParis(cle.derniere_utilisation_le))}`
                        : phrases.cles.jamais}
                  </span>
                  {!cle.revoquee_le && (
                    <Button
                      size="sm"
                      variant="danger"
                      icon="trash"
                      data-action="revoquer"
                      aria-label={phrases.cles.revoquerLa(cle.nom)}
                      onClick={() => {
                        setErreurRevocation(undefined);
                        setARevoquer(cle);
                      }}
                    >
                      {phrases.cles.revoquer}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="section-entreprise" aria-labelledby="api-creer">
          <h3 id="api-creer">{phrases.creer.titre}</h3>
          <form class="compte-form" onSubmit={(event) => void creer(event)}>
            <Field label={phrases.creer.nom} hint={phrases.creer.nomAide}>
              {(id, invalide) => (
                <Input
                  id={id}
                  value={nom}
                  onValue={setNom}
                  maxLength={80}
                  aria-invalid={invalide || undefined}
                />
              )}
            </Field>
            <Field label={phrases.creer.mode}>
              {(id) => (
                <Select<ModeCle>
                  id={id}
                  value={mode}
                  onValue={setMode}
                  options={[
                    { value: 'test', label: phrases.creer.modeTest },
                    { value: 'live', label: phrases.creer.modeLive },
                  ]}
                />
              )}
            </Field>
            {erreur && (
              <p class="field-issue" role="alert">
                {erreur}
              </p>
            )}
            <div class="row-actions">
              <Button type="submit" variant="primary" icon="key" disabled={occupe}>
                {occupe ? phrases.creer.enCours : phrases.creer.bouton}
              </Button>
            </div>
          </form>
        </section>
      </div>

      <Dialog
        open={cleCreee !== undefined}
        onClose={() => {
          setCleCreee(undefined);
          setCopie(undefined);
        }}
        title={phrases.cree.titre}
      >
        {cleCreee !== undefined && (
          <div class="compte-form">
            <p class="field-issue" role="alert">
              {phrases.cree.avertissement}
            </p>
            <p class="cle-creee-libelle">{phrases.cree.libelle}</p>
            <code class="cle-creee">{cleCreee}</code>
            <p class="sr-only" role="status">
              {copie === 'oui' ? t.app.copied : copie === 'non' ? phrases.cree.copieImpossible : ''}
            </p>
            {copie === 'non' && <p class="field-issue">{phrases.cree.copieImpossible}</p>}
            <div class="row-actions">
              <Button icon={copie === 'oui' ? 'check' : 'copy'} onClick={copier}>
                {copie === 'oui' ? t.app.copied : t.app.copy}
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setCleCreee(undefined);
                  setCopie(undefined);
                }}
              >
                {phrases.cree.fermer}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={aRevoquer !== undefined}
        onClose={() => setARevoquer(undefined)}
        title={phrases.revocation.titre}
        fermable={!occupe}
      >
        {aRevoquer && (
          <div class="compte-form">
            <p>{phrases.revocation.corps(aRevoquer.nom, aRevoquer.prefixe)}</p>
            {erreurRevocation && (
              <p class="field-issue" role="alert">
                {erreurRevocation}
              </p>
            )}
            <div class="row-actions">
              <Button variant="ghost" onClick={() => setARevoquer(undefined)} disabled={occupe}>
                {phrases.revocation.garder}
              </Button>
              <Button
                variant="danger"
                icon="trash"
                onClick={() => void revoquer()}
                disabled={occupe}
              >
                {phrases.revocation.confirmer}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
