-- Les rôles de la base (spec § 7), à jouer une fois par un superutilisateur, sur la base de
-- l'application, avant la première migration :
--
--   psql -d facturx -v ON_ERROR_STOP=1 -f serveur/sql/roles.sql
--   \password facturx_proprietaire
--   \password facturx_serveur
--
-- Ce n'est pas une migration : les rôles appartiennent à la grappe, pas à la base, et les créer
-- demande `CREATEROLE` (et `BYPASSRLS` pour `facturx_systeme`), que `facturx_proprietaire` n'a pas.
-- Le fichier se rejoue sans dommage : il crée ce qui manque et remet chaque attribut à sa valeur.
--
-- Les mots de passe ne sont jamais écrits ici. En production, `\password` de psql les demande sans
-- les afficher et n'envoie au serveur que leur empreinte SCRAM : ni la ligne de commande, ni les
-- journaux, ni `pg_stat_activity` ne les voient (docs/compte.md, § 6.1). En local, la pile et les
-- tests passent le mot de passe `facturx`, sans valeur ailleurs, par les variables psql
-- `mot_de_passe_proprietaire` et `mot_de_passe_serveur` ; une variable absente laisse le mot de passe
-- du rôle tel qu'il est.
--
--   - `facturx_proprietaire` : se connecte pour `pnpm serveur:migrer` ; possède le schéma `public`,
--     les tables, les fonctions `security definer` et les tables de Better Auth ;
--   - `facturx_utilisateur` : sans connexion ; les routes de données le prennent par
--     `set local role`, sous la RLS ;
--   - `facturx_systeme` : sans connexion, `BYPASSRLS` ; lit et écrit les tables, ne change pas le
--     schéma (émission, import, relances, purge, sessions, Better Auth) ;
--   - `facturx_serveur` : la connexion du serveur. Membre des deux précédents, sans hériter de leurs
--     droits (`inherit false`) : seul, il ne lit rien, et chaque transaction choisit son rôle par
--     `set local role`. Il ne peut pas devenir `facturx_proprietaire`.

do $roles$
begin
  if not exists (select 1 from pg_roles where rolname = 'facturx_proprietaire') then
    create role facturx_proprietaire;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'facturx_utilisateur') then
    create role facturx_utilisateur;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'facturx_systeme') then
    create role facturx_systeme;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'facturx_serveur') then
    create role facturx_serveur;
  end if;
end
$roles$;

alter role facturx_proprietaire
  login nosuperuser nocreatedb nocreaterole noreplication nobypassrls inherit;
alter role facturx_utilisateur
  nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls inherit;
alter role facturx_systeme
  nologin nosuperuser nocreatedb nocreaterole noreplication bypassrls inherit;
alter role facturx_serveur
  login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;

-- Postgres 16 et plus : `set true` permet `set role`, `inherit false` ne prête aucun droit sans lui.
grant facturx_utilisateur to facturx_serveur with inherit false, set true;
grant facturx_systeme to facturx_serveur with inherit false, set true;

\if :{?mot_de_passe_proprietaire}
alter role facturx_proprietaire password :'mot_de_passe_proprietaire';
\endif
\if :{?mot_de_passe_serveur}
alter role facturx_serveur password :'mot_de_passe_serveur';
\endif

-- Le schéma `public` de cette base appartient au propriétaire de l'application, qui y crée tout et
-- y accorde les droits (0001_socle.sql). Personne d'autre n'y crée rien.
alter schema public owner to facturx_proprietaire;
revoke create on schema public from public;
