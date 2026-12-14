-- Le socle de la base (spec de sortie de Supabase, § 7) : le schéma des huit migrations de
-- supabase/migrations/ (20261104000100 à 20261104000900), dans leur ordre, sans ce qui appartenait à
-- Supabase. Chaque section reprend une migration ; ses commentaires suivent.
--
-- Ce qui change :
--   - les rôles de Supabase cèdent la place à ceux de serveur/sql/roles.sql, que ce fichier suppose
--     créés : `anon` disparaît (aucun accès sans compte), `authenticated` devient
--     `facturx_utilisateur`, `service_role` devient `facturx_systeme` ;
--   - le compte courant n'est plus `auth.uid()` (le jeton de PostgREST) mais le réglage de
--     transaction `facturx.utilisateur`, que le serveur pose avec `set local role facturx_utilisateur` ;
--   - les comptes vivent dans les tables de Better Auth (`utilisateurs`, `comptes_auth`, `sessions`,
--     `verifications`, `limites_debit`), plus dans `auth.users` ;
--   - Supabase accordait d'office tous les droits à ses rôles sur chaque objet créé : ici, rien n'est
--     accordé que ce qui est écrit ;
--   - `storage.*` (section 4 et 7), `pg_cron`, `pg_net` et le Vault (section 6) ne sont pas repris :
--     les fichiers vont chez Scaleway et le serveur applique leurs règles ; la purge est une tâche
--     planifiée de Coolify.
--
-- Appliqué par `pnpm serveur:migrer`, en `facturx_proprietaire`, qui possède tout ce qui est créé ici.

-- =============================================================================================
-- 0. Le schéma public et les tables de Better Auth
-- =============================================================================================

-- `roles.sql` donne le schéma au propriétaire et en retire `create` à tous. On retire aussi l'usage
-- implicite de `public` : seuls les rôles de l'application y entrent. La connexion du serveur
-- (`facturx_serveur`) y entre aussi, mais tant qu'elle n'a pas choisi son rôle, elle n'a aucun droit
-- sur ce qui s'y trouve (42501).
revoke all on schema public from public;
grant usage on schema public to facturx_utilisateur, facturx_systeme, facturx_serveur;

-- Le schéma de base de Better Auth (user, account, session, verification) et sa table de limites de
-- débit en base (rateLimit), sous nos noms ; la configuration de Better Auth fait la correspondance.
-- Better Auth tient lui-même `modifie_le`. Aucun droit pour `facturx_utilisateur` : un compte ne lit
-- jamais ces tables, le serveur les lit et les écrit en `facturx_systeme`.

-- L'adresse est rangée en minuscules, comme Supabase le faisait : `Marie@Exemple.fr` à la connexion
-- trouve `marie@exemple.fr`. `cgu_version` est la version des CGU acceptée à l'inscription (`AAAA-MM`),
-- que le déclencheur d'inscription (section 1) recopie dans `membres`.
create table public.utilisateurs (
  id uuid primary key default gen_random_uuid(),
  nom text not null default '',
  email text not null unique check (email = lower(email)),
  email_verifie boolean not null default false,
  image text,
  cgu_version text not null,
  cree_le timestamptz not null default now(),
  modifie_le timestamptz not null default now()
);

create table public.comptes_auth (
  id uuid primary key default gen_random_uuid(),
  utilisateur_id uuid not null references public.utilisateurs on delete cascade,
  compte_id text not null,
  fournisseur text not null,
  -- L'empreinte du mot de passe, jamais le mot de passe.
  mot_de_passe text,
  jeton_acces text,
  jeton_rafraichissement text,
  jeton_id text,
  jeton_acces_expire_le timestamptz,
  jeton_rafraichissement_expire_le timestamptz,
  portee text,
  cree_le timestamptz not null default now(),
  modifie_le timestamptz not null default now()
);
create index comptes_auth_utilisateur_id_idx on public.comptes_auth (utilisateur_id);

create table public.sessions (
  id uuid primary key default gen_random_uuid(),
  utilisateur_id uuid not null references public.utilisateurs on delete cascade,
  jeton text not null unique,
  expire_le timestamptz not null,
  adresse_ip text,
  agent text,
  cree_le timestamptz not null default now(),
  modifie_le timestamptz not null default now()
);
create index sessions_utilisateur_id_idx on public.sessions (utilisateur_id);

create table public.verifications (
  id uuid primary key default gen_random_uuid(),
  identifiant text not null,
  valeur text not null,
  expire_le timestamptz not null,
  cree_le timestamptz not null default now(),
  modifie_le timestamptz not null default now()
);
create index verifications_identifiant_idx on public.verifications (identifiant);

-- Better Auth n'y donne pas d'identifiant à la création : la base le tire.
create table public.limites_debit (
  id uuid primary key default gen_random_uuid(),
  cle text not null unique,
  compte integer not null,
  derniere_requete bigint not null
);

-- La RLS aussi, sans aucune règle : `facturx_systeme` la contourne, tout autre rôle ne lirait rien
-- même si un droit lui était accordé par erreur.
alter table public.utilisateurs enable row level security;
alter table public.comptes_auth enable row level security;
alter table public.sessions enable row level security;
alter table public.verifications enable row level security;
alter table public.limites_debit enable row level security;

grant select, insert, update, delete on
  public.utilisateurs, public.comptes_auth, public.sessions, public.verifications,
  public.limites_debit
to facturx_systeme;

-- =============================================================================================
-- 1. Schéma du compte (supabase/migrations/20261104000100_schema.sql)
-- =============================================================================================

-- Schéma du compte (spec § 6, sécurité § 11) : les tables, la RLS, et l'entreprise que l'inscription
-- crée avec le compte.
--
-- Principes :
--   - toute table métier porte `entreprise_id`, et chaque règle passe par `mes_entreprises()` ;
--   - la RLS est activée partout, et les privilèges sont accordés un à un : sans règle d'écriture ni
--     privilège, un compte ne peut rien écrire (TRUNCATE compris, que la RLS ne retient pas) ;
--   - les montants sont en centimes (`bigint`), les dates d'affaires en `date`.
-- Les déclencheurs qui figent les factures, tiennent la numérotation et contrôlent les paiements
-- viennent avec la section suivante.

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

