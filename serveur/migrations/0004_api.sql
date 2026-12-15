-- L'API par clé (spec API et abonnements, § 1 à § 10) : les clés, les factures qu'elle émet, les
-- compteurs de validations et les limites de débit. Rien d'existant ne change, sauf la contrainte
-- d'`origine` de `factures` (elle admet `api`) ; les migrations 0001 à 0003 restent telles quelles.
--
-- Le serveur écrit tout ceci en `facturx_systeme` (une clé n'est pas un compte : pas de RLS à
-- traverser). Les comptes ne lisent que ce que le Studio affiche : les clés, sans leur empreinte, et
-- leur consommation de validations.

-- ---------------------------------------------------------------------------------------------
-- Les clés d'API
-- ---------------------------------------------------------------------------------------------

-- La clé complète (`fx_live_` ou `fx_test_` + 32 octets en base62) n'est montrée qu'une fois, à sa
-- création : la base ne garde que son empreinte SHA-256, qui la retrouve à chaque appel. `prefixe`
-- (les 12 premiers caractères) sert à la reconnaître dans le Studio et dans les journaux. Une clé ne se
-- supprime pas : elle se révoque (`revoquee_le`), pour que les factures qu'elle a émises gardent leur
-- origine. `cree_par` n'a pas de clé étrangère, comme `emise_par` : un compte supprimé laisse la trace.
create table public.cles_api (
  id uuid primary key default gen_random_uuid(),
  entreprise_id uuid not null references public.entreprises on delete cascade,
  nom text not null check (char_length(nom) between 1 and 80),
  mode text not null check (mode in ('live', 'test')),
  prefixe text not null check (char_length(prefixe) = 12),
  empreinte bytea not null unique,
  cree_le timestamptz not null default now(),
  cree_par uuid not null,
  derniere_utilisation_le timestamptz,
  revoquee_le timestamptz
);
create index cles_api_actives_idx on public.cles_api (entreprise_id) where revoquee_le is null;

-- ---------------------------------------------------------------------------------------------
-- Les factures émises par l'API
-- ---------------------------------------------------------------------------------------------

-- `origine = 'api'` : émise par `POST /v1/factures`. La contrainte de 0001 n'a pas de nom explicite :
-- Postgres l'a nommée `factures_origine_check`.
alter table public.factures drop constraint factures_origine_check;
alter table public.factures
  add constraint factures_origine_check check (origine in ('emise', 'importee', 'api'));

-- `cle_api_id` : la clé qui a émis la facture ; nulle pour une facture du Studio ou importée. Une clé
-- ne se supprime pas, elle se révoque : `on delete set null` ne joue qu'à la purge. Hors purge,
-- supprimer une clé qui a émis mettrait à jour ses factures, ce que `factures_figees` refuse ; à la
-- purge, la clé et ses factures partent ensemble avec leur entreprise.
-- `cle_idempotence` : l'en-tête `Idempotency-Key`, unique par entreprise, pour qu'un rejeu rende la
-- même facture. `empreinte_requete` : SHA-256 du corps reçu, pour refuser (409) la même clé revenue
-- avec un autre corps. Les trois sont nuls pour une facture du Studio ou importée.
alter table public.factures
  add column cle_api_id uuid references public.cles_api on delete set null,
  add column cle_idempotence text check (char_length(cle_idempotence) between 1 and 255),
  add column empreinte_requete bytea,
  add constraint factures_cle_idempotence_key unique (entreprise_id, cle_idempotence);

-- La recherche d'un client par SIREN au rapprochement de l'acheteur, à l'émission (`api/clients.ts`).
-- Le Studio garde le SIREN tel que saisi (« 732 829 320 ») : la recherche le compare sans ses blancs,
-- et l'index porte cette même expression pour la servir.
create index clients_siren_idx
  on public.clients (entreprise_id, regexp_replace(party ->> 'siren', '[[:space:]]', '', 'g'));

-- ---------------------------------------------------------------------------------------------
-- Compteurs de validations et limites de débit
-- ---------------------------------------------------------------------------------------------

