/**
 * Les clients et le catalogue de produits de l'entreprise, sous la RLS (`clients` et `produits` de
 * `persistence.ts`). L'identifiant est l'`uid` du Studio (texte), la clé est `(entreprise, id)`.
 *
 *   GET    /serveur/donnees/clients       { lignes: [{ id, party, nom, email, modifie_le }], suivant? }, par id
 *   PUT    /serveur/donnees/clients/:id   { party, nom, email?, modifie_le? } → la ligne (création ou
 *                                         remplacement, comme l'upsert du Studio)
 *   DELETE /serveur/donnees/clients/:id   204 ; absent : 404
 *   GET    /serveur/donnees/produits      { lignes: [{ id, fiche, nom, modifie_le }], suivant? }, par id
 *   PUT    /serveur/donnees/produits/:id  { fiche, nom, modifie_le? } → la ligne
 *   DELETE /serveur/donnees/produits/:id  204 ; absent : 404
 *
 * `modifie_le`, s'il est lisible, est celui que le Studio garde (`updatedAt`) ; sinon la base pose l'heure.
 */
import { Hono } from 'hono';
import type { Dependances, EnvServeur } from '../../app.js';
import {
  cles,
  corpsInvalide,
  entrepriseDe,
  gerer,
  horodatage,
  identifiantTexte,
  introuvable,
  jsonb,
  lireCurseur,
  lireObjet,
  objet,
  page,
  sousRls,
  texte,
} from './commun.js';

export function catalogue(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/clients',
    gerer(async (c) => {
      const depuis = lireCurseur(c, 2);
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          return page(q, {
            table: 'clients',
            tri: { colonne: 'id', types: ['text', 'text'] },
            entrepriseId: E,
            depuis,
          });
        }),
      );
    }),
  );

  app.put(
    '/clients/:id',
    gerer(async (c) => {
      const id = identifiantTexte(c);
      const corps = await lireObjet(c);
      cles(corps, ['party', 'nom', 'email', 'modifie_le']);
      const party = jsonb(objet(corps, 'party'));
      const nom = texte(corps, 'nom');
      const email = corps.email ?? null;
      if (email !== null && typeof email !== 'string') {
        throw corpsInvalide('Texte ou null attendu.', { champ: 'email' });
      }
      const modifie = horodatage(corps.modifie_le);
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`
          insert into public.clients (id, entreprise_id, party, nom, email, modifie_le)
          values (${id}, ${E}, ${party}::text::jsonb, ${nom}, ${email}, coalesce(${modifie}::text::timestamptz, now()))
          on conflict (entreprise_id, id) do update
             set party = excluded.party, nom = excluded.nom, email = excluded.email,
                 modifie_le = excluded.modifie_le
          returning id, party, nom, email, modifie_le`;
      });
      return c.json(ligne);
    }),
  );

  app.delete(
    '/clients/:id',
    gerer(async (c) => {
      const id = identifiantTexte(c);
      const lignes = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`delete from public.clients where entreprise_id = ${E} and id = ${id} returning id`;
      });
      if (lignes.length === 0) throw introuvable();
      return c.body(null, 204);
    }),
  );

  app.get(
    '/produits',
    gerer(async (c) => {
      const depuis = lireCurseur(c, 2);
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          return page(q, {
            table: 'produits',
            tri: { colonne: 'id', types: ['text', 'text'] },
            entrepriseId: E,
            depuis,
          });
        }),
      );
    }),
  );

  app.put(
    '/produits/:id',
    gerer(async (c) => {
      const id = identifiantTexte(c);
      const corps = await lireObjet(c);
      cles(corps, ['fiche', 'nom', 'modifie_le']);
      const fiche = jsonb(objet(corps, 'fiche'));
      const nom = texte(corps, 'nom');
      const modifie = horodatage(corps.modifie_le);
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`
          insert into public.produits (id, entreprise_id, fiche, nom, modifie_le)
          values (${id}, ${E}, ${fiche}::text::jsonb, ${nom}, coalesce(${modifie}::text::timestamptz, now()))
          on conflict (entreprise_id, id) do update
             set fiche = excluded.fiche, nom = excluded.nom, modifie_le = excluded.modifie_le
          returning id, fiche, nom, modifie_le`;
      });
      return c.json(ligne);
    }),
  );

  app.delete(
    '/produits/:id',
    gerer(async (c) => {
      const id = identifiantTexte(c);
      const lignes = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`delete from public.produits where entreprise_id = ${E} and id = ${id} returning id`;
      });
      if (lignes.length === 0) throw introuvable();
      return c.body(null, 204);
    }),
  );

  return app;
}
