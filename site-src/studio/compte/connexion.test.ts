/**
 * Le dialogue de connexion, sans DOM : les crochets de Preact sont remplacés, le composant appelé
 * comme une fonction, et l'arbre rendu parcouru (comme dans app.test.ts). La case des CGU, à
 * l'inscription, porte un nom accessible : le texte de son étiquette, et non sa valeur (« on »).
 *
 * Les états propres au dialogue (`useState` d'une valeur, et non d'une fonction comme `useStudio`)
 * sont gardés d'un rendu à l'autre, et ses effets joués après chaque rendu : `rendre` après une
 * saisie montre le dialogue tel que la personne le verrait.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

/** Chaque `useId` rendu donne un identifiant distinct, comme Preact. */
let ids = 0;
/** Les états du dialogue, dans l'ordre de ses `useState`, et le prochain à servir. */
let etats: unknown[] = [];
let curseur = 0;
/** Vrai pendant l'appel du composant rendu lui-même (et non des composants qu'il rend). */
let dansConnexion = false;
let effets: (() => unknown)[] = [];
let nettoyages: (() => void)[] = [];

/** Les écouteurs posés sur `window` (le test tourne sans DOM), par nom d'événement. */
const ecouteurs = new Map<string, (e: { persisted: boolean }) => void>();
vi.stubGlobal('window', {
  addEventListener: (nom: string, f: (e: { persisted: boolean }) => void) => ecouteurs.set(nom, f),
  removeEventListener: (nom: string) => ecouteurs.delete(nom),
});

vi.mock('preact/hooks', () => ({
  useState: (init: unknown) => {
    if (!dansConnexion || typeof init === 'function') {
      return [typeof init === 'function' ? (init as () => unknown)() : init, vi.fn()];
    }
    const k = curseur++;
    if (!(k in etats)) etats[k] = init;
    return [
      etats[k],
      (v: unknown) => {
        etats[k] = typeof v === 'function' ? (v as (x: unknown) => unknown)(etats[k]) : v;
      },
    ];
  },
  useEffect: (f: () => unknown) => {
    if (dansConnexion) effets.push(f);
  },
  useLayoutEffect: () => undefined,
  useMemo: (f: () => unknown) => f(),
  useCallback: (f: unknown) => f,
  useRef: (v: unknown) => ({ current: v }),
  useContext: (c: { __?: unknown }) => c.__,
  useId: () => `id-${++ids}`,
}));

const compte = vi.hoisted(() => ({
  googleDisponible: vi.fn(async () => false),
  continuerAvecGoogle: vi.fn(async () => undefined),
  inscrire: vi.fn(async () => 'confirmation' as const),
}));
vi.mock('./index.js', async (original) => ({
  ...(await original<typeof import('./index.js')>()),
  ...compte,
}));

const { Connexion } = await import('./connexion.js');
const { ChampMotDePasse } = await import('../ui.js');
const { store, ui } = await import('../store.js');
const { t } = await import('../i18n.js');

type VNode = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

/** Tous les nœuds de l'arbre rendu ; les composants (fonctions) sont rendus à leur tour. */
function* parcourir(n: unknown): Generator<VNode> {
  if (Array.isArray(n)) {
    for (const x of n) yield* parcourir(x);
    return;
  }
  if (!n || typeof n !== 'object' || !('props' in n)) return;
  const v = n as VNode;
  yield v;
  if (typeof v.type === 'function') {
    yield* parcourir((v.type as (p: unknown) => unknown)(v.props));
    return;
  }
  yield* parcourir(v.props.children);
  if (v.props.actions) yield* parcourir(v.props.actions);
}

/** Le texte d'un nœud et de ses enfants. */
function texte(n: unknown): string {
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(texte).join('');
  if (!n || typeof n !== 'object' || !('props' in n)) return '';
  return texte((n as VNode).props.children);
}

/** Rend le dialogue (ou `racine`), joue ses effets, et renvoie tous les nœuds de l'arbre. */
function rendre(racine: () => unknown = Connexion): VNode[] {
  for (const n of nettoyages) n();
  nettoyages = [];
  curseur = 0;
  effets = [];
  dansConnexion = true;
  let arbre: unknown;
  try {
    arbre = racine();
  } finally {
    dansConnexion = false;
  }
  for (const f of effets) {
    const n = f();
    if (typeof n === 'function') nettoyages.push(n as () => void);
  }
  return [...parcourir(arbre)];
}

/** Laisse passer les promesses en cours (la réponse de `googleDisponible`). */
const attendre = () => new Promise((r) => setTimeout(r, 0));