-- Les validations de fichiers (`POST /v1/validations`) comptées par période de l'offre : `periode_debut`
-- est le premier jour de la période (aujourd'hui, le mois civil, heure de Paris). Le quota se vérifie
-- et s'incrémente en une seule instruction, avant l'analyse ; la validation est rendue (décrément,
-- jamais sous zéro) quand le serveur ne la mène pas à terme : file pleine, échéance, panne.
create table public.compteurs_validations (
  entreprise_id uuid not null references public.entreprises on delete cascade,
  periode_debut date not null,
  nombre int not null check (nombre >= 0),
  primary key (entreprise_id, periode_debut)
);

-- Les fenêtres de débit d'une clé : `minute` (120 requêtes) et `test_jour` (100 émissions d'une clé
-- test). `debut` est le début de la fenêtre ; la purge élague les anciennes.
create table public.limites_api (
  cle_id uuid not null references public.cles_api on delete cascade,
  fenetre text not null check (fenetre in ('minute', 'test_jour')),
  debut timestamptz not null,
  nombre int not null check (nombre >= 0),
  primary key (cle_id, fenetre, debut)
);

-- ---------------------------------------------------------------------------------------------
-- RLS et privilèges
-- ---------------------------------------------------------------------------------------------

-- Refus par défaut, comme 0001. `limites_api` n'a aucune règle : `facturx_systeme` la contourne, tout
-- autre rôle ne lirait rien même si un droit lui était accordé par erreur.
alter table public.cles_api enable row level security;
alter table public.compteurs_validations enable row level security;
alter table public.limites_api enable row level security;

create policy cles_api_lecture on public.cles_api
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy compteurs_validations_lecture on public.compteurs_validations
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));

-- Un compte lit ses clés colonne par colonne : jamais l'empreinte. Il n'écrit rien (créer ou révoquer
-- une clé passe par le serveur, qui vérifie le plafond de clés et l'offre).
grant select (id, entreprise_id, nom, mode, prefixe, cree_le, cree_par, derniere_utilisation_le,
  revoquee_le) on public.cles_api to facturx_utilisateur;
grant select on public.compteurs_validations to facturx_utilisateur;

grant select, insert, update on public.cles_api, public.compteurs_validations to facturx_systeme;
grant select, insert, update, delete on public.limites_api to facturx_systeme;

-- ---------------------------------------------------------------------------------------------
-- Les indicateurs de l'API
-- ---------------------------------------------------------------------------------------------

-- Comme `indicateurs(mois)` de 0001 : pour le mois de la date donnée (bornes à minuit, heure de Paris),
--   - `factures_api` : les factures `origine = 'api'` émises dans le mois ;
--   - `validations` : la somme des compteurs de validations du mois (`periode_debut = mois`) ;
--   - `cles_actives` : les clés non révoquées, à ce jour.
-- `security definer` et chemin de recherche vide, pour la même raison : elle lit toutes les
-- entreprises, et n'est appelable que par `facturx_systeme`.
create function public.indicateurs_api(mois date)
returns table (factures_api bigint, validations bigint, cles_actives bigint)
language sql
stable
security definer
set search_path = ''
as $corps$
  with bornes as (
    select
      date_trunc('month', mois::timestamp) at time zone 'Europe/Paris' as debut,
      (date_trunc('month', mois::timestamp) + interval '1 month') at time zone 'Europe/Paris' as fin
  )
  select
    (select count(*) from public.factures f, bornes b
      where f.origine = 'api' and f.emise_le >= b.debut and f.emise_le < b.fin),
    (select coalesce(sum(c.nombre), 0)::bigint from public.compteurs_validations c
      where c.periode_debut = date_trunc('month', mois::timestamp)::date),
    (select count(*) from public.cles_api k where k.revoquee_le is null)
$corps$;

revoke execute on function public.indicateurs_api(date) from public;
grant execute on function public.indicateurs_api(date) to facturx_systeme;