create table public.entreprises (
  id uuid primary key default gen_random_uuid(),
  -- `CompanyProfile` du Studio.
  profil jsonb not null,
  -- L'apparence que le Studio conserve en local sous la clé `appearance-default`.
  apparence_defaut jsonb,
  cree_le timestamptz not null default now(),
  suppression_demandee_le timestamptz
);

create table public.membres (
  entreprise_id uuid not null references public.entreprises on delete cascade,
  user_id uuid not null references public.utilisateurs on delete cascade,
  role text not null default 'titulaire' check (role = 'titulaire'),
  -- Trace du consentement : l'identifiant de la version des CGU (`AAAA-MM`).
  cgu_version text not null check (cgu_version ~ '^[0-9]{4}-[0-9]{2}$'),
  cgu_acceptees_le timestamptz not null default now(),
  primary key (entreprise_id, user_id)
);
-- `mes_entreprises()` cherche par `user_id`, que la clé primaire ne couvre pas.
create index membres_user_id_idx on public.membres (user_id);

-- Les `id` de `clients` et `produits` sont des `uid` du Studio, d'où le type `text`. Ils sont
-- prévisibles (l'heure et un compteur) et reviennent tels quels à l'import des données locales : la
-- clé est donc `(entreprise_id, id)`. Avec un `id` global, une entreprise verrait si un identifiant
-- existe chez une autre (erreur d'unicité) et pourrait se voir refuser une écriture légitime.
create table public.clients (
  id text not null,
  entreprise_id uuid not null references public.entreprises on delete cascade,
  -- `FormParty`.
  party jsonb not null,
  nom text not null,
  email text,
  modifie_le timestamptz not null default now(),
  primary key (entreprise_id, id)
);

create table public.produits (
  id text not null,
  entreprise_id uuid not null references public.entreprises on delete cascade,
  -- `ProductRecord` sans `uid`.
  fiche jsonb not null,
  nom text not null,
  modifie_le timestamptz not null default now(),
  primary key (entreprise_id, id)
);

create table public.brouillons (
  id uuid primary key default gen_random_uuid(),
  entreprise_id uuid not null references public.entreprises on delete cascade,
  form jsonb not null,
  appearance jsonb,
  version int not null default 1,
  modifie_le timestamptz not null default now()
);
create index brouillons_entreprise_id_idx on public.brouillons (entreprise_id);

create table public.numerotation (
  entreprise_id uuid primary key references public.entreprises on delete cascade,
  gabarit text not null,
  prochain int not null check (prochain >= 1),
  annuelle boolean not null,
  annee int not null
);

-- Une facture émise ne change plus (déclencheur de la section suivante). Ses montants sont ceux de
-- `invoice.totals` : `ht` (BT-109), `ttc` (BT-112) et `net_a_payer` (BT-115).
--
-- Trois références n'ont volontairement pas de clé étrangère, parce que la facture ne doit jamais
-- être touchée par ce qui l'entoure : `client_id` (le client peut être supprimé, `client_nom` et
-- `client_email` gardent ce qui figurait sur la facture), `brouillon_id` (le brouillon est supprimé à
-- l'émission, et la clé unique rend l'émission rejouable sans doublon) et `emise_par` (un compte
-- supprimé laisse la trace de qui a émis). `brouillon_id` est nul pour une facture importée.
create table public.factures (
  id uuid primary key default gen_random_uuid(),
  entreprise_id uuid not null references public.entreprises on delete cascade,
  numero text not null,
  type_code text not null check (type_code ~ '^[0-9]{3}$'),
  date_emission date not null,
  date_echeance date,
  client_id text,
  client_nom text not null,
  client_email text,
  devise text not null check (devise ~ '^[A-Z]{3}$'),
  ht bigint not null,
  ttc bigint not null,
  net_a_payer bigint not null,
  invoice jsonb not null,
  form jsonb not null,
  appearance jsonb not null,
  pdf_chemin text not null,
  sdk_version text not null,
  facture_origine_id uuid,
  brouillon_id uuid unique,
  origine text not null check (origine in ('emise', 'importee')),
  emise_le timestamptz not null default now(),
  emise_par uuid not null,
  unique (entreprise_id, numero),
  -- Cible des clés étrangères composites : une référence ne sort jamais de son entreprise.
  unique (entreprise_id, id),
  foreign key (entreprise_id, facture_origine_id) references public.factures (entreprise_id, id)
);
create index factures_origine_idx on public.factures (entreprise_id, facture_origine_id);

-- Jamais supprimé, seulement annulé (`annule_le`). `cree_par` est `not null` : le déclencheur de la
-- section suivante le fixe au compte de `facturx.utilisateur`. Pas de clé étrangère, comme
-- `factures.emise_par` : la trace de la saisie survit au compte.
create table public.paiements (
  id uuid primary key default gen_random_uuid(),
  entreprise_id uuid not null references public.entreprises on delete cascade,
  facture_id uuid not null,
  date date not null,
  montant bigint not null check (montant > 0),
  moyen text not null check (moyen in ('virement', 'cheque', 'especes', 'carte', 'prelevement', 'autre')),
  note text,
  cree_le timestamptz not null default now(),
  cree_par uuid not null,
  annule_le timestamptz,
  foreign key (entreprise_id, facture_id) references public.factures (entreprise_id, id) on delete cascade
);
create index paiements_facture_idx on public.paiements (entreprise_id, facture_id);

-- Écrite par le chemin système `relancer` seulement ; une relance refusée par le service d'envoi
-- (`etat = 'refusee'`) n'a pas de `message_id`.
create table public.relances (
  id uuid primary key default gen_random_uuid(),
  entreprise_id uuid not null references public.entreprises on delete cascade,
  facture_id uuid not null,
  niveau int not null check (niveau between 1 and 3),
  envoyee_le timestamptz not null default now(),
  destinataire text not null,
  objet text not null,
  corps text not null,
  message_id text,
  etat text not null check (etat in ('envoyee', 'refusee')),
  foreign key (entreprise_id, facture_id) references public.factures (entreprise_id, id) on delete cascade
);
create index relances_facture_idx on public.relances (entreprise_id, facture_id);

-- ---------------------------------------------------------------------------------------------
-- Les entreprises d'un compte
-- ---------------------------------------------------------------------------------------------

-- Le compte est celui de `facturx.utilisateur`, que le serveur pose pour la transaction d'une route de
-- données (`set_config(…, true)`, avec `set local role facturx_utilisateur`). Sans réglage (null) ou
-- avec un réglage vidé ('') : aucun compte, aucune entreprise.
--
-- `security definer` : elle lit `membres` sans repasser par ses règles, qui l'appellent. Le chemin de
-- recherche vide empêche qu'un objet du même nom, créé dans un autre schéma, la détourne : tous les
-- noms du corps sont qualifiés.
create function public.mes_entreprises() returns setof uuid
language sql
stable
security definer
set search_path = ''
as $corps$
  select m.entreprise_id from public.membres m
   where m.user_id = (select nullif(pg_catalog.current_setting('facturx.utilisateur', true), '')::uuid)
$corps$;

revoke execute on function public.mes_entreprises() from public;
grant execute on function public.mes_entreprises() to facturx_utilisateur, facturx_systeme;

-- ---------------------------------------------------------------------------------------------
-- Inscription : le compte reçoit son entreprise
-- ---------------------------------------------------------------------------------------------

-- Crée l'entreprise (profil vide, comme `defaultCompany()` du Studio), le membre titulaire et la
-- numérotation. Sans l'acceptation des CGU (`utilisateurs.cgu_version`, une version de la forme
-- `AAAA-MM`), l'inscription est refusée : l'insertion dans `utilisateurs` échoue (CGU_ABSENTES), et
-- Better Auth répond par une erreur de base de données.
--
-- Ce que `defaultCompany()` produit de non constant, c'est l'`uid` du moyen de paiement (l'heure et un
-- compteur) : il est figé à `u0`. Le Studio complète de toute façon le profil lu par ses valeurs par
-- défaut, et donne un `uid` neuf à chaque facture.
create function public.creer_entreprise_a_l_inscription() returns trigger
language plpgsql
security definer
set search_path = ''
as $corps$
declare
  v_cgu text := new.cgu_version;
  v_entreprise uuid;
