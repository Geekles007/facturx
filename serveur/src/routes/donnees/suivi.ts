/**
 * Le suivi des factures : la vue `suivi_factures`, le tableau de bord, les paiements et les relances,
 * sous la RLS (`suivi.ts` du Studio).
 *
 *   GET  /serveur/donnees/suivi
 *        { lignes, suivant? } : les lignes de `suivi_factures` (toutes ses colonnes, en snake_case),
 *        filtrées comme `suivi.ts` :
 *          `statut` (un ou plusieurs, séparés par des virgules), `client_id`, `debut` et `fin` (bornes
 *          incluses de `date_emission`), `echeance_debut` et `echeance_fin` (bornes de `date_echeance`),
 *          `facture_id` ;
 *        `ordre` : `emission` (défaut : date_emission puis numero, décroissants), `retard` (jours_retard
 *          décroissant, numero), `echeance` (date_echeance, numero, croissants). Le curseur `depuis` est
 *          ici un rang : la vue se recalcule à chaque lecture, il n'y a pas de dernière clé stable.
 *   GET  /serveur/donnees/tableau?debut=AAAA-MM-JJ&fin=AAAA-MM-JJ
 *        { lignes } : les lignes de `tableau_de_bord(debut, fin)`, une par devise (sans pagination).
 *   GET  /serveur/donnees/factures/:id/paiements
 *        { lignes, suivant? } : tous les paiements de la facture, annulés compris, par date de saisie.
 *   POST /serveur/donnees/factures/:id/paiements   { date, montant, moyen, note? } → 201, la ligne
 *   POST /serveur/donnees/paiements/:id/annulation 200 { id, annule_le } ; déjà annulé : 409 `REGLE`
 *        (`details.message` : `DEJA_ANNULE`)
 *   GET  /serveur/donnees/factures/:id/relances
 *        { lignes, suivant? } : les relances de la facture, la plus récente d'abord.
 *
 * Les règles de la base arrivent en 409 ou 422 `REGLE` (voir `commun.ts`) : `PAIEMENT_EXCESSIF`,
 * `PAIEMENT_AVOIR`, `PAIEMENT_DATE`. Une facture invisible, ou d'un autre compte, donne 404 comme un
 * identifiant inexistant.
 */
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { Dependances, EnvServeur } from '../../app.js';
import { UUID } from '../../commun/corps.js';
import {
  type Ctx,
  cles,
  coderCurseur,
  corpsInvalide,
  dateIso,
  entrepriseDe,
  gerer,
  introuvable,
  LIMITE,
  lireCurseur,
  lireObjet,
  page,
  Refus,
  sousRls,
  uuid,
} from './commun.js';

const STATUTS = ['payee', 'a_rembourser', 'en_retard', 'payee_en_partie', 'a_payer'];
const MOYENS = ['virement', 'cheque', 'especes', 'carte', 'prelevement', 'autre'];

/** Une date de filtre (`?debut=`), si elle est donnée. */
function dateFiltre(c: Ctx, nom: string): string | undefined {
  const v = c.req.query(nom);
  return v === undefined || v === '' ? undefined : dateIso(v, nom);
}

