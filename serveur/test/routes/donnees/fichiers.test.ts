/**
 * Les fichiers de l'entreprise : aller-retour, type reconnu aux octets, plafonds, chemins refusés,
 * isolation de deux entreprises, et refus des écritures pendant la suppression du compte (les cas de
 * `supabase/tests/06-suppression.test.sql`, portés en HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appelerBrut, arreter, base, demarrer, lister } from '../harnais.ts';
import { brut, type Compte, deuxComptes, lire, lu, requete } from './aide.ts';

beforeAll(() => demarrer());
afterAll(arreter);

const FICHIERS = '/serveur/donnees/fichiers';
const MIO = 1024 * 1024;

/** Un PNG de 1 × 1 pixel (en-têtes seuls), suivi de `rembourrage` octets que le décodeur ne lit pas. */
function png(rembourrage = 0): Uint8Array {
  const o = new Uint8Array(33 + 12 + rembourrage);
  o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const vue = new DataView(o.buffer);
  vue.setUint32(8, 13);
  o.set([0x49, 0x48, 0x44, 0x52], 12);
  vue.setUint32(16, 1);
  vue.setUint32(20, 1);
  o[24] = 8;
  o[25] = 2;
  vue.setUint32(33, 0);
  o.set([0x49, 0x45, 0x4e, 0x44], 37);
  return o;
}

/** Une police TrueType factice : la signature, puis `taille - 4` octets. */
const ttf = (taille = 64): Uint8Array => {
  const o = new Uint8Array(taille);
  o.set([0x00, 0x01, 0x00, 0x00], 0);
  return o;
};

const depose = (compte: Compte, chemin: string, octets: Uint8Array) =>
  appelerBrut(`${FICHIERS}/${chemin}`, {
    method: 'PUT',
    headers: { cookie: compte.cookie, 'content-type': 'application/octet-stream' },
    body: octets,
  });

const reponseBrute = (compte: Compte | undefined, methode: string, chemin: string) =>
  requete(compte, methode, `${FICHIERS}/${chemin}`);

const demandeSuppression = (compte: Compte, jours: number | null) =>
  base(
    (sql) =>
      sql`update entreprises
             set suppression_demandee_le = ${jours === null ? null : sql`now() - make_interval(days => ${jours})`}
           where id = ${compte.entrepriseId}`,
  );

describe('fichiers : aller-retour', () => {
  it('dépose, liste, relit et supprime un PNG', async () => {
    const [a] = await deuxComptes();
    const octets = png(10);
    const r = await lu(await depose(a, 'logo-1', octets));
    expect(r.statut).toEqual(200);
    expect(r.corps).toMatchObject({ chemin: 'logo-1', taille: octets.length });
    expect(new Date(r.corps.modifie_le).getTime()).toBeGreaterThan(Date.now() - 60_000);

    const lecture = await reponseBrute(a, 'GET', 'logo-1');
    expect(lecture.status).toEqual(200);
    expect(lecture.headers.get('content-type')).toEqual('image/png');
    expect(lecture.headers.get('x-content-type-options')).toEqual('nosniff');
    expect(new Uint8Array(await lecture.arrayBuffer())).toEqual(octets);

    const liste = await lu(await lire(a, FICHIERS));
    expect(liste.corps.lignes).toEqual([
      { chemin: 'logo-1', taille: octets.length, modifie_le: expect.any(String) },
    ]);
    // Rangé sous le dossier de l'entreprise.
    expect(await lister('fichiers', `${a.entrepriseId}/`)).toEqual([`${a.entrepriseId}/logo-1`]);

    expect((await reponseBrute(a, 'DELETE', 'logo-1')).status).toEqual(204);
    expect((await reponseBrute(a, 'GET', 'logo-1')).status).toEqual(404);
    expect((await reponseBrute(a, 'DELETE', 'logo-1')).status).toEqual(404);
  });

  it('remplace un fichier, garde les sous-dossiers, rend une police en font/ttf', async () => {
    const [a] = await deuxComptes();
    await depose(a, 'font-1', ttf(10));
    expect((await depose(a, 'font-1', ttf(20))).status).toEqual(200);
    await depose(a, 'dossier/police.ttf', ttf(30));
    const lecture = await reponseBrute(a, 'GET', 'font-1');
    expect(lecture.headers.get('content-type')).toEqual('font/ttf');
    expect((await lecture.arrayBuffer()).byteLength).toEqual(20);
    const liste = await lu(await lire(a, FICHIERS));
    expect(liste.corps.lignes.map((l: { chemin: string }) => l.chemin)).toEqual([
      'dossier/police.ttf',
      'font-1',
    ]);
  });

  it('sans session : 401 SESSION', async () => {
    const r = await lu(await reponseBrute(undefined, 'GET', 'logo-1'));
    expect(r.statut).toEqual(401);
    expect(r.corps.code).toEqual('SESSION');
  });
});