begin
  if v_cgu is null or v_cgu !~ '^[0-9]{4}-[0-9]{2}$' then
    raise exception 'CGU_ABSENTES';
  end if;

  insert into public.entreprises (profil)
  values ('{
    "seller": {
      "name": "", "tradingName": "", "siren": "", "siret": "", "vatId": "",
      "taxRegistrationId": "", "legalInfo": "",
      "address": {
        "line1": "", "line2": "", "line3": "", "postCode": "", "city": "",
        "countrySubdivision": "", "countryCode": "FR"
      },
      "contact": { "name": "", "phone": "", "email": "" },
      "electronicAddress": { "value": "", "scheme": "0225" },
      "routingCode": "",
      "consumer": false
    },
    "paymentMeans": [{
      "uid": "u0", "typeCode": "58", "text": "", "iban": "", "bic": "", "accountName": "",
      "mandateReference": "", "creditorId": "", "debitedIban": ""
    }],
    "defaults": {
      "operationCategory": "services", "vat": "S:20", "currency": "EUR", "paymentDays": 30,
      "endOfMonth": false, "latePenaltyRate": "10", "recoveryIndemnity": "40",
      "vatOnDebits": false, "notes": []
    }
  }'::jsonb)
  returning id into v_entreprise;

  insert into public.membres (entreprise_id, user_id, role, cgu_version)
  values (v_entreprise, new.id, 'titulaire', v_cgu);

  -- L'année courante est celle de Paris : à minuit, la nuit du 31 décembre, UTC retarde.
  insert into public.numerotation (entreprise_id, gabarit, prochain, annuelle, annee)
  values (
    v_entreprise,
    'F-{AAAA}-{NNNN}',
    1,
    true,
    extract(year from now() at time zone 'Europe/Paris')::int
  );

  return new;
end;
$corps$;

-- Une fonction de déclencheur ne s'appelle pas d'elle-même, mais on ne laisse aucun accès ouvert.
revoke execute on function public.creer_entreprise_a_l_inscription() from public;

create trigger creer_entreprise_a_l_inscription
  after insert on public.utilisateurs
  for each row execute function public.creer_entreprise_a_l_inscription();

-- ---------------------------------------------------------------------------------------------
-- Privilèges
-- ---------------------------------------------------------------------------------------------

-- Rien n'est accordé d'office (Supabase accordait tout à ses rôles, qu'il fallait retirer) : on
-- n'accorde que ce que les règles ci-dessous visent. `facturx_systeme` (les chemins système du
-- serveur) lit et écrit tout, et ne passe pas par la RLS : il a les droits qu'avait `service_role`, y
-- compris TRUNCATE, que les déclencheurs de la section suivante refusent hors purge.
grant select on
  public.entreprises, public.membres, public.clients, public.produits, public.brouillons,
  public.numerotation, public.factures, public.paiements, public.relances
to facturx_utilisateur;

grant insert, update, delete on public.clients, public.produits, public.brouillons to facturx_utilisateur;

grant select, insert, update, delete, truncate on
  public.entreprises, public.membres, public.clients, public.produits, public.brouillons,
  public.numerotation, public.factures, public.paiements, public.relances
to facturx_systeme;

-- Une entreprise ne se crée ni ne se supprime depuis le navigateur, et seuls son profil et son
-- apparence par défaut s'y modifient (`suppression_demandee_le` passe par un chemin système).
grant update (profil, apparence_defaut) on public.entreprises to facturx_utilisateur;

-- Le gabarit, `annuelle` et `prochain` se règlent depuis le Studio. `annee` n'appartient qu'à
-- l'émission (chemin système) ; le déclencheur de la section suivante interdit en outre de reculer
-- `prochain`.
grant update (gabarit, prochain, annuelle) on public.numerotation to facturx_utilisateur;

-- ---------------------------------------------------------------------------------------------
-- RLS : refus par défaut, chaque règle passe par `mes_entreprises()`
-- ---------------------------------------------------------------------------------------------

alter table public.entreprises enable row level security;
alter table public.membres enable row level security;
alter table public.clients enable row level security;
alter table public.produits enable row level security;
alter table public.brouillons enable row level security;
alter table public.numerotation enable row level security;
alter table public.factures enable row level security;
alter table public.paiements enable row level security;
alter table public.relances enable row level security;

-- Lecture : toutes les tables.
create policy entreprises_lecture on public.entreprises
  for select to facturx_utilisateur using (id in (select public.mes_entreprises()));
