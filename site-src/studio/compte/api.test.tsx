import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** L'état de chaque crochet, par rang d'appel : valeurs, références, dépendances des effets. */
  cases: [] as unknown[],
  rang: 0,
  effets: [] as (() => void)[],
  nettoyages: new Map<number, () => void>(),
}));

vi.mock('preact/hooks', () => {
  const prendre = <T,>(init: () => T): [number, T] => {
    const k = h.rang++;
    if (!(k in h.cases)) h.cases[k] = init();
    return [k, h.cases[k] as T];
  };
  return {
    useState: (initial: unknown) => {
      const [k, valeur] = prendre(() =>
        typeof initial === 'function' ? (initial as () => unknown)() : initial,
      );
      const poser = (v: unknown) => {
        h.cases[k] = typeof v === 'function' ? (v as (x: unknown) => unknown)(h.cases[k]) : v;
      };
      return [valeur, poser];
    },
    useRef: (v: unknown) => prendre(() => ({ current: v }))[1],
    useMemo: (f: () => unknown) => f(),
    useCallback: (f: unknown) => f,
    useId: () => 'id',
    useContext: (c: { __?: unknown }) => c.__,
    useLayoutEffect: () => undefined,
    useEffect: (effet: () => unknown, deps?: unknown[]) => {
      const k = h.rang++;
      const avant = h.cases[k] as unknown[] | undefined;
      const memes =
        avant !== undefined &&
        deps !== undefined &&
        deps.length === avant.length &&
        deps.every((d, n) => Object.is(d, avant[n]));
      if (memes) return;
      h.cases[k] = deps;
      h.effets.push(() => {
        h.nettoyages.get(k)?.();
        const nettoyer = effet();
        if (typeof nettoyer === 'function') h.nettoyages.set(k, nettoyer as () => void);
        else h.nettoyages.delete(k);
      });
    },
  };
});

const faux = vi.hoisted(() => ({
  clesApi: vi.fn(),
  creerCleApi: vi.fn(),
  revoquerCleApi: vi.fn(),
  usageApi: vi.fn(),
}));
vi.mock('./serveur.js', async (original) => {
  const vrai = await original<typeof import('./serveur.js')>();
  // Chaque méthode rend la réponse du serveur, ou l'`ErreurServeur` que le client lèverait.
  const appeler =
    (nom: keyof typeof faux) =>
    async (...a: unknown[]) => {
      const r = await faux[nom](...a);
      if (r instanceof vrai.ErreurServeur) throw r;
      return r;
    };
  return {
    ...vrai,
    serveurHttp: () => ({
      clesApi: appeler('clesApi'),
      creerCleApi: appeler('creerCleApi'),
      revoquerCleApi: appeler('revoquerCleApi'),
      usageApi: appeler('usageApi'),
    }),
  };
});

import { formatDate, t } from '../i18n.js';
import { Dialog, Input, Select } from '../ui.js';
import { Api } from './api.js';
import type { CleApi, UsageApi } from './serveur.js';
import { refusServeur } from './test-aide.js';

type VNode = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

/** Tous les nœuds de l'arbre rendu ; la saisie d'un champ (`Field`, une fonction) est dépliée. */
function* parcourir(n: unknown): Generator<VNode> {
  if (Array.isArray(n)) {
    for (const x of n) yield* parcourir(x);
    return;
  }
  if (!n || typeof n !== 'object' || !('props' in n)) return;
  const v = n as VNode;
  yield v;
  const enfants = v.props.children;
  yield* parcourir(
    typeof enfants === 'function'
      ? (enfants as (id: string, i: boolean) => unknown)('id', false)
      : enfants,
  );
}

/** Un rendu : le composant appelé, puis les effets dont les dépendances ont changé. */
function rendre<P>(composant: (p: P) => unknown, props: P): VNode[] {
  h.rang = 0;
  const arbre = [...parcourir(composant(props))];
  for (const effet of h.effets.splice(0)) effet();
  return arbre;
}

/** Démonte : les effets sont nettoyés, l'état oublié (le panneau fermé ne garde rien). */
function demonter(): void {
  for (const nettoyer of h.nettoyages.values()) nettoyer();
  h.nettoyages.clear();
  h.cases.length = 0;
  h.effets.length = 0;
}