describe('fichiers : type et taille', () => {
  it('refuse un PNG renommé .ttf, une police renommée .png, un contenu inconnu', async () => {
    const [a] = await deuxComptes();
    const r = await lu(await depose(a, 'faux.ttf', png()));
    expect(r.statut).toEqual(422);
    expect(r.corps).toMatchObject({ code: 'FICHIER', details: { raison: 'TYPE' } });
    expect((await depose(a, 'faux.png', ttf())).status).toEqual(422);
    expect((await depose(a, 'texte', new TextEncoder().encode('bonjour'))).status).toEqual(422);
    // Une extension quelconque est refusée aussi ; le bon suffixe passe.
    expect((await depose(a, 'logo.pdf', png())).status).toEqual(422);
    expect((await depose(a, 'logo.PNG', png())).status).toEqual(200);
    expect(await lister('fichiers', `${a.entrepriseId}/`)).toEqual([`${a.entrepriseId}/logo.PNG`]);
  });

  it('refuse une image aux dimensions illisibles', async () => {
    const [a] = await deuxComptes();
    const r = await lu(await depose(a, 'casse', Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 1, 2, 3)));
    expect(r.statut).toEqual(422);
    expect(r.corps.details).toEqual({ raison: 'TYPE' });
  });

  it('PNG de 1 Mio accepté, de 1 Mio + 1 octet refusé (413) ; police de 2 Mio / 2 Mio + 1', async () => {
    const [a] = await deuxComptes();
    expect((await depose(a, 'p-ok', png(MIO - 45))).status).toEqual(200);
    const trop = await lu(await depose(a, 'p-trop', png(MIO - 44)));
    expect(trop.statut).toEqual(413);
    expect(trop.corps).toMatchObject({ code: 'FICHIER', details: { raison: 'TAILLE' } });
    expect((await depose(a, 'f-ok', ttf(2 * MIO))).status).toEqual(200);
    expect((await depose(a, 'f-trop', ttf(2 * MIO + 1))).status).toEqual(413);
    expect(await lister('fichiers', `${a.entrepriseId}/`)).toEqual([
      `${a.entrepriseId}/f-ok`,
      `${a.entrepriseId}/p-ok`,
    ]);
  });

  it('un corps envoyé en flux, sans longueur annoncée, est coupé au plafond', async () => {
    const [a] = await deuxComptes();
    let envoyes = 0;
    const flux = new ReadableStream<Uint8Array>({
      pull(controleur) {
        // 64 Mio seraient offerts ; la lecture doit s'arrêter bien avant.
        if (envoyes >= 64) return controleur.close();
        envoyes++;
        controleur.enqueue(new Uint8Array(MIO));
      },
    });
    const r = await appelerBrut(`${FICHIERS}/gros`, {
      method: 'PUT',
      headers: { cookie: a.cookie },
      body: flux,
      duplex: 'half',
    } as RequestInit);
    expect(r.status).toEqual(413);
    expect(envoyes).toBeLessThan(8);
  });
});

describe('fichiers : chemin hors de l’entreprise', () => {
  it('refuse ../, %2e%2e, un chemin absolu, un double encodage : 400 CHEMIN, rien d’écrit', async () => {
    const [a, b] = await deuxComptes();
    const chemins = [
      `..%2f${b.entrepriseId}%2flogo.png`,
      `%2e%2e%2f${b.entrepriseId}%2flogo.png`,
      `%2E%2E%2F${b.entrepriseId}%2Flogo.png`,
      `%252e%252e/${b.entrepriseId}/logo.png`,
      `%252e%252e%252f${b.entrepriseId}%252flogo.png`,
      `dossier%2f..%2f..%2f${b.entrepriseId}%2flogo.png`,
      `%2f${b.entrepriseId}%2flogo.png`,
      `/${b.entrepriseId}/logo.png`,
      `a//b.png`,
      `a%2f%2fb.png`,
      `a%5c..%5clogo.png`,
      `a%5clogo.png`,
      `a%00b.png`,
      `a%0ab.png`,
      `%2e`,
      `%e0%a4%a`,
    ];
    for (const chemin of chemins) {
      for (const methode of ['GET', 'DELETE'] as const) {
        const r = await lu(await reponseBrute(a, methode, chemin));
        expect([methode, chemin, r.statut, r.corps.code]).toEqual([methode, chemin, 400, 'CHEMIN']);
      }
      const r = await lu(await depose(a, chemin, png()));
      expect([chemin, r.statut, r.corps.code]).toEqual([chemin, 400, 'CHEMIN']);
    }
    expect(await lister('fichiers', a.entrepriseId)).toEqual([]);
    expect(await lister('fichiers', b.entrepriseId)).toEqual([]);
  });

  it('un ../ littéral, que le client ou le serveur normalise avant la route, n’atteint jamais un autre dossier', async () => {
    const [a, b] = await deuxComptes();
    await depose(b, 'logo.png', png());
    const r = await reponseBrute(a, 'GET', `../${b.entrepriseId}/logo.png`);
    expect(r.status).toBeGreaterThanOrEqual(400);
    const ecrit = await depose(a, `../${b.entrepriseId}/logo.png`, png(1));
    expect(ecrit.status).toBeGreaterThanOrEqual(400);
    expect(await lister('fichiers', a.entrepriseId)).toEqual([]);
    expect(await lister('fichiers', b.entrepriseId)).toEqual([`${b.entrepriseId}/logo.png`]);
  });

  it('un identifiant d’entreprise dans le chemin désigne un sous-dossier de la sienne', async () => {
    const [a, b] = await deuxComptes();
    await depose(b, 'logo.png', png());
    expect((await depose(a, `${b.entrepriseId}/logo.png`, png(2))).status).toEqual(200);
    expect(await lister('fichiers', a.entrepriseId)).toEqual([
      `${a.entrepriseId}/${b.entrepriseId}/logo.png`,
    ]);
    expect(await lister('fichiers', b.entrepriseId)).toEqual([`${b.entrepriseId}/logo.png`]);
  });
});

