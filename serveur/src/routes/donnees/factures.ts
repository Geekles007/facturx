/**
 * Les factures de l'entreprise, en lecture seule (elles s'écrivent par `emettre` et `importer`) :
 *
 *   GET /serveur/donnees/factures            { lignes, suivant? } : toutes les colonnes de `factures`, de la
 *                                            plus anciennement émise à la plus récente (`emise_le`, `id`) ;
 *                                            `?colonnes=a,b` limite les clés, `?brouillon_id=` filtre
 *   GET /serveur/donnees/factures/:id        la ligne ; invisible ou inexistante : 404 `INTROUVABLE`, au
 *                                            même corps
 *   GET /serveur/donnees/factures/:id/pdf    { url, expire_le } : une URL présignée de 60 secondes ; 404 si la
 *                                            facture n'est pas visible, ou si son PDF n'est pas déposé
 *                                            (`details.raison` : `PDF_INDISPONIBLE`)
 */
import { Hono } from 'hono';
import type { Dependances, EnvServeur } from '../../app.js';
import { UUID } from '../../commun/corps.js';
import {
  corpsInvalide,
  entrepriseDe,
  gerer,
  introuvable,
  lireColonnes,
  lireCurseur,
  page,
  projeter,
  Refus,
  sousRls,
  uuid,
} from './commun.js';

/**
 * Les colonnes de `factures` que `?colonnes` peut demander, et que la route rend par défaut : celles de
 * l'API (clé, idempotence, empreinte de requête, 0004) n'appartiennent pas au Studio.
 */
export const COLONNES_FACTURES = [
  'id',
  'entreprise_id',
  'numero',
  'type_code',
  'date_emission',
  'date_echeance',
  'client_id',
  'client_nom',
  'client_email',
  'devise',
  'ht',
  'ttc',
  'net_a_payer',
  'invoice',
  'form',
  'appearance',
  'pdf_chemin',
  'sdk_version',
  'facture_origine_id',
  'brouillon_id',
  'origine',
  'emise_le',
  'emise_par',
] as const;

/** La durée des URL présignées des PDF, en secondes. */
const DUREE_URL_PDF_S = 60;

export function factures(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/factures',
    gerer(async (c) => {
      const depuis = lireCurseur(c, 2);
      const colonnes = lireColonnes(c, COLONNES_FACTURES) ?? COLONNES_FACTURES;
      const brouillon = c.req.query('brouillon_id');
      if (brouillon !== undefined && !UUID.test(brouillon)) {
        throw corpsInvalide('Identifiant illisible.', { champ: 'brouillon_id' });
      }
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          return page(q, {
            table: 'factures',
            tri: { colonne: 'emise_le' },
            entrepriseId: E,
            filtre: brouillon === undefined ? undefined : q`and t.brouillon_id = ${brouillon}`,
            depuis,
            colonnes,
          });
        }),
      );
    }),
  );

  app.get(
    '/factures/:id',
    gerer(async (c) => {
      const id = uuid(c);
      const colonnes = lireColonnes(c, COLONNES_FACTURES) ?? COLONNES_FACTURES;
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q<{ r: unknown }[]>`
          select ${projeter(q, colonnes)} as r from public.factures t
           where t.id = ${id} and t.entreprise_id = ${E}`;
      });
      if (!ligne) throw introuvable();
      return c.json(ligne.r);
    }),
  );

  app.get(
    '/factures/:id/pdf',
    gerer(async (c) => {
      const id = uuid(c);
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q<{ pdf_chemin: string }[]>`
          select pdf_chemin from public.factures where id = ${id} and entreprise_id = ${E}`;
      });
      if (!ligne) throw introuvable();
      // Le fichier peut manquer (pas encore déposé, ou effacé) : on ne signe que ce qui existe.
      let present = false;
      for await (const o of deps.stockage.lister('factures', ligne.pdf_chemin)) {
        if (o.chemin === ligne.pdf_chemin) {
          present = true;
          break;
        }
      }
      if (!present) {
        throw new Refus(404, 'INTROUVABLE', 'Introuvable.', { raison: 'PDF_INDISPONIBLE' });
      }
      const url = await deps.stockage.urlSignee('factures', ligne.pdf_chemin, DUREE_URL_PDF_S);
      return c.json({
        url,
        expire_le: new Date(Date.now() + DUREE_URL_PDF_S * 1000).toISOString(),
      });
    }),
  );

  return app;
}
