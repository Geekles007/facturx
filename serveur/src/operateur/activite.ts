/**
 * La lecture de l'activité de facturx pour la page de l'éditeur (`GET /serveur/operateur`) : des chiffres
 * par période, l'état des abonnements, les alertes et le fil des dernières activités. Tout se lit en rôle
 * système dans une seule transaction, à l'instant `maintenant` passé en paramètre (jamais `now()`).
 *
 * Jours, semaine et mois sont ceux de Paris ; la semaine compte sept jours, aujourd'hui compris. Rien ne
 * sort d'ici qui identifie une personne ou une facture : ni adresse électronique, ni client, ni montant.
 */
import type { Sql } from 'postgres';
import { systeme } from '../db.ts';

export interface Chiffres {
  /** Utilisateurs créés. */
  comptes: number;
  /** Factures émises, toutes origines. */
  factures: number;
  /** Dont `origine = 'api'`. */
  facturesApi: number;
  /** Compteurs mensuels seulement : `null` pour le jour et la semaine. */
  validations: number | null;
  /** Clés d'API créées. */
  cles: number;
}

export interface Alerte {
  type: 'en_retard' | 'suspendu' | 'suppression';
  entreprise: string;
  depuis: string;
}

export interface Evenement {
  le: string;
  type: 'compte' | 'factures' | 'cle_creee' | 'cle_revoquee' | 'abonnement' | 'suppression';
  texte: string;
}

export interface Activite {
  genereLe: string;
  periodes: { jour: Chiffres; semaine: Chiffres; mois: Chiffres };
  abonnements: { starter: number; pro: number; business: number; enRetard: number };
  alertes: Alerte[];
  fil: Evenement[];
}

/** Le libellé d'une entreprise sans nom dans son profil. */
const SANS_NOM = 'Entreprise sans nom';
const TAILLE_DU_FIL = 50;
const JOURS_DU_FIL = 30;

/** Le nom d'une entreprise (`profil.seller.name`), `Entreprise sans nom` s'il est absent ou vide. */
const NOM = `coalesce(nullif(btrim(e.profil -> 'seller' ->> 'name'), ''), '${SANS_NOM}')`;

interface LigneChiffres {
  comptes: string;
  factures: string;
  factures_api: string;
  cles: string;
}

const OFFRES = { starter: 'Starter', pro: 'Pro', business: 'Business' } as const;
const STATUTS = {
  actif: 'actif',
  en_retard: 'en retard',
  suspendu: 'suspendu',
  resilie: 'résilié',
} as const;

/** `n facture(s) <origine> — <entreprise>`, au singulier pour une seule. */
function texteFactures(n: number, origine: string, entreprise: string): string {
  const accord = n > 1 ? 's' : '';
  const par =
    origine === 'api'
      ? 'par l’API'
      : origine === 'importee'
        ? `importée${accord}`
        : 'par le Studio';
  return `${n} facture${accord} ${par} — ${entreprise}`;
}