export function suivi(deps: Dependances): Hono<EnvServeur> {
  const app = new Hono<EnvServeur>();

  app.get(
    '/suivi',
    gerer(async (c) => {
      const rang = lireCurseur(c, 1);
      const decalage = rang ? Number(rang[0]) : 0;
      if (!Number.isSafeInteger(decalage) || decalage < 0)
        throw corpsInvalide('Curseur illisible.');
      const statuts = c.req.query('statut')?.split(',').filter(Boolean);
      if (statuts?.some((s) => !STATUTS.includes(s))) {
        throw corpsInvalide('Statut inconnu.', { champ: 'statut' });
      }
      const client = c.req.query('client_id');
      const facture = c.req.query('facture_id');
      if (facture !== undefined && !UUID.test(facture)) {
        throw corpsInvalide('Identifiant illisible.', { champ: 'facture_id' });
      }
      const debut = dateFiltre(c, 'debut');
      const fin = dateFiltre(c, 'fin');
      const echeanceDebut = dateFiltre(c, 'echeance_debut');
      const echeanceFin = dateFiltre(c, 'echeance_fin');
      const ordre = c.req.query('ordre') ?? 'emission';
      if (!['emission', 'retard', 'echeance'].includes(ordre)) {
        throw corpsInvalide('Ordre inconnu.', { champ: 'ordre' });
      }
      const lignes = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        const tri =
          ordre === 'retard'
            ? q`s.jours_retard desc, s.numero asc`
            : ordre === 'echeance'
              ? q`s.date_echeance asc, s.numero asc`
              : q`s.date_emission desc, s.numero desc`;
        return q<{ r: unknown }[]>`
          select to_jsonb(s) as r from public.suivi_factures s
           where s.entreprise_id = ${E}
             ${statuts?.length ? q`and s.statut in ${q(statuts)}` : q``}
             ${client === undefined ? q`` : q`and s.client_id = ${client}`}
             ${facture === undefined ? q`` : q`and s.facture_id = ${facture}`}
             ${debut === undefined ? q`` : q`and s.date_emission >= ${debut}::text::date`}
             ${fin === undefined ? q`` : q`and s.date_emission <= ${fin}::text::date`}
             ${echeanceDebut === undefined ? q`` : q`and s.date_echeance >= ${echeanceDebut}::text::date`}
             ${echeanceFin === undefined ? q`` : q`and s.date_echeance <= ${echeanceFin}::text::date`}
           order by ${tri}, s.facture_id asc
           limit ${LIMITE + 1} offset ${decalage}`;
      });
      return c.json({
        lignes: lignes.slice(0, LIMITE).map((l) => l.r),
        ...(lignes.length > LIMITE ? { suivant: coderCurseur([String(decalage + LIMITE)]) } : {}),
      });
    }),
  );

  app.get(
    '/tableau',
    gerer(async (c) => {
      const debut = dateIso(c.req.query('debut'), 'debut');
      const fin = dateIso(c.req.query('fin'), 'fin');
      const lignes = await sousRls(
        deps,
        c,
        (q) => q<{ r: unknown }[]>`
          select to_jsonb(t) as r from public.tableau_de_bord(${debut}::text::date, ${fin}::text::date) t`,
      );
      return c.json({ lignes: lignes.map((l) => l.r) });
    }),
  );

  app.get(
    '/factures/:id/paiements',
    gerer(async (c) => {
      const id = uuid(c);
      const depuis = lireCurseur(c, 2);
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          await factureVisible(q, E, id);
          return page(q, {
            table: 'paiements',
            tri: { colonne: 'cree_le' },
            entrepriseId: E,
            filtre: q`and t.facture_id = ${id}`,
            depuis,
          });
        }),
      );
    }),
  );

  app.post(
    '/factures/:id/paiements',
    gerer(async (c) => {
      const id = uuid(c);
      const corps = await lireObjet(c);
      cles(corps, ['date', 'montant', 'moyen', 'note']);
      const date = dateIso(corps.date, 'date');
      const montant = corps.montant;
      if (!Number.isSafeInteger(montant) || (montant as number) <= 0) {
        throw corpsInvalide('Montant attendu : un entier positif de centimes.', {
          champ: 'montant',
        });
      }
      if (typeof corps.moyen !== 'string' || !MOYENS.includes(corps.moyen)) {
        throw corpsInvalide('Moyen de paiement inconnu.', { champ: 'moyen' });
      }
      const note = corps.note ?? null;
      if (note !== null && typeof note !== 'string') {
        throw corpsInvalide('Texte ou null attendu.', { champ: 'note' });
      }
      const [ligne] = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        // Une facture que la RLS ne montre pas : 404, avant que le déclencheur n'en dise quoi que ce soit.
        await factureVisible(q, E, id);
        return q`
          insert into public.paiements (entreprise_id, facture_id, date, montant, moyen, note)
          values (${E}, ${id}, ${date}::text::date, ${montant as number}, ${corps.moyen as string},
                  ${typeof note === 'string' ? note.trim() || null : null})
          returning to_jsonb(paiements) as r`;
      });
      return c.json(ligne?.r, 201);
    }),
  );

  app.post(
    '/paiements/:id/annulation',
    gerer(async (c) => {
      const id = uuid(c);
      const ligne = await sousRls(deps, c, async (q) => {
        const E = await entrepriseDe(q);
        // L'heure est celle du serveur : le déclencheur la pose, quoi qu'on envoie.
        const [annule] = await q<{ id: string; annule_le: string }[]>`
          update public.paiements set annule_le = now()
           where id = ${id} and entreprise_id = ${E} and annule_le is null
          returning id, to_jsonb(annule_le) #>> '{}' as annule_le`;
        if (annule) return annule;
        const [existe] = await q`
          select 1 from public.paiements where id = ${id} and entreprise_id = ${E}`;
        if (!existe) throw introuvable();
        throw new Refus(409, 'REGLE', 'Ce paiement est déjà annulé.', { message: 'DEJA_ANNULE' });
      });
      return c.json({ id: ligne.id, annule_le: ligne.annule_le });
    }),
  );

  app.get(
    '/factures/:id/relances',
    gerer(async (c) => {
      const id = uuid(c);
      const depuis = lireCurseur(c, 2);
      return c.json(
        await sousRls(deps, c, async (q) => {
          const E = await entrepriseDe(q);
          await factureVisible(q, E, id);
          return page(q, {
            table: 'relances',
            tri: { colonne: 'envoyee_le', desc: true },
            entrepriseId: E,
            filtre: q`and t.facture_id = ${id}`,
            depuis,
          });
        }),
      );
    }),
  );

  return app;
}

/** Lève 404 si la facture n'est pas une facture visible de l'entreprise. */
async function factureVisible(q: Sql, entrepriseId: string, id: string): Promise<void> {
  const [f] =
    await q`select 1 from public.factures where id = ${id} and entreprise_id = ${entrepriseId}`;
  if (!f) throw introuvable();
}
