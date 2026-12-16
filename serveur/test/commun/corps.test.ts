/**
 * `lireTexte` et `lireObjetPortable` (`src/commun/corps.ts`), sans la pile : le corps d'une requête lu
 * avec un plafond, que `content-length` l'annonce ou non, puis lu en JSON portable. Le refus par
 * l'en-tête est aussi éprouvé de bout en bout dans emettre.test.ts.
 */
import { expect, it } from 'vitest';
import { fromPortableJson, toPortableJson } from '../../../site-src/shared/portable.ts';
import {
  cheminInadmissible,
  exigerAdmissible,
  lireObjetPortable,
  lireTexte,
  OUVRANTS_MAX,
  PROFONDEUR_MAX,
  serialiser,
  VIRGULES_MAX,
} from '../../src/commun/corps.ts';
import { sousTasBorne } from './sous-tas-borne.ts';

type Large = {
  refusees: Record<string, number | string>;
  pire: {
    conteneurs: number;
    virgules: number;
    profondeur: number;
    taille_Mio: number;
    vivant_Mio: number;
    tas_Mio: number;
  };
};

type Corps = {
  code: string;
  message: string;
  details: { code: string; path: string; message: string }[];
};

/** Un corps envoyé par morceaux, sans `content-length`. */
function parMorceaux(morceaux: string[]): Request {
  const encodeur = new TextEncoder();
  const flux = new ReadableStream<Uint8Array>({
    start(controle) {
      for (const morceau of morceaux) controle.enqueue(encodeur.encode(morceau));
      controle.close();
    },
  });
  // Node exige `duplex` pour un corps en flux.
  return new Request('http://localhost/', {
    method: 'POST',
    body: flux,
    duplex: 'half',
  } as RequestInit);
}

async function refus(promesse: Promise<unknown>): Promise<Response> {
  try {
    await promesse;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
  throw new Error('aucun refus');
}

it('sous le plafond, le corps est rendu en texte, morceaux réassemblés', async () => {
  expect(await lireTexte(parMorceaux(['{"a":', '"é"}']), 100)).toEqual('{"a":"é"}');
  expect(await lireTexte(new Request('http://localhost/', { method: 'POST' }))).toEqual('');
});

it('au-delà du plafond sans content-length : 413 ANOMALIES, Issue CORPS', async () => {
  const reponse = await refus(lireTexte(parMorceaux(['x'.repeat(60), 'x'.repeat(60)]), 100));
  expect(reponse.status).toEqual(413);
  const corps = (await reponse.json()) as Corps;
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.details[0]?.code).toEqual('CORPS');
});

it('un content-length au-delà du plafond refuse avant toute lecture', async () => {
  const req = new Request('http://localhost/', {
    method: 'POST',
    body: 'x'.repeat(200),
    headers: { 'content-length': '200' },
  });
  const reponse = await refus(lireTexte(req, 100));
  expect(reponse.status).toEqual(413);
  expect(req.bodyUsed).toEqual(false);
  await reponse.body?.cancel();
});

it('lireObjetPortable : un objet, ses octets rendus en Uint8Array', () => {
  const octets = Uint8Array.of(1, 2, 3);
  const corps = lireObjetPortable(toPortableJson({ pdf: octets, n: 1 }), 'message');
  expect(corps).toEqual({ pdf: octets, n: 1 });
});

it('lireObjetPortable : ni du JSON ni un objet, 422 ANOMALIES sous le message donné', async () => {
  for (const texte of ['pas du JSON', '', '[1]', '"texte"', 'null', '{"pdf":{"$bytes":"%%%"}}']) {
    const reponse = await refus(Promise.resolve().then(() => lireObjetPortable(texte, 'message')));
    expect(reponse.status, texte).toEqual(422);
    const corps = (await reponse.json()) as Corps;
    expect(corps.code, texte).toEqual('ANOMALIES');
    expect(corps.message, texte).toEqual('message');
    expect(corps.details[0]?.code, texte).toEqual('CORPS');
    expect(corps.details[0]?.path, texte).toEqual('');
  }
});

/** Un corps à `n` conteneurs ouverts à la fois : `{"a":{"a":…0…}}`. */
const imbrique = (n: number): string => `${'{"a":'.repeat(n)}0${'}'.repeat(n)}`;

/** Un corps `{"a":[0,0,…]}` qui compte exactement `virgules` virgules hors chaînes (2 conteneurs). */
const large = (virgules: number): string =>
  `{"a":[${Array(virgules + 1)
    .fill(0)
    .join(',')}]}`;