create policy membres_lecture on public.membres
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy clients_lecture on public.clients
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy produits_lecture on public.produits
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy brouillons_lecture on public.brouillons
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy numerotation_lecture on public.numerotation
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy factures_lecture on public.factures
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy paiements_lecture on public.paiements
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));
create policy relances_lecture on public.relances
  for select to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));

-- Écriture libre : clients, produits, brouillons.
create policy clients_insertion on public.clients
  for insert to facturx_utilisateur with check (entreprise_id in (select public.mes_entreprises()));
create policy clients_modification on public.clients
  for update to facturx_utilisateur
  using (entreprise_id in (select public.mes_entreprises()))
  with check (entreprise_id in (select public.mes_entreprises()));
create policy clients_suppression on public.clients
  for delete to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));

create policy produits_insertion on public.produits
  for insert to facturx_utilisateur with check (entreprise_id in (select public.mes_entreprises()));
create policy produits_modification on public.produits
  for update to facturx_utilisateur
  using (entreprise_id in (select public.mes_entreprises()))
  with check (entreprise_id in (select public.mes_entreprises()));
create policy produits_suppression on public.produits
  for delete to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));

create policy brouillons_insertion on public.brouillons
  for insert to facturx_utilisateur with check (entreprise_id in (select public.mes_entreprises()));
create policy brouillons_modification on public.brouillons
  for update to facturx_utilisateur
  using (entreprise_id in (select public.mes_entreprises()))
  with check (entreprise_id in (select public.mes_entreprises()));
create policy brouillons_suppression on public.brouillons
  for delete to facturx_utilisateur using (entreprise_id in (select public.mes_entreprises()));

-- Mise à jour seule : entreprises (colonnes limitées par les privilèges) et numérotation.
create policy entreprises_modification on public.entreprises
  for update to facturx_utilisateur
  using (id in (select public.mes_entreprises()))
  with check (id in (select public.mes_entreprises()));
create policy numerotation_modification on public.numerotation
  for update to facturx_utilisateur
  using (entreprise_id in (select public.mes_entreprises()))
  with check (entreprise_id in (select public.mes_entreprises()));

-- Aucune règle d'écriture ici pour `membres`, `factures`, `relances` et `paiements` (les paiements
-- ont les leurs à la section suivante) : les factures et les relances s'écrivent depuis les chemins
-- système seulement.

-- =============================================================================================
-- 2. Règles (supabase/migrations/20261104000200_regles.sql)
-- =============================================================================================

-- Règles que la base impose quoi que fasse le client (spec § 6, § 8 et § 11) : la facture émise ne
-- change plus, la numérotation ne recule pas, un paiement est contrôlé avant d'être écrit.
--
-- Deux drapeaux de transaction annoncent les rares écritures qui échappent à ces règles ; un
-- `set local` les limite à la transaction qui les pose :
--   - `facturx.purge = 'on'` : la transaction de purge d'un compte supprimé (spec § 12) ;
--   - `facturx.emission = 'on'` : l'émission, qui avance la numérotation.
-- Les routes de données ne permettent à aucun compte de poser un `set` : ces drapeaux sont ceux des
-- chemins système (`facturx_systeme`), et les déclencheurs valent surtout contre `facturx_systeme`
-- et contre un défaut de code.

-- ---------------------------------------------------------------------------------------------
-- Factures, relances et paiements : ce qui est écrit ne se réécrit pas
-- ---------------------------------------------------------------------------------------------

-- Le message à lever est l'argument du déclencheur (`FACTURE_FIGEE`, `RELANCE_FIGEE`, `PAIEMENT_FIGE`).
-- La suppression d'une entreprise efface ses lignes en cascade par ces mêmes déclencheurs : sans
-- `facturx.purge`, elle est refusée tant qu'elle a une facture, une relance ou un paiement.
-- Le drapeau est ignoré du rôle des comptes (`facturx_utilisateur`) : aucune route ne lui permet de
-- poser un `set`, mais si une fonction SQL dynamique devenait un jour atteignable, la règle doit tenir
-- seule. Le déclencheur s'exécute avec les droits de l'appelant : `current_user` est son rôle.
create function public.refuser_hors_purge() returns trigger
language plpgsql
set search_path = ''
as $corps$
begin
  if current_setting('facturx.purge', true) = 'on'
     and current_user <> 'facturx_utilisateur' then
    -- Un déclencheur de ligne rend la ligne qu'on lui a donnée (`new` pour un update, `old` pour un
    -- delete : rendre `null` annulerait l'opération) ; celui d'une instruction rend `null`.
    if tg_op = 'DELETE' then
      return old;
    elsif tg_op = 'UPDATE' then
      return new;
    end if;
    return null;
  end if;
  raise exception '%', tg_argv[0];
end;
$corps$;

-- `truncate` ne passe pas par les déclencheurs de ligne, et `facturx_systeme` le peut : les tables
-- figées ont donc aussi un déclencheur d'instruction.
create trigger factures_figees
  before update or delete on public.factures
  for each row execute function public.refuser_hors_purge('FACTURE_FIGEE');
create trigger factures_figees_vidage
  before truncate on public.factures
  for each statement execute function public.refuser_hors_purge('FACTURE_FIGEE');

create trigger relances_figees
  before update or delete on public.relances
  for each row execute function public.refuser_hors_purge('RELANCE_FIGEE');
create trigger relances_figees_vidage
  before truncate on public.relances
  for each statement execute function public.refuser_hors_purge('RELANCE_FIGEE');

-- Un paiement ne se supprime pas, il s'annule (son `update` a ses propres règles, plus bas).
create trigger paiements_figes
  before delete on public.paiements
  for each row execute function public.refuser_hors_purge('PAIEMENT_FIGE');
create trigger paiements_figes_vidage
  before truncate on public.paiements
  for each statement execute function public.refuser_hors_purge('PAIEMENT_FIGE');

-- ---------------------------------------------------------------------------------------------
-- Numérotation : on peut reprendre une suite plus haut, jamais plus bas
-- ---------------------------------------------------------------------------------------------

