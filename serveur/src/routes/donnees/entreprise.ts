/**
 * L'entreprise du compte et sa numérotation, sous la RLS :
 *
 *   GET   /serveur/compte                     { userId, email, confirme, langue, motDePasse,
 *                                               entrepriseId, suppressionDemandeeLe }
 *   GET   /serveur/donnees/entreprise         { profil, apparence_defaut }
 *   PATCH /serveur/donnees/entreprise         { profil?, apparence_defaut? } → la ligne à jour
 *   GET   /serveur/donnees/numerotation       { gabarit, prochain, annuelle, annee }
 *   PATCH /serveur/donnees/numerotation       { gabarit?, prochain?, annuelle? } → la ligne à jour
 *
 * Un `PATCH` n'admet que les colonnes que la base laisse écrire à un compte (`profil` et
 * `apparence_defaut` ; `gabarit`, `prochain` et `annuelle`) : toute autre clé, `annee` ou
 * `suppression_demandee_le` compris, donne 400 `CORPS`. Faire reculer `prochain` est refusé par la base
 * (409 `REGLE`, `NUMEROTATION_RECUL`).
 */
import { Hono } from 'hono';
import type { Dependances, EnvServeur } from '../../app.js';
import { systeme } from '../../db.js';
import {
  type Ctx,
  cles,
  corpsInvalide,
  entrepriseDe,
  gerer,
  jsonb,
  lireObjet,
  objet,
  objetOuNul,
  Refus,
  sousRls,
} from './commun.js';

/**
 * `GET /serveur/compte` : qui est connecté, la langue du compte (`fr`, `en`, ou `null` pour un compte
 * qui n'en a pas : le Studio la pose alors), si le compte a un mot de passe (`motDePasse` : faux pour un
 * compte créé par Google) et l'état de sa suppression.
 */
export const compte = (deps: Dependances) =>
  gerer(async (c: Ctx) => {
    const { userId, email, confirme, langue } = c.get('utilisateur');
    const [membre] = await sousRls(
      deps,
      c,
      (q) => q<{ entreprise_id: string; suppression: Date | null }[]>`
        select m.entreprise_id, e.suppression_demandee_le as suppression
          from public.membres m
          join public.entreprises e on e.id = m.entreprise_id
         order by m.cgu_acceptees_le, m.entreprise_id
         limit 1`,
    );
    if (!membre) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
    const [credential] = await systeme(
      deps.sql,
      (q) => q<{ present: boolean }[]>`
        select exists (select 1 from comptes_auth
                        where utilisateur_id = ${userId} and fournisseur = 'credential') as present`,
    );
    return c.json({
      userId,
      email,
      confirme,
      langue,
      motDePasse: credential?.present ?? false,
      entrepriseId: membre.entreprise_id,
      suppressionDemandeeLe: membre.suppression?.toISOString() ?? null,
    });
  });

export function entreprise(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/entreprise',
    gerer(async (c) => {
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`select profil, apparence_defaut from public.entreprises where id = ${E}`;
      });
      if (!ligne) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
      return c.json(ligne);
    }),
  );

  app.patch(
    '/entreprise',
    gerer(async (c) => {
      const corps = await lireObjet(c);
      cles(corps, ['profil', 'apparence_defaut']);
      if (Object.keys(corps).length === 0) throw corpsInvalide('Aucune colonne à modifier.');
      const profil = 'profil' in corps ? jsonb(objet(corps, 'profil')) : undefined;
      const apparence =
        'apparence_defaut' in corps ? objetOuNul(corps, 'apparence_defaut') : undefined;
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`
          update public.entreprises set
            profil = case when ${profil !== undefined} then ${profil ?? null}::text::jsonb else profil end,
            apparence_defaut = case when ${apparence !== undefined}
              then ${jsonb(apparence)}::text::jsonb else apparence_defaut end
          where id = ${E}
          returning profil, apparence_defaut`;
      });
      if (!ligne) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
      return c.json(ligne);
    }),
  );

  app.get(
    '/numerotation',
    gerer(async (c) => {
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`select gabarit, prochain, annuelle, annee
                   from public.numerotation where entreprise_id = ${E}`;
      });
      if (!ligne) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
      return c.json(ligne);
    }),
  );

  app.patch(
    '/numerotation',
    gerer(async (c) => {
      const corps = await lireObjet(c);
      cles(corps, ['gabarit', 'prochain', 'annuelle']);
      if (Object.keys(corps).length === 0) throw corpsInvalide('Aucune colonne à modifier.');
      const { gabarit, prochain, annuelle } = corps;
      if (gabarit !== undefined && (typeof gabarit !== 'string' || gabarit.length === 0)) {
        throw corpsInvalide('Texte attendu.', { champ: 'gabarit' });
      }
      if (
        prochain !== undefined &&
        (!Number.isSafeInteger(prochain) ||
          (prochain as number) < 1 ||
          (prochain as number) > 2147483647)
      ) {
        throw corpsInvalide('Entier positif attendu.', { champ: 'prochain' });
      }
      if (annuelle !== undefined && typeof annuelle !== 'boolean') {
        throw corpsInvalide('Booléen attendu.', { champ: 'annuelle' });
      }
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`
          update public.numerotation set
            gabarit = coalesce(${(gabarit as string | undefined) ?? null}, gabarit),
            prochain = coalesce(${(prochain as number | undefined) ?? null}::int, prochain),
            annuelle = coalesce(${(annuelle as boolean | undefined) ?? null}::boolean, annuelle)
          where entreprise_id = ${E}
          returning gabarit, prochain, annuelle, annee`;
      });
      if (!ligne) throw new Refus(403, 'DROITS', 'Ce compte n’est membre d’aucune entreprise.');
      return c.json(ligne);
    }),
  );

  return app;
}