/** Le champ dont l'étiquette est `libelle`. */
function champ(noeuds: VNode[], libelle: string): VNode {
  const etiquette = noeuds.find((v) => v.type === 'label' && texte(v) === libelle);
  const trouve = noeuds.find((v) => v.type === 'input' && v.props.id === etiquette?.props.for);
  if (!trouve) throw new Error(`champ absent : ${libelle}`);
  return trouve;
}

/** Tape `valeur` dans le champ. */
function taper(noeuds: VNode[], libelle: string, valeur: string): void {
  (champ(noeuds, libelle).props.onInput as (e: unknown) => void)({
    currentTarget: { value: valeur },
  });
}

/** Appelle le gestionnaire `nom` du nœud, qui doit exister. */
function declencher(v: VNode | undefined, nom: string, evenement?: unknown): unknown {
  const gestionnaire = v?.props[nom];
  if (typeof gestionnaire !== 'function') throw new Error(`${nom} absent`);
  return gestionnaire(evenement);
}

/** Envoie le formulaire. */
async function envoyer(noeuds: VNode[]): Promise<void> {
  const form = noeuds.find((v) => v.type === 'form');
  await declencher(form, 'onSubmit', { preventDefault: () => {} });
}

const boutonGoogle = (noeuds: VNode[]) =>
  noeuds.find((v) => v.type === 'button' && texte(v) === t.compte.google.bouton);
const separateur = (noeuds: VNode[]) =>
  noeuds.find((v) => String(v.props.class ?? '').includes('compte-ou'));

const uiAvant = store.get().ui;
afterEach(() => {
  store.set({ ui: uiAvant });
  for (const n of nettoyages) n();
  nettoyages = [];
  etats = [];
  vi.clearAllMocks();
  compte.googleDisponible.mockResolvedValue(false);
});

describe('l’inscription', () => {
  test('la case des CGU est nommée par son étiquette', () => {
    ui({ connexion: 'inscription' });
    const noeuds = [...parcourir(Connexion())];
    const caseCgu = noeuds.find((v) => v.type === 'input' && v.props.type === 'checkbox');
    if (!caseCgu) throw new Error('case des CGU absente');
    const id = caseCgu.props['aria-labelledby'];
    expect(typeof id).toBe('string');
    const etiquette = noeuds.find((v) => v.props.id === id);
    expect(texte(etiquette)).toBe(`${t.compte.acceptBefore}${t.compte.acceptLink}`);
    expect(caseCgu.props['aria-required']).toBe('true');
  });
});

describe('la session expirée au démarrage', () => {
  test('le volet de connexion dit que la session a expiré', () => {
    ui({ connexion: 'connexion', avisConnexion: 'session-expiree' });
    const rendu = texte([...parcourir(Connexion())].map((v) => v));
    expect(rendu).toContain(t.compte.sessionExpireeAuDemarrage);
  });

  test('sans avis, rien n’en est dit', () => {
    ui({ connexion: 'connexion', avisConnexion: undefined });
    const noeuds = [...parcourir(Connexion())];
    expect(noeuds.some((v) => texte(v).includes(t.compte.sessionExpireeAuDemarrage))).toBe(false);
  });
});