describe('fichiers : isolation', () => {
  it('le fichier d’une autre entreprise et un fichier absent rendent le même 404', async () => {
    const [a, b] = await deuxComptes();
    await depose(a, 'logo.png', png(5));
    const absent = await brut(await reponseBrute(b, 'GET', 'absent.png'));
    const autre = await brut(await reponseBrute(b, 'GET', 'logo.png'));
    expect(autre).toEqual(absent);
    expect(autre).toEqual({
      statut: 404,
      texte: JSON.stringify({ code: 'INTROUVABLE', message: 'Introuvable.' }),
    });
    expect(await brut(await reponseBrute(b, 'DELETE', 'logo.png'))).toEqual(absent);
    // Rien n'a bougé chez A, et la liste de B est vide.
    expect((await reponseBrute(a, 'GET', 'logo.png')).status).toEqual(200);
    expect((await lu(await lire(b, FICHIERS))).corps.lignes).toEqual([]);
    expect((await lu(await lire(a, FICHIERS))).corps.lignes).toHaveLength(1);
  });

  it('un même chemin chez deux entreprises : deux fichiers', async () => {
    const [a, b] = await deuxComptes();
    await depose(a, 'logo.png', png(1));
    await depose(b, 'logo.png', png(2));
    expect((await (await reponseBrute(a, 'GET', 'logo.png')).arrayBuffer()).byteLength).toEqual(46);
    expect((await (await reponseBrute(b, 'GET', 'logo.png')).arrayBuffer()).byteLength).toEqual(47);
  });
});

describe('fichiers pendant la suppression du compte', () => {
  // Les 9 cas de supabase/tests/06-suppression.test.sql, dans l'ordre du fichier.
  it('sans demande de suppression, A dépose son logo (cas 1)', async () => {
    const [a] = await deuxComptes();
    expect((await depose(a, 'logo', png())).status).toEqual(200);
  });

  it('suppression demandée : A ne dépose plus, sous aucun nom (cas 2) ; il lit encore (cas 3)', async () => {
    const [a] = await deuxComptes();
    await depose(a, 'logo', png());
    await demandeSuppression(a, 0);
    const r = await lu(await depose(a, 'autre', png()));
    expect(r.statut).toEqual(403);
    expect(r.corps.code).toEqual('SUPPRESSION');
    expect((await depose(a, 'logo', png(9))).status).toEqual(403);
    expect((await reponseBrute(a, 'GET', 'logo')).status).toEqual(200);
    expect((await lu(await lire(a, FICHIERS))).corps.lignes).toHaveLength(1);
    expect(await lister('fichiers', `${a.entrepriseId}/`)).toEqual([`${a.entrepriseId}/logo`]);
  });

  it('suppression demandée : A ne supprime plus (cas 5, inversé), et rien n’est parti (cas 6)', async () => {
    const [a] = await deuxComptes();
    await depose(a, 'logo', png());
    await demandeSuppression(a, 0);
    const r = await lu(await reponseBrute(a, 'DELETE', 'logo'));
    expect(r.statut).toEqual(403);
    expect(r.corps.code).toEqual('SUPPRESSION');
    expect(await lister('fichiers', `${a.entrepriseId}/`)).toEqual([`${a.entrepriseId}/logo`]);
    // La requête refusée pour sa règle passe avant l'absence du fichier.
    expect((await reponseBrute(a, 'DELETE', 'absent')).status).toEqual(403);
  });

  it('une autre entreprise n’est pas concernée (cas 7)', async () => {
    const [a, b] = await deuxComptes();
    await demandeSuppression(a, 0);
    expect((await depose(b, 'logo', png())).status).toEqual(200);
  });

  it('une demande de plus de 30 jours refuse aussi (cas 8)', async () => {
    const [a] = await deuxComptes();
    await demandeSuppression(a, 31);
    expect((await depose(a, 'autre', png())).status).toEqual(403);
  });

  it('annulée, la demande ne bloque plus : dépôt et suppression reprennent (cas 9)', async () => {
    const [a] = await deuxComptes();
    await demandeSuppression(a, 0);
    expect((await depose(a, 'apres', png())).status).toEqual(403);
    await demandeSuppression(a, null);
    expect((await depose(a, 'apres', png())).status).toEqual(200);
    expect((await reponseBrute(a, 'DELETE', 'apres')).status).toEqual(204);
  });
});