/** Un corps `{"a":[[],[],…]}` qui compte exactement `n` conteneurs (n - 3 virgules). */
const conteneurs = (n: number): string =>
  `{"a":[${Array(n - 2)
    .fill('[]')
    .join(',')}]}`;

/** Refuse `texte` : 422 `ANOMALIES`, une `Issue` `CORPS` au chemin vide dont le message cite `plafond`. */
async function refuseParLePlafond(texte: string, plafond: number): Promise<void> {
  const reponse = await refus(Promise.resolve().then(() => lireObjetPortable(texte, 'message')));
  expect(reponse.status).toEqual(422);
  const corps = (await reponse.json()) as Corps;
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.message).toEqual('message');
  expect(corps.details.length).toEqual(1);
  expect(corps.details[0]?.code).toEqual('CORPS');
  expect(corps.details[0]?.path).toEqual('');
  expect(corps.details[0]?.message.includes(String(plafond)), corps.details[0]?.message).toBe(true);
}

it('lireObjetPortable : profondeur plafonnée (PROFONDEUR_MAX), avant le décodage', async () => {
  expect(Object.keys(lireObjetPortable(imbrique(PROFONDEUR_MAX), 'message'))).toEqual(['a']);
  await refuseParLePlafond(imbrique(PROFONDEUR_MAX + 1), PROFONDEUR_MAX);
});

it('lireObjetPortable : virgules plafonnées (VIRGULES_MAX), avant le décodage', async () => {
  expect(Object.keys(lireObjetPortable(large(VIRGULES_MAX), 'message'))).toEqual(['a']);
  await refuseParLePlafond(large(VIRGULES_MAX + 1), VIRGULES_MAX);
});

it('lireObjetPortable : conteneurs plafonnés (OUVRANTS_MAX), avant le décodage', async () => {
  expect(Object.keys(lireObjetPortable(conteneurs(OUVRANTS_MAX), 'message'))).toEqual(['a']);
  await refuseParLePlafond(conteneurs(OUVRANTS_MAX + 1), OUVRANTS_MAX);
});

it('lireObjetPortable : 300 000 chaînes de 16 tableaux (peu de virgules, 4,8 millions de conteneurs) sont refusées', async () => {
  // Le premier enfant d'un conteneur n'a pas de virgule : les virgules (299 999) comptent des
  // voisins, non des conteneurs. Ce corps de 9,7 Mio passait le plafond des virgules et épuisait 256 Mo.
  const seize = `${'['.repeat(16)}0${']'.repeat(16)}`;
  const texte = `{"a":[${Array(300_000).fill(seize).join(',')}]}`;
  await refuseParLePlafond(texte, OUVRANTS_MAX);
});

it('lireObjetPortable : les crochets, accolades et virgules d’une chaîne ne comptent pas', () => {
  // Plus de virgules, de crochets et d'accolades qu'aucun plafond n'en admet, dans une chaîne : rien à
  // compter.
  const chaine = `${','.repeat(VIRGULES_MAX + 1)}${'['.repeat(OUVRANTS_MAX + 1)}${'{'.repeat(PROFONDEUR_MAX + 1)}`;
  expect(lireObjetPortable(JSON.stringify({ a: chaine, b: [1, 2] }), 'message').b).toEqual([1, 2]);
});

it('lireObjetPortable : les guillemets échappés et les barres obliques inverses ne trompent pas le pré-examen', async () => {
  const BARRE = '\\';
  const ouvrants = '['.repeat(PROFONDEUR_MAX + 6);
  // Barre puis guillemet : le guillemet est échappé, la chaîne continue, et les `[` en font partie.
  const dansLaChaine = `{"a":"x${BARRE}"${ouvrants}"}`;
  expect(lireObjetPortable(dansLaChaine, 'message').a).toEqual(`x"${ouvrants}`);
  // Deux barres puis un guillemet : une barre échappée, le guillemet ferme la chaîne, et les `[`
  // qui suivent sont du JSON.
  const horsDeLaChaine = `{"a":"x${BARRE}${BARRE}","b":${ouvrants}${']'.repeat(PROFONDEUR_MAX + 6)}}`;
  const reponse = await refus(
    Promise.resolve().then(() => lireObjetPortable(horsDeLaChaine, 'message')),
  );
  expect(reponse.status).toEqual(422);
  // Une suite de barres : de rang pair, le guillemet ferme la chaîne ; de rang impair, il est échappé.
  expect(lireObjetPortable(`{"a":"${BARRE.repeat(4)}"}`, 'message').a).toEqual(BARRE.repeat(2));
  expect(lireObjetPortable(`{"a":"${BARRE.repeat(3)}""}`, 'message').a).toEqual(`${BARRE}"`);
});