describe('le formulaire complété', () => {
  test('inscription : champ de confirmation présent, différent → erreur sous ce champ', async () => {
    ui({ connexion: 'inscription' });
    let noeuds = rendre();
    taper(noeuds, t.compte.email, 'a@exemple.test');
    taper(noeuds, t.compte.password, 'correct-horse-battery');
    taper(noeuds, t.compte.motDePasse.confirmer, 'correct-horse-batterie');
    noeuds = rendre();
    await envoyer(noeuds);
    noeuds = rendre();
    const confirmation = champ(noeuds, t.compte.motDePasse.confirmer);
    expect(confirmation.props['aria-invalid']).toBe(true);
    const decrit = String(confirmation.props['aria-describedby']).split(' ');
    const erreur = noeuds.find((v) => decrit.includes(String(v.props.id)) && v.type === 'p');
    expect(texte(erreur)).toBe(t.compte.motDePasse.differents);
    expect(compte.inscrire).not.toHaveBeenCalled();
  });

  test('inscription : le piège part avec la demande', async () => {
    ui({ connexion: 'inscription' });
    let noeuds = rendre();
    taper(noeuds, t.compte.email, 'a@exemple.test');
    taper(noeuds, t.compte.password, 'correct-horse-battery');
    taper(noeuds, t.compte.motDePasse.confirmer, 'correct-horse-battery');
    const piege = noeuds.find((v) => v.type === 'input' && v.props.name === 'site_web');
    declencher(piege, 'onInput', { currentTarget: { value: 'https://spam' } });
    const cgu = noeuds.find((v) => v.type === 'input' && v.props.type === 'checkbox');
    declencher(cgu, 'onChange', { currentTarget: { checked: true } });
    noeuds = rendre();
    await envoyer(noeuds);
    expect(compte.inscrire).toHaveBeenCalledWith(
      'a@exemple.test',
      'correct-horse-battery',
      expect.any(String),
      'https://spam',
    );
  });

  test('chaque champ mot de passe a un bouton œil nommé', () => {
    for (const volet of ['connexion', 'inscription', 'nouveau'] as const) {
      ui({ connexion: volet });
      const noeuds = rendre();
      const champs = noeuds.filter((v) => v.type === 'input' && v.props.type === 'password');
      const yeux = noeuds.filter(
        (v) =>
          v.type === 'button' &&
          v.props['aria-label'] === t.compte.motDePasse.afficher &&
          v.props['aria-pressed'] === false &&
          v.props.type === 'button',
      );
      expect(champs.length).toBe(volet === 'connexion' ? 1 : 2);
      expect(yeux.length).toBe(champs.length);
    }
  });

  test('le bouton œil bascule : même nom, aria-pressed vrai, saisie en clair', () => {
    const champSeul = () => ChampMotDePasse({ id: 'mdp', value: 'secret', onValue: () => {} });
    const oeil = (noeuds: VNode[]) => noeuds.find((v) => v.type === 'button');
    const saisie = (noeuds: VNode[]) => noeuds.find((v) => v.type === 'input');
    let noeuds = rendre(champSeul);
    expect(saisie(noeuds)?.props.type).toBe('password');
    declencher(oeil(noeuds), 'onClick');
    noeuds = rendre(champSeul);
    expect(oeil(noeuds)?.props['aria-label']).toBe(t.compte.motDePasse.afficher);
    expect(oeil(noeuds)?.props.title).toBe(t.compte.motDePasse.afficher);
    expect(oeil(noeuds)?.props['aria-pressed']).toBe(true);
    expect(saisie(noeuds)?.props.type).toBe('text');
  });

  test('inscription et nouveau : jauge présente ; connexion : absente', () => {
    const jauge = (noeuds: VNode[]) => noeuds.find((v) => v.props.class === 'jauge');
    ui({ connexion: 'inscription' });
    let noeuds = rendre();
    expect(texte(jauge(noeuds))).toContain(t.compte.motDePasse.regle);
    taper(noeuds, t.compte.password, 'correct-horse-battery');
    noeuds = rendre();
    expect(jauge(noeuds)?.props['data-niveau']).toBe(4);
    expect(texte(jauge(noeuds))).toContain(t.compte.motDePasse.niveaux[4]);
    // Le champ cite la règle : un lecteur d'écran la lit avec lui.
    const decrit = String(champ(noeuds, t.compte.password).props['aria-describedby']);
    expect(
      noeuds.some((v) => decrit.includes(String(v.props.id)) && v.props.class === 'jauge-texte'),
    ).toBe(true);
    ui({ connexion: 'nouveau' });
    expect(jauge(rendre())).toBeDefined();
    ui({ connexion: 'connexion' });
    expect(jauge(rendre())).toBeUndefined();
  });

  test('Google disponible : bouton « Continuer avec Google » et séparateur « ou » sur connexion et inscription ; absent sur oubli et nouveau', async () => {
    compte.googleDisponible.mockResolvedValue(true);
    ui({ connexion: 'connexion' });
    rendre();
    await attendre();
    for (const volet of ['connexion', 'inscription'] as const) {
      ui({ connexion: volet });
      const noeuds = rendre();
      expect(boutonGoogle(noeuds)?.props.type).toBe('button');
      expect(texte(separateur(noeuds))).toBe(t.compte.google.ou);
    }
    for (const volet of ['oubli', 'nouveau'] as const) {
      ui({ connexion: volet });
      const noeuds = rendre();
      expect(boutonGoogle(noeuds)).toBeUndefined();
      expect(separateur(noeuds)).toBeUndefined();
    }
  });

  test('Google indisponible : ni bouton ni séparateur', async () => {
    compte.googleDisponible.mockResolvedValue(false);
    ui({ connexion: 'connexion' });
    rendre();
    await attendre();
    const noeuds = rendre();
    expect(boutonGoogle(noeuds)).toBeUndefined();
    expect(separateur(noeuds)).toBeUndefined();
  });

  test('inscription : le clic Google vaut acceptation des CGU, dites sous le bouton, sans la case', async () => {
    compte.googleDisponible.mockResolvedValue(true);
    ui({ connexion: 'inscription' });
    rendre();
    await attendre();
    const noeuds = rendre();
    const phrase = noeuds.find((v) => v.props.class === 'field-hint compte-google-cgu');
    expect(texte(phrase)).toBe(
      `${t.compte.google.accepteAvant}${t.compte.acceptLink}${t.compte.google.accepteApres}`,
    );
    const lien = noeuds.find((v) => v.type === 'a' && texte(v) === t.compte.acceptLink);
    expect(lien?.props.href).toBe('/cgu/');
    declencher(boutonGoogle(noeuds), 'onClick');
    await attendre();
    expect(compte.continuerAvecGoogle).toHaveBeenCalledWith('inscription');
    const cgu = rendre().find((v) => v.type === 'input' && v.props.type === 'checkbox');
    expect(cgu?.props['aria-invalid']).toBeUndefined();
  });

  test('connexion : pas de phrase des CGU sous le bouton Google', async () => {
    compte.googleDisponible.mockResolvedValue(true);
    ui({ connexion: 'connexion' });
    rendre();
    await attendre();
    const phrase = rendre().find((v) => v.props.class === 'field-hint compte-google-cgu');
    expect(phrase).toBeUndefined();
  });

  test('connexion : clic Google part chez Google, sans CGU', async () => {
    compte.googleDisponible.mockResolvedValue(true);
    ui({ connexion: 'connexion' });
    rendre();
    await attendre();
    declencher(boutonGoogle(rendre()), 'onClick');
    await attendre();
    expect(compte.continuerAvecGoogle).toHaveBeenCalledWith('connexion');
  });

  test('retour arrière depuis Google : une page restituée du cache redevient disponible', async () => {
    compte.googleDisponible.mockResolvedValue(true);
    compte.continuerAvecGoogle.mockReturnValue(new Promise(() => {}));
    ui({ connexion: 'connexion' });
    rendre();
    await attendre();
    declencher(boutonGoogle(rendre()), 'onClick');
    await attendre();
    expect(boutonGoogle(rendre())?.props.disabled).toBe(true);
    // Une page rechargée normalement (non restituée) ne change rien.
    ecouteurs.get('pageshow')?.({ persisted: false });
    expect(boutonGoogle(rendre())?.props.disabled).toBe(true);
    ecouteurs.get('pageshow')?.({ persisted: true });
    expect(boutonGoogle(rendre())?.props.disabled).toBe(false);
    // Le dialogue démonté ne laisse pas d'écouteur.
    for (const n of nettoyages) n();
    expect(ecouteurs.has('pageshow')).toBe(false);
  });

  test('piège : un champ site_web hors écran, tabindex -1, aria-hidden', () => {
    ui({ connexion: 'inscription' });
    const noeuds = rendre();
    const piege = noeuds.find((v) => v.type === 'input' && v.props.name === 'site_web');
    if (!piege) throw new Error('piège absent');
    expect(piege.props.tabIndex).toBe(-1);
    expect(piege.props['aria-hidden']).toBe('true');
    expect(piege.props.autoComplete).toBe('off');
    const enveloppe = noeuds.find((v) => v.props.class === 'compte-piege');
    expect(enveloppe?.props['aria-hidden']).toBe('true');
    expect([...parcourir(enveloppe)]).toContain(piege);
    // Ni étiquette ni nom accessible : rien ne le présente.
    expect(piege.props.id).toBeUndefined();
    expect(piege.props['aria-label']).toBeUndefined();
    ui({ connexion: 'connexion' });
    expect(rendre().some((v) => v.props.name === 'site_web')).toBe(false);
  });

  test('avis AUCUN_COMPTE : volet inscription, message t.compte.google.aucunCompte', () => {
    ui({ connexion: 'inscription', avisConnexion: { google: 'AUCUN_COMPTE' } });
    const avis = rendre().find((v) => v.props.class === 'compte-avis');
    expect(avis?.props.role).toBe('status');
    expect(texte(avis)).toBe(t.compte.google.aucunCompte);
  });

  test('avis INSCRIPTIONS_FERMEES et AUTRE : les phrases déjà connues', () => {
    ui({ connexion: 'connexion', avisConnexion: { google: 'INSCRIPTIONS_FERMEES' } });
    expect(texte(rendre())).toContain(t.compte.errors.signupClosed);
    ui({ connexion: 'connexion', avisConnexion: { google: 'AUTRE' } });
    expect(texte(rendre())).toContain(t.compte.errors.other);
  });
});