-- Hors émission, `prochain` ne diminue pas et `annee` ne change pas. L'émission (chemin système) a le
-- droit de faire les deux : à la première facture de janvier, l'année avance et le rang repart à 1.
-- Un compte n'a de toute façon pas le privilège d'écrire `annee` ; ce garde-fou vise les écritures
-- faites hors de ce rôle. Comme pour la purge, le drapeau d'émission est ignoré du rôle des comptes :
-- sans cela, un `set` qui deviendrait atteignable laisserait un compte faire reculer `prochain`.
create function public.tenir_numerotation() returns trigger
language plpgsql
set search_path = ''
as $corps$
begin
  if current_setting('facturx.emission', true) is distinct from 'on'
     or current_user = 'facturx_utilisateur' then
    if new.prochain < old.prochain then
      raise exception 'NUMEROTATION_RECUL';
    end if;
    if new.annee is distinct from old.annee then
      raise exception 'NUMEROTATION_ANNEE';
    end if;
  end if;
  return new;
end;
$corps$;

create trigger numerotation_ne_recule_pas
  before update on public.numerotation
  for each row execute function public.tenir_numerotation();

-- ---------------------------------------------------------------------------------------------
-- Brouillons : la version croît à chaque enregistrement
-- ---------------------------------------------------------------------------------------------

-- Le Studio compare la version qu'il a lue à celle de la base pour repérer un enregistrement fait
-- depuis un autre onglet ; à chaque `update`, le client ne choisit donc ni la version ni l'heure (à
-- l'insertion, les valeurs par défaut s'appliquent et rien ne l'empêche d'en proposer d'autres).
create function public.versionner_brouillon() returns trigger
language plpgsql
set search_path = ''
as $corps$
begin
  new.version := old.version + 1;
  new.modifie_le := now();
  return new;
end;
$corps$;

create trigger brouillons_version
  before update on public.brouillons
  for each row execute function public.versionner_brouillon();

-- ---------------------------------------------------------------------------------------------
-- Paiements : ajout et annulation par les membres
-- ---------------------------------------------------------------------------------------------

-- Un compte écrit les six colonnes du formulaire. `id`, `cree_le` et `annule_le` ont leur valeur par
-- défaut, `cree_par` est fixé par le déclencheur : ni la trace de la saisie ni l'état d'annulation
-- ne sont au choix du compte. Et pour l'annulation, `annule_le` est la seule colonne modifiable.
grant insert (entreprise_id, facture_id, date, montant, moyen, note) on public.paiements to facturx_utilisateur;
grant update (annule_le) on public.paiements to facturx_utilisateur;

create policy paiements_insertion on public.paiements
  for insert to facturx_utilisateur with check (entreprise_id in (select public.mes_entreprises()));
create policy paiements_annulation on public.paiements
  for update to facturx_utilisateur
  using (entreprise_id in (select public.mes_entreprises()))
  with check (entreprise_id in (select public.mes_entreprises()));

-- Les avoirs sont les types 381, 261, 262 et 396 (spec § 6) : la seule liste de la base. Le contrôle des
-- paiements ci-dessous et la vue de suivi (section suivante) l'appellent ; elle ne s'écrit nulle part
-- ailleurs, de sorte que ce qui est accepté à l'encaissement et ce que la vue affiche comme reste dû ne
-- peuvent pas diverger. Un type absent (`null`) n'est pas un avoir : `false`, jamais `null`, pour que
-- `not est_un_avoir(…)` ne perde pas de ligne.
-- Le corps ne nomme aucun objet : le chemin de recherche vide n'est là que par principe. `execute` suit
-- les fonctions appelées par les comptes (la vue de suivi l'appelle avec leurs droits) ; pas `public`.
create function public.est_un_avoir(code text) returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $corps$
  select coalesce(code in ('381', '261', '262', '396'), false)
$corps$;

revoke execute on function public.est_un_avoir(text) from public;
grant execute on function public.est_un_avoir(text) to facturx_utilisateur, facturx_systeme;

-- Le contrôle d'un paiement avant son écriture.
--
-- `security definer` : il verrouille la facture (`for update`, ce que `facturx_utilisateur` n'a pas le
-- droit de faire) et lit des paiements et des avoirs sans repasser par la RLS. Le chemin de recherche est
-- vide et tous les noms sont qualifiés.
--
-- Un déclencheur `before insert` s'exécute avant le contrôle `with check` de la RLS et avant les clés
-- étrangères. S'il répondait « excessif », « avoir » ou « date » pour la facture d'une autre
-- entreprise, il dirait à un compte que cette facture existe et ce qu'elle est. Il commence donc par
-- ce que la RLS aurait refusé : pour un compte connecté, l'entreprise déclarée doit être l'une des
-- siennes et la facture visée doit lui appartenir, sinon 42501 avec le texte de la RLS, que la facture
-- existe ailleurs ou non. Ce contrôle est fermé par défaut : il vaut pour le rôle des comptes
-- (`facturx_utilisateur`), même sans `facturx.utilisateur` (alors `mes_entreprises()` est vide : refus).
-- Sans compte ni rôle des comptes (`facturx_systeme`, propriétaire), pas de RLS : une facture
-- introuvable est laissée à la clé étrangère. Le déclencheur est `security definer` : `current_user` y
-- est son propriétaire, d'où la lecture du rôle de l'appelant dans `role`, que `set role` fixe.
--
-- Ensuite, dans cet ordre : un avoir ne se paie pas, la date n'est pas dans le futur à Paris (le serveur
-- tourne en UTC : à 00 h 30 à Paris, `current_date` est encore la veille), et le total encaissé non
-- annulé ne dépasse pas le net à payer moins le TTC des avoirs qui citent la facture (spec § 8). Le
-- verrou fait se suivre deux paiements simultanés sur la même facture : le second recompte une fois le
-- premier validé. Les avoirs émis à ce moment-là attendent aussi, par la clé étrangère de
-- `facture_origine_id`. Cette sérialisation suppose le niveau d'isolation READ COMMITTED, celui des
-- transactions du serveur : chaque requête du déclencheur y prend un instantané neuf, après l'attente
-- du verrou ; sous REPEATABLE READ ou SERIALIZABLE, le recomptage ne verrait pas le paiement validé
-- entre-temps.
create function public.controler_paiement() returns trigger
language plpgsql
security definer
set search_path = ''
as $corps$
declare
  c_refus constant text := 'new row violates row-level security policy for table "paiements"';
  v_compte uuid := (select nullif(pg_catalog.current_setting('facturx.utilisateur', true), '')::uuid);
  v_api boolean := v_compte is not null or current_setting('role', true) = 'facturx_utilisateur';
  v_type text;
  v_net bigint;
  v_encaisse bigint;
  v_avoirs bigint;
