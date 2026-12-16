/**
 * Les fichiers de l'entreprise (logo, polices), bucket `fichiers`, sous `{entreprise_id}/…`. Le chemin
 * des routes est relatif à ce dossier ; l'entreprise vient de `membres`, jamais de la requête.
 *
 *   GET    /serveur/donnees/fichiers          { lignes: [{ chemin, taille, modifie_le }], suivant? }, par
 *                                             chemin, sous-dossiers compris ; `?depuis=` : curseur
 *   GET    /serveur/donnees/fichiers/<chemin> les octets, au type que disent leurs premiers octets
 *                                             (`image/png`, `image/jpeg`, `font/ttf`) ; absent : 404
 *   PUT    /serveur/donnees/fichiers/<chemin> corps = les octets bruts ; dépose ou remplace ;
 *                                             { chemin, taille, modifie_le }
 *   DELETE /serveur/donnees/fichiers/<chemin> 204 ; absent : 404
 *
 * Les règles sont celles du bucket Supabase (migrations 000400 et 000700) : PNG et JPEG de 1 Mio au
 * plus, TTF de 2 Mio, type reconnu aux octets (l'extension, si le chemin en a une, doit lui répondre) ;
 * un logo dont les dimensions sont illisibles ou au-delà de `PLAFOND_LOGO` est refusé (le Studio le
 * fait déjà, `emettre` le refuserait au rendu). `PUT` et `DELETE` sont refusés (403 `SUPPRESSION`)
 * pendant le délai de grâce de la suppression du compte. Un fichier d'une autre entreprise, comme un
 * fichier absent, rend le corps d'`introuvable()`.
 */
import { Hono } from 'hono';
import { dimensionsImage, logoTropGrand } from '../../../../site-src/shared/image.ts';
import type { Dependances, EnvServeur } from '../../app.js';
import { type Attendu, MIO, PLAFONDS, typeDesOctets } from '../../commun/fichiers.js';
import {
  type Ctx,
  coderCurseur,
  entrepriseDe,
  gerer,
  introuvable,
  LIMITE,
  lireCurseur,
  Refus,
  sousRls,
} from './commun.js';

const PREFIXE = '/serveur/donnees/fichiers/';

const TYPES: Record<Attendu, string> = { png: 'image/png', jpeg: 'image/jpeg', ttf: 'font/ttf' };
/** Les extensions admises par type ; une autre extension, ou la mauvaise, est refusée. */
const EXTENSIONS: Record<Attendu, readonly string[]> = {
  png: ['png'],
  jpeg: ['jpg', 'jpeg'],
  ttf: ['ttf'],
};
/** Le plus gros fichier admis (la police, 2 Mio), quel que soit le type : le plafond de lecture du corps. */
const PLAFOND_LECTURE = 2 * 1024 * 1024;
const LONGUEUR_MAX = 512;

const cheminRefuse = (message: string): Refus => new Refus(400, 'CHEMIN', message);

/**
 * Le chemin relatif de la requête, décodé une seule fois et examiné avant tout usage : aucun segment
 * `..` ni `.`, aucun segment vide (donc ni `/` initial ni `//`), ni antislash, ni caractère de contrôle,
 * ni `%` suivi de `2e`, `2f` ou `5c` qui survivrait au décodage (un double encodage). Sinon 400 `CHEMIN`.
 */
export function cheminDeLaRequete(c: Ctx): string {
  const brut = c.req.path.startsWith(PREFIXE) ? c.req.path.slice(PREFIXE.length) : '';
  let chemin: string;
  try {
    chemin = decodeURIComponent(brut);
  } catch {
    throw cheminRefuse('Chemin illisible.');
  }
  if (
    chemin.length === 0 ||
    chemin.length > LONGUEUR_MAX ||
    !chemin.isWellFormed() ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: les caractères de contrôle sont refusés.
    /[\u0000-\u001f\u007f\\]/.test(chemin) ||
    /%(2e|2f|5c)/i.test(chemin) ||
    chemin.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw cheminRefuse('Chemin refusé.');
  }
  return chemin;
}

/** La clé du stockage ; elle doit rester sous le dossier de l'entreprise, après tout calcul. */
function cleDe(entrepriseId: string, chemin: string): string {
  const cle = `${entrepriseId}/${chemin}`;
  if (!cle.startsWith(`${entrepriseId}/`) || cle.length === entrepriseId.length + 1) {
    throw cheminRefuse('Chemin refusé.');
  }
  return cle;
}

/** Le corps brut, sans jamais garder plus de `plafond` octets ; sinon 413 `FICHIER`. */
async function lireOctets(req: Request, plafond: number): Promise<Uint8Array> {
  const trop = () => new Refus(413, 'FICHIER', 'Le fichier est trop gros.', { raison: 'TAILLE' });
  const annonce = Number(req.headers.get('content-length'));
  if (Number.isFinite(annonce) && annonce > plafond) throw trop();
  if (!req.body) return new Uint8Array(0);
  const lecteur = req.body.getReader();
  const morceaux: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await lecteur.read();
    if (done) break;
    if (total + value.byteLength > plafond) {
      await lecteur.cancel();
      throw trop();
    }
    total += value.byteLength;
    morceaux.push(value);
  }
  const octets = new Uint8Array(total);
  let position = 0;
  for (const morceau of morceaux) {
    octets.set(morceau, position);
    position += morceau.byteLength;
  }
  return octets;
}