/** Le texte affiché : les enfants textuels de tous les nœuds, et l'aide des champs. */
const texte = (arbre: VNode[]): string =>
  arbre
    .flatMap((v) => [v.props.children, v.props.hint].flat())
    .filter((c) => typeof c === 'string' || typeof c === 'number')
    .join(' ');

/** Laisse passer les promesses en cours (lectures, appels du faux client). */
const attendre = () => new Promise((resolve) => setTimeout(resolve, 0));

const phrases = t.compte.api;
const fermer = vi.fn();
const afficher = () => rendre(Api, { fermer });

const CLE_COMPLETE = 'fx_test_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIj';

const ACTIVE: CleApi = {
  id: 'k-1',
  nom: 'Caisse du magasin',
  mode: 'live',
  prefixe: 'fx_live_AbCd',
  cree_le: '2026-12-01T09:00:00.000Z',
  derniere_utilisation_le: '2026-12-10T23:30:00.000Z',
  revoquee_le: null,
};
const REVOQUEE: CleApi = {
  ...ACTIVE,
  id: 'k-2',
  nom: 'Ancien script',
  mode: 'test',
  prefixe: 'fx_test_ZyXw',
  derniere_utilisation_le: null,
  revoquee_le: '2026-12-05T08:00:00.000Z',
};
const USAGE: UsageApi = {
  offre: 'decouverte',
  periode_debut: '2026-12-01',
  // La fin de période est exclue : c'est le jour du renouvellement.
  periode_fin: '2027-01-01',
  factures: { quota: 1000, consommees: 3 },
  validations: { quota: null, consommees: 42 },
  cles_live: { quota: 1, actives: 1 },
};

beforeEach(() => {
  for (const f of Object.values(faux)) f.mockReset();
  faux.clesApi.mockResolvedValue([ACTIVE, REVOQUEE]);
  faux.usageApi.mockResolvedValue(USAGE);
});

afterEach(() => {
  demonter();
  fermer.mockReset();
  vi.unstubAllGlobals();
});

/** Charge la page : premier rendu, lectures, second rendu. */
async function charger(): Promise<VNode[]> {
  afficher();
  await attendre();
  return afficher();
}

/** Appelle le gestionnaire `nom` du nœud ; lève s'il manque (le test aurait cherché au mauvais endroit). */
function agir(noeud: VNode | undefined, nom: string, ...args: unknown[]): void {
  const f = noeud?.props[nom];
  if (typeof f !== 'function') throw new Error(`gestionnaire ${nom} absent`);
  f(...args);
}

const bouton = (arbre: VNode[], libelle: string) =>
  arbre.find((v) => v.props.children === libelle && typeof v.props.onClick === 'function');
/** Le dialogue de ce titre : celui de la clé créée, ou celui de la révocation. */
const dialogue = (arbre: VNode[], titre: string = phrases.cree.titre) =>
  arbre.find((v) => v.type === Dialog && v.props.title === titre);

/** Saisit le nom, choisit le mode, envoie le formulaire, et rend la page après la réponse. */
async function creer(nom: string, mode: 'live' | 'test'): Promise<VNode[]> {
  let arbre = await charger();
  agir(
    arbre.find((v) => v.type === Input),
    'onValue',
    nom,
  );
  arbre = afficher();
  agir(
    arbre.find((v) => v.type === Select),
    'onValue',
    mode,
  );
  arbre = afficher();
  const formulaire = arbre.find((v) => v.type === 'form');
  agir(formulaire, 'onSubmit', { preventDefault: () => undefined });
  await attendre();
  return afficher();
}