begin
  if v_api and not coalesce(new.entreprise_id in (select public.mes_entreprises()), false) then
    raise exception '%', c_refus using errcode = '42501';
  end if;

  select f.type_code, f.net_a_payer into v_type, v_net
    from public.factures f
   where f.id = new.facture_id and f.entreprise_id = new.entreprise_id
     for update;
  if not found then
    if v_api then
      raise exception '%', c_refus using errcode = '42501';
    end if;
    return new;
  end if;

  if public.est_un_avoir(v_type) then
    raise exception 'PAIEMENT_AVOIR';
  end if;
  if new.date > (now() at time zone 'Europe/Paris')::date then
    raise exception 'PAIEMENT_DATE';
  end if;

  select coalesce(sum(p.montant), 0) into v_encaisse
    from public.paiements p
   where p.entreprise_id = new.entreprise_id and p.facture_id = new.facture_id
     and p.annule_le is null;
  select coalesce(sum(a.ttc), 0) into v_avoirs
    from public.factures a
   where a.entreprise_id = new.entreprise_id and a.facture_origine_id = new.facture_id
     and public.est_un_avoir(a.type_code);
  if v_encaisse + new.montant > v_net - v_avoirs then
    raise exception 'PAIEMENT_EXCESSIF';
  end if;

  -- Le compte connecté, quoi qu'on propose ; sans compte, la valeur donnée est conservée.
  new.cree_par := coalesce(v_compte, new.cree_par);
  return new;
end;
$corps$;

create trigger paiements_avant_insertion
  before insert on public.paiements
  for each row execute function public.controler_paiement();

-- Un paiement ne change que par son annulation, et celle-ci est datée par le serveur, puis figée :
--   - aucune colonne autre que `annule_le` ne bouge. La comparaison porte sur toute la ligne sauf
--     `annule_le`, de sorte qu'une colonne ajoutée plus tard est protégée sans qu'on y pense ;
--   - au passage de `null` à une date, la date est l'heure du serveur, quelle que soit celle que le
--     client envoie : il ne choisit pas quand une annulation a eu lieu ;
--   - une fois posée, elle ne change plus et ne revient pas à `null` : réannuler un paiement déjà annulé
--     est une modification, donc refusé.
-- Un compte n'a le privilège que sur `annule_le` : ce garde-fou vise la date et les écritures hors de ce
-- rôle.
create function public.controler_annulation_paiement() returns trigger
language plpgsql
set search_path = ''
as $corps$
begin
  if to_jsonb(new) - 'annule_le' is distinct from to_jsonb(old) - 'annule_le' then
    raise exception 'PAIEMENT_ANNULATION';
  end if;
  if old.annule_le is not null then
    if new.annule_le is distinct from old.annule_le then
      raise exception 'PAIEMENT_ANNULATION';
    end if;
  elsif new.annule_le is not null then
    new.annule_le := now();
  end if;
  return new;
end;
$corps$;

create trigger paiements_avant_modification
  before update on public.paiements
  for each row execute function public.controler_annulation_paiement();

-- ---------------------------------------------------------------------------------------------
-- Privilèges des fonctions
-- ---------------------------------------------------------------------------------------------

-- Une fonction de déclencheur ne s'appelle pas d'elle-même, mais on ne laisse aucun accès ouvert.
revoke execute on function
  public.refuser_hors_purge(),
  public.tenir_numerotation(),
  public.versionner_brouillon(),
  public.controler_paiement(),
  public.controler_annulation_paiement()
from public;

-- =============================================================================================
-- 3. Suivi (supabase/migrations/20261104000300_suivi.sql)
-- =============================================================================================

-- Suivi des paiements, tableau de bord et indicateurs (spec § 6 et § 8) : la base calcule, le Studio
-- n'additionne rien lui-même.
--
--   - `suivi_factures` : une ligne par facture qui n'est pas un avoir, avec ce qui est encaissé, ce que
--     les avoirs déduisent, le reste dû et le statut de paiement ;
--   - `tableau_de_bord(debut, fin)` : les chiffres du tableau de bord, une ligne par devise (section 8,
--     qui donne sa forme définitive à la première version de cette migration) ;
--   - `indicateurs(mois)` : les mesures du service (spec § 2), pour `facturx_systeme` seulement.
--
-- La vue et le tableau de bord s'exécutent avec les droits de l'appelant : la RLS de `factures` et de
-- `paiements` les borne à l'entreprise du compte, sans qu'ils aient à la connaître.

-- ---------------------------------------------------------------------------------------------
-- La vue de suivi
-- ---------------------------------------------------------------------------------------------

-- Pour chaque facture qui n'est pas un avoir (`public.est_un_avoir`, définie avec le contrôle des
-- paiements, qui emploie la même liste) :
--   - `encaisse` : les paiements non annulés ;
--   - `avoirs` : le TTC des avoirs qui la citent (`facture_origine_id`) ;
--   - `reste_du` : `net_a_payer − encaisse − avoirs`, négatif quand on a trop reçu ;
--   - `statut`, dans l'ordre de priorité de la spec :
--       `payee` si le reste dû est nul, `a_rembourser` s'il est négatif, `en_retard` si l'échéance est
--       passée, `payee_en_partie` s'il y a de l'encaissé, `a_payer` sinon.
--     L'ordre compte : une facture soldée après son échéance est payée, pas en retard. Une facture sans
--     échéance n'est jamais en retard ; l'échéance du jour ne l'est pas encore ;
--   - `jours_retard` : l'âge de l'échéance, pour une facture `en_retard` seulement. La spec parle de
--     « jours de retard » sans définir la colonne : une facture payée, à rembourser ou dans les temps
--     n'est pas en retard, elle a donc `null` plutôt qu'un nombre qui se lirait comme un retard.
--
-- « Aujourd'hui » est la date de Paris : le serveur tourne en UTC, et à 00 h 30 à Paris, `current_date`
-- est encore la veille. La date ne dépend pas non plus du fuseau de la session, que `at time zone`
-- ignore.
--
-- Les sommes sont des `bigint` : `sum` rend un `numeric`, d'où les conversions, et `coalesce` pour
-- qu'une facture sans paiement ni avoir ait 0 et non `null`.
create view public.suivi_factures
with (security_invoker = true)
as
with calcul as (
  select
    f.id as facture_id, f.entreprise_id, f.numero, f.type_code, f.date_emission, f.date_echeance,
    f.client_id, f.client_nom, f.client_email, f.devise, f.ht, f.ttc, f.net_a_payer,
    e.encaisse, a.avoirs,
    f.net_a_payer - e.encaisse - a.avoirs as reste_du,
    j.jour
  from (select (now() at time zone 'Europe/Paris')::date as jour) j
  cross join public.factures f
  cross join lateral (
    select coalesce(sum(p.montant), 0)::bigint as encaisse
      from public.paiements p
     where p.entreprise_id = f.entreprise_id and p.facture_id = f.id and p.annule_le is null
  ) e
  cross join lateral (
    select coalesce(sum(av.ttc), 0)::bigint as avoirs
      from public.factures av
     where av.entreprise_id = f.entreprise_id and av.facture_origine_id = f.id
       and public.est_un_avoir(av.type_code)
  ) a
  where not public.est_un_avoir(f.type_code)
),
etat as (
  select
    c.*,
    case
      when c.reste_du = 0 then 'payee'
      when c.reste_du < 0 then 'a_rembourser'
      when c.date_echeance < c.jour then 'en_retard'
      when c.encaisse > 0 then 'payee_en_partie'
      else 'a_payer'
    end as statut
  from calcul c
)
select
  s.facture_id, s.entreprise_id, s.numero, s.type_code, s.date_emission, s.date_echeance,
  s.client_id, s.client_nom, s.client_email, s.devise, s.ht, s.ttc, s.net_a_payer,
  s.encaisse, s.avoirs, s.reste_du, s.statut,
  case when s.statut = 'en_retard' then s.jour - s.date_echeance end as jours_retard