export function lireActivite(sql: Sql, maintenant: Date): Promise<Activite> {
  return systeme(sql, async (q) => {
    // Les débuts de période : minuit de Paris (aujourd'hui, six jours avant, le 1er du mois), en instants.
    const [bornes] = await q<{ jour: Date; semaine: Date; mois: Date; periode: string }[]>`
      with local as (select date_trunc('day', ${maintenant}::timestamptz at time zone 'Europe/Paris') as jour)
      select jour at time zone 'Europe/Paris' as jour,
             (jour - interval '6 days') at time zone 'Europe/Paris' as semaine,
             date_trunc('month', jour) at time zone 'Europe/Paris' as mois,
             to_char(date_trunc('month', jour), 'YYYY-MM-DD') as periode
        from local`;
    if (!bornes) throw new Error('bornes de période illisibles');

    const chiffres = async (debut: Date): Promise<Omit<Chiffres, 'validations'>> => {
      const [l] = await q<LigneChiffres[]>`
        select (select count(*) from utilisateurs where cree_le >= ${debut} and cree_le <= ${maintenant}) as comptes,
               (select count(*) from factures where emise_le >= ${debut} and emise_le <= ${maintenant}) as factures,
               (select count(*) from factures
                 where origine = 'api' and emise_le >= ${debut} and emise_le <= ${maintenant}) as factures_api,
               (select count(*) from cles_api where cree_le >= ${debut} and cree_le <= ${maintenant}) as cles`;
      if (!l) throw new Error('chiffres illisibles');
      return {
        comptes: Number(l.comptes),
        factures: Number(l.factures),
        facturesApi: Number(l.factures_api),
        cles: Number(l.cles),
      };
    };
    const [jour, semaine, mois] = await Promise.all([
      chiffres(bornes.jour),
      chiffres(bornes.semaine),
      chiffres(bornes.mois),
    ]);
    const [validations] = await q<{ n: string }[]>`
      select coalesce(sum(nombre), 0) as n from compteurs_validations
       where periode_debut = ${bornes.periode}::date`;

    const [abos] = await q<{ starter: string; pro: string; business: string; en_retard: string }[]>`
      select count(*) filter (where offre = 'starter' and statut in ('actif', 'en_retard')) as starter,
             count(*) filter (where offre = 'pro' and statut in ('actif', 'en_retard')) as pro,
             count(*) filter (where offre = 'business' and statut in ('actif', 'en_retard')) as business,
             count(*) filter (where statut in ('en_retard', 'suspendu')) as en_retard
        from abonnements`;

    const alertes = await q<{ type: Alerte['type']; entreprise: string; depuis: Date }[]>`
      select a.statut as type, ${q.unsafe(NOM)} as entreprise, a.modifie_le as depuis
        from abonnements a join entreprises e on e.id = a.entreprise_id
       where a.statut in ('en_retard', 'suspendu')
      union all
      select 'suppression', ${q.unsafe(NOM)}, e.suppression_demandee_le
        from entreprises e where e.suppression_demandee_le is not null
       order by depuis desc`;

    const fenetre = new Date(maintenant.getTime() - JOURS_DU_FIL * 86_400_000);
    const lignes = await q<
      {
        type: Evenement['type'];
        le: Date;
        entreprise: string | null;
        detail: string | null;
        n: string;
      }[]
    >`
      select * from (
        select 'compte' as type, u.cree_le as le, null::text as entreprise, u.langue as detail, 1 as n
          from utilisateurs u
         where u.cree_le >= ${fenetre} and u.cree_le <= ${maintenant}
        union all
        select 'factures', max(f.emise_le), ${q.unsafe(NOM)}, f.origine, count(*)
          from factures f join entreprises e on e.id = f.entreprise_id
         where f.emise_le >= ${fenetre} and f.emise_le <= ${maintenant}
         group by f.entreprise_id, e.profil, f.origine,
                  date_trunc('hour', f.emise_le at time zone 'Europe/Paris')
        union all
        select 'cle_creee', k.cree_le, ${q.unsafe(NOM)}, k.mode, 1
          from cles_api k join entreprises e on e.id = k.entreprise_id
         where k.cree_le >= ${fenetre} and k.cree_le <= ${maintenant}
        union all
        select 'cle_revoquee', k.revoquee_le, ${q.unsafe(NOM)}, null, 1
          from cles_api k join entreprises e on e.id = k.entreprise_id
         where k.revoquee_le >= ${fenetre} and k.revoquee_le <= ${maintenant}
        union all
        select 'abonnement', a.modifie_le, ${q.unsafe(NOM)}, a.offre || ' ' || a.statut, 1
          from abonnements a join entreprises e on e.id = a.entreprise_id
         where a.modifie_le >= ${fenetre} and a.modifie_le <= ${maintenant}
        union all
        select 'suppression', e.suppression_demandee_le, ${q.unsafe(NOM)}, null, 1
          from entreprises e
         where e.suppression_demandee_le >= ${fenetre} and e.suppression_demandee_le <= ${maintenant}
      ) fil
       order by le desc
       limit ${TAILLE_DU_FIL}`;

    const texte = (l: (typeof lignes)[number]): string => {
      const entreprise = l.entreprise ?? SANS_NOM;
      switch (l.type) {
        case 'compte':
          return l.detail ? `compte créé (${l.detail})` : 'compte créé';
        case 'factures':
          return texteFactures(Number(l.n), l.detail ?? '', entreprise);
        case 'cle_creee':
          return `clé d’API créée (${l.detail}) — ${entreprise}`;
        case 'cle_revoquee':
          return `clé d’API révoquée — ${entreprise}`;
        case 'abonnement': {
          const [offre, statut] = (l.detail ?? '').split(' ') as [
            keyof typeof OFFRES,
            keyof typeof STATUTS,
          ];
          return `abonnement ${OFFRES[offre]} ${STATUTS[statut]} — ${entreprise}`;
        }
        case 'suppression':
          return `suppression demandée — ${entreprise}`;
      }
    };

    return {
      genereLe: maintenant.toISOString(),
      periodes: {
        jour: { ...jour, validations: null },
        semaine: { ...semaine, validations: null },
        mois: { ...mois, validations: Number(validations?.n ?? 0) },
      },
      abonnements: {
        starter: Number(abos?.starter ?? 0),
        pro: Number(abos?.pro ?? 0),
        business: Number(abos?.business ?? 0),
        enRetard: Number(abos?.en_retard ?? 0),
      },
      alertes: alertes.map((a) => ({
        type: a.type,
        entreprise: a.entreprise,
        depuis: a.depuis.toISOString(),
      })),
      fil: lignes.map((l) => ({ le: l.le.toISOString(), type: l.type, texte: texte(l) })),
    };
  });
}