it('lireObjetPortable : sous 256 Mo, les corps de 10 Mio qui épuiseraient le tas sont refusés, et la pire forme admise connue traverse tout le chemin à moins de 140 Mio vivants', async () => {
  // `JSON.parse` et son réviseur coûtent bien plus que le texte : un worker qui meurt de mémoire
  // emporte les requêtes des autres. Un processus à part, au tas plafonné. Les plafonds sont choisis
  // par cette mesure. La pire forme admise connue (decodage-large.ts, test/commun : 10 Mio, 64 niveaux, 100 000
  // conteneurs et 150 000 virgules, un caractère non latin dans la clé racine, une chaîne de
  // remplissage) est décodée, contrôlée et sérialisée (compacte : l'indentation de 2 espaces, à 64
  // niveaux, y ajoutait près de 90 Mio de texte que `jsonb` jette). Le tas vivant, après un
  // ramasse-miettes forcé, est la mesure stable : sous 140 Mio. Le tas à la fin, sans ramasse-miettes,
  // dépend du moment des collectes : il reste sous 200 Mio.
  const resultat = await sousTasBorne<Large>('decodage-large.ts', ['--expose-gc']);
  expect(resultat.refusees).toEqual({
    objets_vides: 422,
    tableaux_de_un: 422,
    objets_de_un: 422,
    chaines_de_seize: 422,
    ouvrants: 422,
  });
  // La forme mesurée atteint les quatre limites : profondeur, conteneurs, virgules et 10 Mio.
  expect(resultat.pire.conteneurs).toEqual(OUVRANTS_MAX);
  expect(resultat.pire.virgules).toEqual(VIRGULES_MAX);
  expect(resultat.pire.profondeur).toEqual(PROFONDEUR_MAX);
  expect(resultat.pire.taille_Mio >= 9.9, `taille : ${resultat.pire.taille_Mio} Mio`).toBe(true);
  expect(resultat.pire.vivant_Mio < 140, `tas vivant : ${resultat.pire.vivant_Mio} Mio`).toBe(true);
  expect(resultat.pire.tas_Mio < 200, `tas final : ${resultat.pire.tas_Mio} Mio`).toBe(true);
}, 120_000);

it('cheminInadmissible : un texte propre, des paires de substituts valides, des octets', () => {
  expect(cheminInadmissible({ a: ['é', '🙂', { b: 'x' }], '🙂': 1, n: 3, v: null })).toEqual(
    undefined,
  );
  expect(cheminInadmissible({ pdf: Uint8Array.of(0, 1, 2) })).toEqual(undefined);
  expect(cheminInadmissible('texte')).toEqual(undefined);
});

it('cheminInadmissible : le chemin du premier caractère nul ou demi-substitut isolé', () => {
  expect(cheminInadmissible({ a: 'x\u0000' })).toEqual('.a');
  expect(cheminInadmissible({ lignes: [{ ok: 1 }, { b: ['x', 'y\ud800z'] }] })).toEqual(
    '.lignes[1].b[1]',
  );
  // Moitié haute en fin de texte, moitié basse seule.
  expect(cheminInadmissible(['\ud83d'])).toEqual('[0]');
  expect(cheminInadmissible(['\ude00 '])).toEqual('[0]');
  // Le premier dans l'ordre du document.
  expect(cheminInadmissible({ a: '\u0000', b: { c: '\u0000' } })).toEqual('.a');
  // Une clé fautive : le chemin est celui de l'objet qui la porte, la clé n'est pas rendue.
  expect(cheminInadmissible({ x: { 'k\u0000': 1 } })).toEqual('.x');
  // Un chemin démesuré est tronqué.
  const cle = 'k'.repeat(1000);
  expect((cheminInadmissible({ [cle]: '\u0000' }) ?? '').length <= 201).toBe(true);
});

it('cheminInadmissible : une imbrication très profonde ne fait pas déborder la pile', () => {
  let profond: unknown = 'x';
  for (let i = 0; i < 100_000; i++) profond = [profond];
  expect(cheminInadmissible(profond)).toEqual(undefined);
  let fautif: unknown = '\u0000';
  for (let i = 0; i < 100_000; i++) fautif = { a: fautif };
  expect((cheminInadmissible(fautif) ?? '').length <= 201).toBe(true);
});