from etat s;

-- ---------------------------------------------------------------------------------------------
-- Le tableau de bord
-- ---------------------------------------------------------------------------------------------

-- La première version de `tableau_de_bord`, qui additionnait toutes les devises, n'est pas reprise :
-- la section 8 la remplaçait. Elle est créée là, dans sa forme définitive.

-- ---------------------------------------------------------------------------------------------
-- Les indicateurs du service
-- ---------------------------------------------------------------------------------------------

-- Spec § 2 : calculés en SQL sur la base, sans traceur. Pour le mois de la date donnée (Paris : les
-- bornes sont minuit, heure de Paris, du premier jour du mois et du suivant) :
--   - `comptes_crees` : les entreprises créées dans le mois ;
--   - `comptes_actifs` : celles qui ont émis au moins une facture dans le mois ;
--   - `factures_emises` : les factures émises dans le mois, avoirs compris ;
--   - `relances_envoyees` : les relances que le service d'envoi a acceptées (`etat = 'envoyee'`) ; une
--     relance refusée n'a rien envoyé.
-- « Émise » est `origine = 'emise'` : une facture importée (spec § 10) existait avant le compte, et la
-- reprise d'un historique ne mesure pas l'usage du Studio. L'instant est `emise_le`, celui du serveur.
--
-- `security definer` : la fonction lit toutes les entreprises, ce qu'aucun compte ne peut faire. Elle
-- n'est donc appelable que par `facturx_systeme` (privilèges plus bas), et son chemin de recherche est
-- vide.
create function public.indicateurs(mois date)
returns table (comptes_crees int, comptes_actifs int, factures_emises int, relances_envoyees int)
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
    (select count(*) from public.entreprises e, bornes b
      where e.cree_le >= b.debut and e.cree_le < b.fin)::int,
    (select count(distinct f.entreprise_id) from public.factures f, bornes b
      where f.origine = 'emise' and f.emise_le >= b.debut and f.emise_le < b.fin)::int,
    (select count(*) from public.factures f, bornes b
      where f.origine = 'emise' and f.emise_le >= b.debut and f.emise_le < b.fin)::int,
    (select count(*) from public.relances r, bornes b
      where r.etat = 'envoyee' and r.envoyee_le >= b.debut and r.envoyee_le < b.fin)::int
$corps$;

-- ---------------------------------------------------------------------------------------------
-- Privilèges
-- ---------------------------------------------------------------------------------------------

-- La vue se lit, elle ne s'écrit pas. `facturx_systeme` la lit aussi (relances, purge), comme
-- `service_role` le pouvait.
grant select on public.suivi_factures to facturx_utilisateur, facturx_systeme;

-- Les indicateurs ne sont pas ceux d'un compte : ni `public`, ni `facturx_utilisateur`.
revoke execute on function public.indicateurs(date) from public;
grant execute on function public.indicateurs(date) to facturx_systeme;

-- =============================================================================================
-- 4. Stockage (supabase/migrations/20261104000400_stockage.sql) : non repris
-- =============================================================================================

-- Les buckets `factures`, `fichiers` et `polices` et les règles de `storage.objects` appartenaient à
-- Supabase Storage. Les fichiers vont chez Scaleway (buckets `facturx-factures` et `facturx-fichiers`,
-- privés), et le serveur applique les mêmes règles avant toute lecture ou écriture : un compte ne
-- touche qu'au dossier `{entreprise_id}/` de ses entreprises, ne lit que ses PDF, et n'écrit que dans
-- `fichiers`. Les polices du Studio sont servies avec le site.

-- =============================================================================================
-- 6. Purge (supabase/migrations/20261104000600_purge.sql) : non reprise
-- =============================================================================================

-- La tâche `purger-chaque-nuit` de `pg_cron`, qui appelait l'Edge Function `purger` par `pg_net` avec
-- une adresse et un secret lus dans le Vault, est remplacée par une tâche planifiée de Coolify
-- (`node dist/purger.js`). La base ne réveille plus personne et ne garde aucun secret. La migration
-- ne définissait aucune fonction SQL : rien d'autre à reprendre.

-- =============================================================================================
-- 7. Dépôt pendant la suppression (supabase/migrations/20261104000700_fichiers_suppression.sql) :
--    non repris
-- =============================================================================================

-- La règle `fichiers_ajout` de `storage.objects`, qui refusait un dépôt dans `fichiers` quand la
-- suppression de l'entreprise du dossier était demandée, est appliquée par le serveur (spec § 8).

-- =============================================================================================
-- 8. Le tableau de bord par devise (supabase/migrations/20261104000800_tableau_par_devise.sql)
-- =============================================================================================

