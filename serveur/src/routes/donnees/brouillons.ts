/**
 * Les brouillons de l'entreprise, sous la RLS (`brouillons` de `persistence.ts`) :
 *
 *   GET    /serveur/donnees/brouillons       { lignes: [{ id, version, modifie_le, numero, client }], suivant? }
 *                                            du plus récemment modifié au plus ancien, puis par id
 *   GET    /serveur/donnees/brouillons/:id   { id, form, appearance, version }
 *   POST   /serveur/donnees/brouillons/:id   { form, appearance } → 201 { id, form, appearance, version }
 *                                            l'identifiant est celui que le Studio a prévu ; s'il existe
 *                                            déjà : 409 `DOUBLON` (le Studio relit alors la ligne)
 *   PUT    /serveur/donnees/brouillons/:id   { form, appearance, version } → { id, form, appearance, version }
 *                                            `version` est celle que le Studio a lue : si le brouillon en a
 *                                            une autre, 409 `BROUILLON_MODIFIE` (`details.version` : celle de
 *                                            la base) et rien n'est écrit ; supprimé : 404 `INTROUVABLE`
 *   DELETE /serveur/donnees/brouillons/:id   204 ; absent : 404
 *
 * La version croît de un à chaque mise à jour, par déclencheur : le client ne la choisit pas.
 */
import { Hono } from 'hono';
import type { Dependances, EnvServeur } from '../../app.js';
import {
  cles,
  coderCurseur,
  corpsInvalide,
  entrepriseDe,
  gerer,
  introuvable,
  jsonb,
  lireCurseur,
  lireObjet,
  objet,
  objetOuNul,
  Refus,
  sousRls,
  uuid,
} from './commun.js';

export function brouillons(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/brouillons',
    gerer(async (c) => {
      const depuis = lireCurseur(c, 2);
      const resultat = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        // Les résumés du Studio : `numero` (form->>id) et `client` (form->buyer->>name) sont extraits
        // par la base, qui n'envoie pas les formulaires entiers.
        const [v1, v2] = depuis ?? [];
        const apres =
          v1 === undefined || v2 === undefined
            ? q``
            : q`and (b.modifie_le < ${v1}::text::timestamptz or (b.modifie_le = ${v1}::text::timestamptz and b.id > ${v2}::text::uuid))`;
        const lignes = await q<{ r: unknown; k1: string; k2: string }[]>`
          select jsonb_build_object(
                   'id', b.id, 'version', b.version, 'modifie_le', b.modifie_le,
                   'numero', b.form ->> 'id', 'client', b.form -> 'buyer' ->> 'name') as r,
                 b.modifie_le::text as k1, b.id::text as k2
            from public.brouillons b
           where b.entreprise_id = ${E} ${apres}
           order by b.modifie_le desc, b.id asc
           limit 1001`;
        return lignes;
      });
      const derniere = resultat[999];
      return c.json({
        lignes: resultat.slice(0, 1000).map((l) => l.r),
        ...(resultat.length > 1000 && derniere
          ? { suivant: coderCurseur([derniere.k1, derniere.k2]) }
          : {}),
      });
    }),
  );

  app.get(
    '/brouillons/:id',
    gerer(async (c) => {
      const id = uuid(c);
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`select id, form, appearance, version from public.brouillons
                  where id = ${id} and entreprise_id = ${E}`;
      });
      if (!ligne) throw introuvable();
      return c.json(ligne);
    }),
  );

  app.post(
    '/brouillons/:id',
    gerer(async (c) => {
      const id = uuid(c);
      const corps = await lireObjet(c, true);
      cles(corps, ['form', 'appearance']);
      const form = jsonb(objet(corps, 'form'));
      const apparence = jsonb(objetOuNul(corps, 'appearance'));
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`
          insert into public.brouillons (id, entreprise_id, form, appearance)
          values (${id}, ${E}, ${form}::text::jsonb, ${apparence}::text::jsonb)
          returning id, form, appearance, version`;
      });
      return c.json(ligne, 201);
    }),
  );

  app.put(
    '/brouillons/:id',
    gerer(async (c) => {
      const id = uuid(c);
      const corps = await lireObjet(c, true);
      cles(corps, ['form', 'appearance', 'version']);
      const form = jsonb(objet(corps, 'form'));
      const apparence = jsonb(objetOuNul(corps, 'appearance'));
      const version = corps.version;
      if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throw corpsInvalide('Version attendue (entier positif).', { champ: 'version' });
      }
      const ligne = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        // Comme `persistence.ts` : la mise à jour ne passe que sur la version lue.
        const [maj] = await q`
          update public.brouillons
             set form = ${form}::text::jsonb, appearance = ${apparence}::text::jsonb
           where id = ${id} and entreprise_id = ${E} and version = ${version as number}
          returning id, form, appearance, version`;
        if (maj) return maj;
        const [existant] = await q<{ version: number }[]>`
          select version from public.brouillons where id = ${id} and entreprise_id = ${E}`;
        if (!existant) throw introuvable();
        throw new Refus(
          409,
          'BROUILLON_MODIFIE',
          'Le brouillon a été modifié ailleurs : rien n’a été écrasé.',
          { version: existant.version },
        );
      });
      return c.json(ligne);
    }),
  );

  app.delete(
    '/brouillons/:id',
    gerer(async (c) => {
      const id = uuid(c);
      const lignes = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        return q`delete from public.brouillons where id = ${id} and entreprise_id = ${E} returning id`;
      });
      if (lignes.length === 0) throw introuvable();
      return c.body(null, 204);
    }),
  );

  return app;
}
