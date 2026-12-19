/**
 * La fiche du compte, section mot de passe, sans DOM (même méthode que `connexion.test.ts` : crochets
 * de Preact remplacés, composants appelés comme des fonctions, arbre parcouru). Chaque `useState` prend
 * une case, dans l'ordre des appels d'un rendu : l'ordre est stable d'un rendu à l'autre.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

let etats: unknown[] = [];
let curseur = 0;

vi.mock('preact/hooks', () => ({
  useState: (init: unknown) => {
    const k = curseur++;
    if (!(k in etats)) etats[k] = typeof init === 'function' ? (init as () => unknown)() : init;
    return [
      etats[k],
      (v: unknown) => {
        etats[k] = typeof v === 'function' ? (v as (x: unknown) => unknown)(etats[k]) : v;
      },
    ];
  },
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useMemo: (f: () => unknown) => f(),
  useCallback: (f: unknown) => f,
  useRef: (v: unknown) => ({ current: v }),
  useContext: (c: { __?: unknown }) => c.__,
  useId: () => 'id',
}));

const compte = vi.hoisted(() => ({
  reinitialiser: vi.fn(async (_email: string) => undefined),
  changerMotDePasse: vi.fn(async () => undefined),
}));
vi.mock('./index.js', async (original) => ({
  ...(await original<typeof import('./index.js')>()),
  ...compte,
}));

const { FormulaireMotDePasse } = await import('./motdepasse.js');
const { store, ui } = await import('../store.js');
const { t } = await import('../i18n.js');

type VNode = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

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
}

function texte(n: unknown): string {
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(texte).join('');
  if (!n || typeof n !== 'object' || !('props' in n)) return '';
  return texte((n as VNode).props.children);
}

function rendre(): VNode[] {
  curseur = 0;
  return [...parcourir(FormulaireMotDePasse({}))];
}

const uiAvant = store.get().ui;
const compteUi = (motDePasse: boolean) => ({
  email: 'moi@exemple.fr',
  confirme: true,
  motDePasse,
});

afterEach(() => {
  store.set({ ui: uiAvant });
  etats = [];
  vi.clearAllMocks();
});

describe('la fiche du compte, mot de passe', () => {
  test('compte sans mot de passe : « Créer un mot de passe » envoie le lien de réinitialisation à l’adresse du compte, aucun champ « mot de passe actuel »', async () => {
    ui({ compte: compteUi(false) as never });
    let noeuds = rendre();
    expect(noeuds.some((v) => v.type === 'input')).toBe(false);
    expect(noeuds.some((v) => v.type === 'label' && texte(v) === t.compte.motDePasse.actuel)).toBe(
      false,
    );
    const bouton = noeuds.find(
      (v) => v.type === 'button' && texte(v) === t.compte.motDePasse.creer,
    );
    if (!bouton) throw new Error('bouton absent');
    await (bouton.props.onClick as () => Promise<void>)();
    expect(compte.reinitialiser).toHaveBeenCalledExactlyOnceWith('moi@exemple.fr');
    noeuds = rendre();
    expect(noeuds.some((v) => texte(v) === t.compte.motDePasse.creerEnvoye('moi@exemple.fr'))).toBe(
      true,
    );
  });

  test('compte à mot de passe : trois champs à œil et la jauge sous le nouveau', () => {
    ui({ compte: compteUi(true) as never });
    const noeuds = rendre();
    const champs = noeuds.filter((v) => v.type === 'input' && v.props.type === 'password');
    expect(champs.length).toBe(3);
    const yeux = noeuds.filter(
      (v) => v.type === 'button' && v.props['aria-label'] === t.compte.motDePasse.afficher,
    );
    expect(yeux.length).toBe(3);
    expect(noeuds.filter((v) => v.props.class === 'jauge').length).toBe(1);
    expect(noeuds.some((v) => v.type === 'button' && texte(v) === t.compte.motDePasse.creer)).toBe(
      false,
    );
  });
});