-- Le tableau de bord, une ligne par devise (spec § 8, décision de l'utilisateur) : il ne mélange jamais
-- les devises. La première version additionnait sans conversion une facture en USD et une facture en
-- EUR ; celle-ci rend, pour chaque devise présente, les cinq mêmes chiffres, sous les mêmes noms et dans
-- les mêmes types, précédés de la devise.

-- Pour chaque devise, en centimes, sur la période `[debut, fin]` (bornes incluses) :
--   - `facture_ht` : le HT des factures émises dans la période, moins celui des avoirs émis dans la
--     période, de cette devise ;
--   - `encaisse` : les paiements non annulés dont la date tombe dans la période, dans la devise de la
--     facture qu'ils règlent (un paiement n'a pas de devise à lui) ;
--   - `reste_a_encaisser`, `retard_montant`, `retard_nombre` : l'état à date, quelle que soit la
--     période, d'après la vue `suivi_factures` (donc à la date de Paris). Seul un reste dû positif est à
--     encaisser : une facture à rembourser n'en fait pas partie.
--
-- Une devise est présente quand elle a quelque chose à montrer : une facture ou un avoir émis dans la
-- période, un paiement dans la période, ou un reste dû positif aujourd'hui. Une devise dont tout est
-- réglé et rien n'est arrivé dans la période ne donne pas une ligne de zéros. Un compte sans rien de tout
-- cela n'a aucune ligne : c'est le Studio qui affiche alors des zéros, dans la devise du compte, qu'il
-- connaît et que la base ne connaît pas (le profil de l'entreprise). Dans une ligne, un chiffre sans
-- donnée vaut 0, jamais `null`. Les lignes sont rangées par code de devise.
--
-- `security invoker` (la valeur par défaut, écrite pour qu'on la lise) : la RLS de `factures`, de
-- `paiements` et de la vue s'applique, le compte ne compte que son entreprise. `search_path` est vide,
-- tous les noms sont qualifiés.
create function public.tableau_de_bord(debut date, fin date)
returns table (
  devise text,
  facture_ht bigint,
  encaisse bigint,
  reste_a_encaisser bigint,
  retard_montant bigint,
  retard_nombre int
)
language sql
stable
security invoker
set search_path = ''
as $corps$
  with emis as (
    select f.devise,
           sum(case when public.est_un_avoir(f.type_code) then -f.ht else f.ht end)::bigint as facture_ht
      from public.factures f
     where f.date_emission between debut and fin
     group by f.devise
  ),
  regle as (
    select f.devise, sum(p.montant)::bigint as encaisse
      from public.paiements p
      join public.factures f on f.entreprise_id = p.entreprise_id and f.id = p.facture_id
     where p.annule_le is null and p.date between debut and fin
     group by f.devise
  ),
  etat as (
    -- Une facture en retard a toujours un reste dû positif : le filtre les garde toutes.
    select s.devise,
           sum(s.reste_du)::bigint as reste_a_encaisser,
           coalesce(sum(s.reste_du) filter (where s.statut = 'en_retard'), 0)::bigint as retard_montant,
           (count(*) filter (where s.statut = 'en_retard'))::int as retard_nombre
      from public.suivi_factures s
     where s.reste_du > 0
     group by s.devise
  ),
  devises as (
    select e.devise from emis e
    union
    select c.devise from regle c
    union
    select x.devise from etat x
  )
  select d.devise,
         coalesce(e.facture_ht, 0)::bigint,
         coalesce(c.encaisse, 0)::bigint,
         coalesce(x.reste_a_encaisser, 0)::bigint,
         coalesce(x.retard_montant, 0)::bigint,
         coalesce(x.retard_nombre, 0)::int
    from devises d
    left join emis e on e.devise = d.devise
    left join regle c on c.devise = d.devise
    left join etat x on x.devise = d.devise
   order by d.devise
$corps$;

-- Réservé aux comptes : appelée par `facturx_systeme`, que la RLS ne borne pas, la fonction rendrait les
-- totaux de toutes les entreprises, et aucun appelant légitime n'en a besoin.
revoke execute on function public.tableau_de_bord(date, date) from public;
grant execute on function public.tableau_de_bord(date, date) to facturx_utilisateur;

-- =============================================================================================
-- 9. Un avoir dans la devise de sa facture (supabase/migrations/20261104000900_avoir_meme_devise.sql)
-- =============================================================================================

-- Un avoir est dans la devise de la facture qu'il corrige (Ruling 49).
--
-- La vue de suivi (section 3) et le contrôle des paiements (section 2) déduisent du reste dû d'une
-- facture le TTC des avoirs qui la citent (`facture_origine_id`), sans conversion : un avoir en USD qui
-- citerait une facture en EUR retrancherait des dollars d'un montant en euros, et le tableau de bord, qui
-- ne mélange jamais les devises (section 8), afficherait un reste faux. La base le refuse donc à
-- l'écriture, quel que soit l'écrivain : `emettre` le refuse avant (422 `AVOIR_DEVISE`), `importer` ne
-- rattache pas un tel avoir, et ce déclencheur vaut contre un défaut de leur code comme contre
-- `facturx_systeme`.
--
-- Seuls les avoirs (`public.est_un_avoir`, la seule liste de la base) sont visés : une facture
-- rectificative (384) cite la facture qu'elle corrige sans que rien ne s'en déduise. Une facture ne se
-- modifie pas (déclencheur `factures_figees`) : contrôler l'insertion suffit. La facture citée est
-- toujours de la même entreprise (clé étrangère composite de la section 1).
--
-- Droits de l'appelant : seuls `facturx_systeme` et le propriétaire écrivent dans `factures`, et tous
-- deux la lisent. Chemin de recherche vide, noms qualifiés.
create function public.controler_avoir() returns trigger
language plpgsql
set search_path = ''
as $corps$
begin
  if public.est_un_avoir(new.type_code) and exists (
    select 1 from public.factures o
     where o.entreprise_id = new.entreprise_id and o.id = new.facture_origine_id
       and o.devise <> new.devise
  ) then
    raise exception 'AVOIR_DEVISE';
  end if;
  return new;
end;
$corps$;

create trigger factures_avoir_devise
  before insert on public.factures
  for each row
  when (new.facture_origine_id is not null)
  execute function public.controler_avoir();

-- Une fonction de déclencheur ne s'appelle pas d'elle-même, mais on ne laisse aucun accès ouvert.
revoke execute on function public.controler_avoir() from public;