describe('la rubrique API du Studio', () => {
  test('l’usage du mois, les clés (révoquées comprises) et le lien vers la documentation', async () => {
    const arbre = await charger();
    const vu = texte(arbre);
    expect(vu).toContain('3 / 1000');
    expect(vu).toContain('42 · sans plafond');
    expect(vu).toContain(phrases.usage.renouvellement(formatDate('2027-01-01')));
    for (const cle of [ACTIVE, REVOQUEE]) {
      expect(vu).toContain(cle.nom);
      expect(vu).toContain(cle.prefixe);
    }
    // 23 h 30 UTC le 10 décembre : il est 0 h 30 le 11 à Paris.
    expect(vu).toContain(`${phrases.cles.derniere} : ${formatDate('2026-12-11')}`);
    // Le nom n'est jamais accompagné de la clé complète : seul le préfixe est connu.
    expect(vu).not.toContain(CLE_COMPLETE);
    expect(
      arbre.some(
        (v) => v.type === 'a' && v.props.href === (t.lang === 'en' ? '/en/api/' : '/api/'),
      ),
    ).toBe(true);
    // Une clé révoquée est grisée et n'a plus de bouton ; l'active a le sien.
    expect(arbre.filter((v) => v.props['data-revoquee'] === 'true')).toHaveLength(1);
    expect(arbre.filter((v) => v.props['data-action'] === 'revoquer')).toHaveLength(1);
  });

  test('la clé créée s’affiche une fois, avec son avertissement, puis disparaît à la fermeture', async () => {
    faux.creerCleApi.mockResolvedValue({ ...ACTIVE, id: 'k-3', mode: 'test', cle: CLE_COMPLETE });
    const arbre = await creer('  Essais  ', 'test');
    expect(faux.creerCleApi).toHaveBeenCalledWith('Essais', 'test');
    // La liste est relue : la nouvelle clé y figure par son préfixe.
    expect(faux.clesApi).toHaveBeenCalledTimes(2);
    const vue = dialogue(arbre);
    expect(vue?.props.open).toBe(true);
    const affiche = texte([...parcourir(vue?.props.children)]);
    expect(affiche).toContain(CLE_COMPLETE);
    expect(affiche).toContain(phrases.cree.avertissement);
    expect(bouton([...parcourir(vue?.props.children)], t.app.copy)).toBeDefined();
    // Hors du dialogue, la clé complète n'est nulle part dans la page.
    const dedans = new Set([vue, ...parcourir(vue?.props.children)]);
    expect(texte(arbre.filter((v) => !dedans.has(v)))).not.toContain(CLE_COMPLETE);

    // Fermé : la clé n'est plus dans l'état, donc plus nulle part.
    agir(vue, 'onClose');
    const apres = afficher();
    expect(dialogue(apres)?.props.open).toBe(false);
    expect(JSON.stringify(h.cases)).not.toContain(CLE_COMPLETE);
    expect(texte(apres)).not.toContain(CLE_COMPLETE);
  });

  test('la copie est annoncée, et son refus aussi', async () => {
    faux.creerCleApi.mockResolvedValue({ ...ACTIVE, id: 'k-3', cle: CLE_COMPLETE });
    const ecrire = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText: ecrire } });
    let arbre = await creer('Essais', 'test');
    const contenu = () => [...parcourir(dialogue(afficher())?.props.children)];
    const annonce = (a: VNode[]) => a.find((v) => v.props.role === 'status');
    expect(annonce(arbre)).toBeDefined();
    agir(bouton(contenu(), t.app.copy), 'onClick');
    await attendre();
    expect(ecrire).toHaveBeenCalledWith(CLE_COMPLETE);
    arbre = contenu();
    expect(texte([annonce(arbre) as VNode])).toBe(t.app.copied);

    // Le presse-papiers refuse : la phrase le dit, annoncée aussi.
    ecrire.mockRejectedValue(new Error('refusé'));
    agir(bouton(arbre, t.app.copy) ?? bouton(arbre, t.app.copied), 'onClick');
    await attendre();
    arbre = contenu();
    expect(texte([annonce(arbre) as VNode])).toBe(phrases.cree.copieImpossible);
    expect(texte(arbre)).toContain(phrases.cree.copieImpossible);
  });

  test('fermer le panneau avant le dialogue n’en garde rien, et rien n’est conservé dans le navigateur', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem, getItem: () => null });
    faux.creerCleApi.mockResolvedValue({ ...ACTIVE, id: 'k-3', cle: CLE_COMPLETE });
    await creer('Essais', 'live');
    expect(JSON.stringify(h.cases)).toContain(CLE_COMPLETE);
    demonter();
    expect(JSON.stringify(h.cases)).not.toContain(CLE_COMPLETE);
    expect(setItem).not.toHaveBeenCalled();
  });

  test('« révoquer » demande confirmation, puis grise la ligne', async () => {
    const revoquee = { ...ACTIVE, revoquee_le: '2026-12-15T10:00:00.000Z' };
    faux.revoquerCleApi.mockResolvedValue(revoquee);
    // Le serveur, relu après la révocation, la rend révoquée.
    faux.clesApi.mockResolvedValueOnce([ACTIVE, REVOQUEE]).mockResolvedValue([revoquee, REVOQUEE]);
    let arbre = await charger();
    agir(
      arbre.find((v) => v.props['data-action'] === 'revoquer'),
      'onClick',
    );
    arbre = afficher();
    // La confirmation nomme la clé ; rien n'est encore parti.
    expect(faux.revoquerCleApi).not.toHaveBeenCalled();
    const confirmation = dialogue(arbre, phrases.revocation.titre);
    expect(confirmation?.props.open).toBe(true);
    const contenu = [...parcourir(confirmation?.props.children)];
    expect(texte(contenu)).toContain(ACTIVE.nom);

    // Garder la clé : aucun appel.
    agir(bouton(contenu, phrases.revocation.garder), 'onClick');
    expect(faux.revoquerCleApi).not.toHaveBeenCalled();
    agir(
      afficher().find((v) => v.props['data-action'] === 'revoquer'),
      'onClick',
    );
    const encore = [...parcourir(dialogue(afficher(), phrases.revocation.titre)?.props.children)];
    agir(bouton(encore, phrases.revocation.confirmer), 'onClick');
    await attendre();
    expect(faux.revoquerCleApi).toHaveBeenCalledWith('k-1');
    arbre = afficher();
    expect(arbre.filter((v) => v.props['data-revoquee'] === 'true')).toHaveLength(2);
    expect(arbre.filter((v) => v.props['data-action'] === 'revoquer')).toHaveLength(0);
    expect(dialogue(arbre, phrases.revocation.titre)?.props.open).toBe(false);
  });

  test("402 ABONNEMENT : « Votre offre ne permet qu'une clé live. », l’offre dit combien", async () => {
    faux.creerCleApi.mockResolvedValue(
      refusServeur(402, {
        code: 'ABONNEMENT',
        message: 'Votre offre ne permet pas de clé live de plus.',
        details: { offre: 'decouverte', cles_live: 1 },
      }),
    );
    const arbre = await creer('Seconde', 'live');
    expect(texte(arbre)).toContain(phrases.erreurs.abonnement(1));
    expect(phrases.erreurs.abonnement(1)).toBe(
      t.lang === 'fr'
        ? "Votre offre ne permet qu'une clé live."
        : 'Your plan allows only one live key.',
    );
    // Rien n'a été créé : pas de dialogue de clé.
    expect(dialogue(arbre)?.props.open).not.toBe(true);
  });

  test('les autres refus se disent : limite de clés, adresse non confirmée, nom, réseau', async () => {
    const cas: [number, Record<string, unknown>, string][] = [
      [
        409,
        { code: 'REGLE', message: '', details: { regle: 'CLES_MAX' } },
        phrases.erreurs.clesMax,
      ],
      [403, { code: 'NON_CONFIRME', message: '' }, t.compte.erreurs.nonConfirme],
      [400, { code: 'CORPS', message: '', details: { champ: 'nom' } }, phrases.erreurs.nom],
    ];
    for (const [status, corps, attendu] of cas) {
      demonter();
      faux.creerCleApi.mockResolvedValue(refusServeur(status, corps));
      expect(texte(await creer('X', 'test'))).toContain(attendu);
    }
    demonter();
    faux.creerCleApi.mockResolvedValue(refusServeur(0, { code: 'RESEAU', message: '' }));
    expect(texte(await creer('X', 'test'))).toContain(phrases.erreurs.reseau);
  });
});
