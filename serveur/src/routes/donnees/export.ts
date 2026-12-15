/**
 * L'export des données du compte, table par table (`export.ts` du Studio lisait `select *` de chacune) :
 *
 *   GET /serveur/donnees/export/:table   { lignes, suivant? } : toutes les colonnes, 1 000 lignes par page
 *
 * Les tables : `entreprises`, `numerotation`, `brouillons`, `factures`, `paiements`, `relances`,
 * `membres` (la ligne du compte seulement), `clients`, `produits`, `cles_api` (sans l'empreinte) et
 * `compteurs_validations`. Même ordre que le Studio : la
 * colonne de date de chaque table, puis l'identifiant. Une autre table : 404 `INTROUVABLE`.
 */
import { Hono } from 'hono';
import type { Dependances, EnvServeur } from '../../app.js';
import {
  entrepriseDe,
  gerer,
  introuvable,
  lireCurseur,
  page,
  sousRls,
  type Tri,
} from './commun.js';

interface Table {
  tri: Tri;
  /** La table n'a pas de colonne `entreprise_id` (c'est l'entreprise elle-même). */
  entreprise?: 'id';
  /** Les lignes du compte seulement. */
  duCompte?: boolean;
  /** Les colonnes rendues, quand la base n'en laisse pas lire toutes (jamais `empreinte`). */
  colonnes?: readonly string[];
}

const TABLES: Record<string, Table> = {
  entreprises: { tri: { colonne: 'cree_le' }, entreprise: 'id' },
  numerotation: { tri: { colonne: 'entreprise_id', id: 'entreprise_id', types: ['uuid', 'uuid'] } },
  brouillons: { tri: { colonne: 'modifie_le' } },
  factures: { tri: { colonne: 'emise_le' } },
  paiements: { tri: { colonne: 'cree_le' } },
  relances: { tri: { colonne: 'envoyee_le' } },
  membres: {
    tri: { colonne: 'entreprise_id', id: 'user_id', types: ['uuid', 'uuid'] },
    duCompte: true,
  },
  clients: { tri: { colonne: 'id', types: ['text', 'text'] } },
  produits: { tri: { colonne: 'id', types: ['text', 'text'] } },
  // Les clés d'API sans leur empreinte : le compte n'a pas le droit de la lire, et la liste blanche
  // évite aussi `to_jsonb(t)`, que ce droit refuserait.
  cles_api: {
    tri: { colonne: 'cree_le' },
    colonnes: [
      'id',
      'entreprise_id',
      'nom',
      'mode',
      'prefixe',
      'cree_le',
      'cree_par',
      'derniere_utilisation_le',
      'revoquee_le',
    ],
  },
  compteurs_validations: {
    tri: { colonne: 'periode_debut', id: 'entreprise_id', types: ['text', 'uuid'] },
  },
};

export function exporter(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/export/:table',
    gerer(async (c) => {
      const nom = c.req.param('table') ?? '';
      const table = Object.hasOwn(TABLES, nom) ? TABLES[nom] : undefined;
      if (!table) throw introuvable();
      const depuis = lireCurseur(c, 2);
      const { userId } = c.get('utilisateur');
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          return page(q, {
            table: nom,
            tri: table.tri,
            // `entreprises` n'a pas de `entreprise_id` : la RLS la borne, et on y ajoute son `id`.
            entrepriseId: table.entreprise ? undefined : E,
            filtre: table.entreprise
              ? q`and t.id = ${E}`
              : table.duCompte
                ? q`and t.user_id = ${userId}`
                : undefined,
            depuis,
            colonnes: table.colonnes,
          });
        }),
      );
    }),
  );

  return app;
}