it('cheminInadmissible : la mémoire suit la profondeur, non la largeur (5 millions d’éléments sous 256 Mo)', async () => {
  // Un tableau large qu'un corps de 10 Mio peut porter : un parcours qui empile chaque élément avant de
  // le visiter dépasse 256 Mo (la limite qu'avaient les fonctions hébergées). Un processus à part, au tas
  // plafonné, pour qu'il meure là et non avec les tests.
  expect(await sousTasBorne<unknown>('parcours-large.ts')).toEqual({
    propre: null,
    fautif: '.form.a[4999999]',
  });
}, 120_000);

it('serialiser : le JSON portable de la valeur ; trop imbriquée, 422 ANOMALIES sous le chemin donné', async () => {
  const valeur = { a: [1, 'é'], pdf: Uint8Array.of(1, 2, 3) };
  // Compacte : l'indentation ne sert à rien en `jsonb`, et à 64 niveaux elle pèse des dizaines de Mio.
  const texte = serialiser(valeur, 'form', 'CORPS', 'refusé');
  expect(texte).toEqual(toPortableJson(valeur, { compact: true }));
  expect(!texte.includes('\n'), texte).toBe(true);
  // La même valeur que l'écriture indentée (celle des sauvegardes du Studio) une fois relue.
  expect(fromPortableJson(texte)).toEqual(fromPortableJson(toPortableJson(valeur)));

  // `toPortableJson` (un remplaçant par nœud) lève bien avant le JSON ordinaire : la lecture du corps
  // en admet davantage que l'écriture.
  let profond: unknown = 'x';
  for (let i = 0; i < 20_000; i++) profond = [profond];
  let reponse: Response | undefined;
  try {
    serialiser(profond, 'form', 'CORPS', 'refusé');
  } catch (e) {
    reponse = e as Response;
  }
  if (!(reponse instanceof Response)) throw new Error('aucun refus');
  expect(reponse.status).toEqual(422);
  const corps = (await reponse.json()) as Corps;
  expect(corps.code).toEqual('ANOMALIES');
  expect(corps.message).toEqual('refusé');
  expect(corps.details.map((d: { code: string; path: string }) => [d.code, d.path])).toEqual([
    ['CORPS', 'form'],
  ]);
});

it('cheminInadmissible avec contrôles : tout caractère C0 refusé, sauf tabulation et fins de ligne', () => {
  // Sans l'option, seuls le NUL et les demi-substituts sont refusés (ce que jsonb refuse).
  expect(cheminInadmissible({ a: 'x\u0001' })).toEqual(undefined);
  expect(cheminInadmissible({ a: 'x\u0001' }, true)).toEqual('.a');
  for (const code of [0x00, 0x01, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f]) {
    expect(cheminInadmissible(['ok', `a${String.fromCharCode(code)}`], true), `${code}`).toEqual(
      '[1]',
    );
  }
  // Tabulation, saut de ligne, retour chariot, DEL, C1 et caractères non ASCII passent.
  expect(cheminInadmissible(['a\tb\nc\r\nd\u007f\u0085é€🙂'], true)).toEqual(undefined);
  // Les demi-substituts et les clés restent refusés.
  expect(cheminInadmissible({ a: 'x\ud800' }, true)).toEqual('.a');
  expect(cheminInadmissible({ x: { 'k\u0001': 1 } }, true)).toEqual('.x');
});

it('exigerAdmissible avec contrôles : 422 ANOMALIES, le chemin du champ en cause', async () => {
  exigerAdmissible({ objet: 'a\tb', corps: 'a\r\nb' }, '', 'CORPS', 'refusé', true);
  const refus = (valeur: unknown): Response => {
    try {
      exigerAdmissible(valeur, '', 'CORPS', 'refusé', true);
    } catch (e) {
      return e as Response;
    }
    throw new Error('aucun refus');
  };
  for (const [valeur, path] of [
    [{ objet: 'a', corps: 'x\u0000y' }, 'corps'],
    [{ objet: 'a\u001b', corps: 'x' }, 'objet'],
    [{ objet: 'a', corps: 'x\udc00' }, 'corps'],
  ] as const) {
    const reponse = refus(valeur);
    expect(reponse.status).toEqual(422);
    const corps = (await reponse.json()) as Corps;
    expect(corps.code).toEqual('ANOMALIES');
    expect(corps.message).toEqual('refusé');
    expect(corps.details.map((d: { code: string; path: string }) => [d.code, d.path])).toEqual([
      ['CORPS', path],
    ]);
  }
});