const refusFichier = (
  statut: 413 | 422,
  raison: 'TYPE' | 'TAILLE' | 'DIMENSIONS',
  message: string,
) => new Refus(statut, 'FICHIER', message, { raison });

/** Le type du fichier s'il est admis (type aux octets, extension, taille, dimensions d'un logo). */
function examiner(chemin: string, octets: Uint8Array): Attendu {
  const type = typeDesOctets(octets);
  if (!type) {
    throw refusFichier(422, 'TYPE', 'Seuls un PNG, un JPEG ou une police TTF sont admis.');
  }
  const dernier = chemin.slice(chemin.lastIndexOf('/') + 1);
  const point = dernier.lastIndexOf('.');
  if (point > 0 && !EXTENSIONS[type].includes(dernier.slice(point + 1).toLowerCase())) {
    throw refusFichier(422, 'TYPE', 'L’extension du chemin ne correspond pas au contenu.');
  }
  if (octets.byteLength > PLAFONDS[type]) {
    throw refusFichier(413, 'TAILLE', `Le fichier dépasse ${PLAFONDS[type] / MIO} Mo.`);
  }
  if (type !== 'ttf') {
    const dimensions = dimensionsImage(octets);
    if (!dimensions) throw refusFichier(422, 'TYPE', 'L’image est illisible.');
    if (logoTropGrand(dimensions)) {
      throw refusFichier(422, 'DIMENSIONS', 'L’image a trop de pixels.');
    }
  }
  return type;
}

export function fichiers(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  /** L'entreprise du compte, et si sa suppression est demandée (une requête, sous la RLS). */
  const entreprise = (c: Ctx) =>
    sousRls(deps, c, async (q) => {
      const E = await entrepriseDe(q);
      const [e] = await q<{ suppression: boolean }[]>`
        select suppression_demandee_le is not null as suppression
          from public.entreprises where id = ${E}`;
      return { E, suppression: e?.suppression ?? false };
    });

  /** Comme `entreprise`, pour une écriture : refusée pendant la suppression du compte. */
  async function entrepriseActive(c: Ctx): Promise<string> {
    const { E, suppression } = await entreprise(c);
    if (suppression) {
      throw new Refus(
        403,
        'SUPPRESSION',
        'La suppression du compte est demandée : annulez-la pour reprendre. Aucun fichier n’a été modifié.',
      );
    }
    return E;
  }

  app.get(
    '/fichiers',
    gerer(async (c) => {
      const [apres] = lireCurseur(c, 1) ?? [];
      const { E } = await entreprise(c);
      const dossier = `${E}/`;
      const toutes: { chemin: string; taille: number; modifie_le: string }[] = [];
      for await (const o of deps.stockage.lister('fichiers', dossier)) {
        if (!o.chemin.startsWith(dossier)) continue;
        toutes.push({
          chemin: o.chemin.slice(dossier.length),
          taille: o.taille,
          modifie_le: o.modifieLe.toISOString(),
        });
      }
      toutes.sort((a, b) => (a.chemin < b.chemin ? -1 : a.chemin > b.chemin ? 1 : 0));
      const suite = toutes.filter((f) => apres === undefined || f.chemin > apres);
      const lignes = suite.slice(0, LIMITE);
      const derniere = lignes[lignes.length - 1];
      return c.json({
        lignes,
        ...(suite.length > LIMITE && derniere ? { suivant: coderCurseur([derniere.chemin]) } : {}),
      });
    }),
  );

  app.get(
    '/fichiers/*',
    gerer(async (c) => {
      const chemin = cheminDeLaRequete(c);
      const { E } = await entreprise(c);
      const octets = await deps.stockage.lire('fichiers', cleDe(E, chemin));
      if (!octets) throw introuvable();
      const type = typeDesOctets(octets);
      return new Response(octets, {
        headers: {
          'content-type': type ? TYPES[type] : 'application/octet-stream',
          'content-length': String(octets.byteLength),
          'cache-control': 'private, no-cache',
          'x-content-type-options': 'nosniff',
        },
      });
    }),
  );

  app.put(
    '/fichiers/*',
    gerer(async (c) => {
      const chemin = cheminDeLaRequete(c);
      const E = await entrepriseActive(c);
      const cle = cleDe(E, chemin);
      const octets = await lireOctets(c.req.raw, PLAFOND_LECTURE);
      const type = examiner(chemin, octets);
      await deps.stockage.deposer('fichiers', cle, octets, TYPES[type], { remplacer: true });
      return c.json({
        chemin,
        taille: octets.byteLength,
        modifie_le: new Date().toISOString(),
      });
    }),
  );

  app.delete(
    '/fichiers/*',
    gerer(async (c) => {
      const chemin = cheminDeLaRequete(c);
      const E = await entrepriseActive(c);
      const cle = cleDe(E, chemin);
      let existe = false;
      for await (const o of deps.stockage.lister('fichiers', cle)) {
        if (o.chemin === cle) existe = true;
      }
      if (!existe) throw introuvable();
      await deps.stockage.supprimer('fichiers', [cle]);
      return c.body(null, 204);
    }),
  );

  return app;
}
