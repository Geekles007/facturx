/**
 * Les clés d'API et l'usage de l'offre, pour la rubrique « API » du Studio :
 *
 *   GET  /serveur/donnees/cles-api                    les clés (révoquées comprises), récentes d'abord
 *   POST /serveur/donnees/cles-api                    { nom, mode } → 201 { cle, ...CleApi } (la clé, une fois)
 *   POST /serveur/donnees/cles-api/:id/revocation     révoque (idempotent) → CleApi
 *   GET  /serveur/donnees/api                         l'offre, sa période et ce qui en est consommé
 *
 * Les lectures passent sous la RLS (la base ne rend jamais l'empreinte) ; créer et révoquer passent par
 * `systeme`, après avoir vérifié sous la RLS que la clé est bien celle de l'entreprise du compte.
 */
import { Hono } from 'hono';
import { creerCle, type ModeCle, versCle } from '../../api/cles.js';
import { facturesConsommees, OFFRES, offreActive } from '../../api/offres.js';
import type { Dependances, EnvServeur } from '../../app.js';
import { aujourdhui } from '../../commun/contexte.js';
import { systeme } from '../../db.js';
import {
  cles,
  corpsInvalide,
  entrepriseDe,
  gerer,
  introuvable,
  lireObjet,
  sousRls,
  uuid,
} from './commun.js';

/** Les colonnes d'une clé que la base laisse lire : jamais l'empreinte. */
const COLONNES = 'id, nom, mode, prefixe, cree_le, derniere_utilisation_le, revoquee_le';

export function api(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/cles-api',
    gerer(async (c) => {
      const lignes = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q<Parameters<typeof versCle>[0][]>`
          select ${q.unsafe(COLONNES)} from public.cles_api
           where entreprise_id = ${E}
           order by cree_le desc, id`;
      });
      return c.json(lignes.map(versCle));
    }),
  );

  app.post(
    '/cles-api',
    gerer(async (c) => {
      const corps = await lireObjet(c);
      cles(corps, ['nom', 'mode']);
      const brut = corps.nom;
      const nom = typeof brut === 'string' ? brut.trim() : '';
      if (Array.from(nom).length < 1 || Array.from(nom).length > 80) {
        throw corpsInvalide('Nom de 1 à 80 caractères attendu.', { champ: 'nom' });
      }
      if (corps.mode !== 'live' && corps.mode !== 'test') {
        throw corpsInvalide('« live » ou « test » attendu.', { champ: 'mode' });
      }
      const mode: ModeCle = corps.mode;
      const E = await sousRls(deps, c, entrepriseDe);
      const { cle, ligne } = await creerCle(
        deps.sql,
        E,
        c.get('utilisateur').userId,
        nom,
        mode,
        aujourdhui(c.req.raw, deps.config),
      );
      return c.json({ cle, ...ligne }, 201);
    }),
  );

  app.post(
    '/cles-api/:id/revocation',
    gerer(async (c) => {
      const id = uuid(c);
      // La RLS borne la recherche : la clé d'une autre entreprise est introuvable.
      const [visible] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q<{ entreprise_id: string }[]>`
          select entreprise_id from public.cles_api where id = ${id} and entreprise_id = ${E}`;
      });
      if (!visible) throw introuvable();
      // L'entreprise encore, en défense en profondeur : le rôle système ne traverse pas la RLS.
      const [ligne] = await systeme(
        deps.sql,
        (q) =>
          q<Parameters<typeof versCle>[0][]>`
          update public.cles_api set revoquee_le = coalesce(revoquee_le, now())
           where id = ${id} and entreprise_id = ${visible.entreprise_id}
          returning ${q.unsafe(COLONNES)}`,
      );
      if (!ligne) throw introuvable();
      return c.json(versCle(ligne));
    }),
  );

  app.get(
    '/api',
    gerer(async (c) => {
      const jour = aujourdhui(c.req.raw, deps.config);
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          const periode = await offreActive(q, E, jour);
          const plafonds = OFFRES[periode.offre];
          const [validations] = await q<{ n: number }[]>`
            select coalesce(sum(nombre), 0)::int as n from public.compteurs_validations
             where entreprise_id = ${E} and periode_debut = ${periode.periodeDebut}::date`;
          const [live] = await q<{ n: number }[]>`
            select count(*)::int as n from public.cles_api
             where entreprise_id = ${E} and mode = 'live' and revoquee_le is null`;
          return {
            offre: periode.offre,
            periode_debut: periode.periodeDebut,
            periode_fin: periode.periodeFin,
            factures: {
              quota: plafonds.factures,
              consommees: await facturesConsommees(q, E, periode),
            },
            validations: { quota: plafonds.validations, consommees: validations?.n ?? 0 },
            cles_live: { quota: plafonds.clesLive, actives: live?.n ?? 0 },
          };
        }),
      );
    }),
  );

  return app;
}
