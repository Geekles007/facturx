-- Les rôles de la base (serveur/sql/roles.sql et les droits de 0001_socle.sql, spec § 7) : ce que
-- chacun peut, et surtout ce qu'il ne peut pas.
--
-- `set role` se juge sur l'utilisateur de la session, ici le superutilisateur de pg_prove, qui peut
-- tout : les essais de `facturx_serveur` passent donc par `set local session authorization`, qui fait
-- de lui l'utilisateur de la session le temps de l'essai.
-- Comme dans 01 : psql n'interpole pas `:a` dans une chaîne `$$ … $$`, d'où `format($$ … %L … $$, :'a')`.
begin;
select plan(30);

select tests.creer_utilisateur('a@test') as a \gset
select tests.creer_utilisateur('b@test') as b \gset
select entreprise_id as entreprise_a from membres where user_id = :'a' \gset

-- ---------------------------------------------------------------------------------------------
-- mes_entreprises() sans facturx.utilisateur
-- ---------------------------------------------------------------------------------------------
-- La connexion de ce test n'a encore jamais posé le réglage : `current_setting(…, true)` rend null.
select is(current_setting('facturx.utilisateur', true), null, 'facturx.utilisateur n''est pas posé');
set local role facturx_utilisateur;
select is_empty($$ select * from mes_entreprises() $$, 'sans facturx.utilisateur : mes_entreprises() est vide');
select is((select count(*)::int from entreprises), 0, '… et aucune entreprise n''est lisible');
reset role;

-- ---------------------------------------------------------------------------------------------
-- Attributs
-- ---------------------------------------------------------------------------------------------
select results_eq(
  $$ select rolname::text collate "default", rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolinherit
       from pg_roles where rolname like 'facturx\_%' order by rolname $$,
  $$ values ('facturx_proprietaire', true, false, false, false, false, true),
            ('facturx_serveur', true, false, false, false, false, false),
            ('facturx_systeme', false, false, false, false, true, true),
            ('facturx_utilisateur', false, false, false, false, false, true) $$,
  'les quatre rôles : connexion, BYPASSRLS pour le système seul, aucun superutilisateur');
select results_eq(
  $$ select b.rolname::text collate "default", m.inherit_option, m.set_option
       from pg_auth_members m
       join pg_roles r on r.oid = m.member
       join pg_roles b on b.oid = m.roleid
      where r.rolname = 'facturx_serveur' order by b.rolname $$,
  $$ values ('facturx_systeme', false, true), ('facturx_utilisateur', false, true) $$,
  'facturx_serveur : membre des deux rôles, sans hériter de leurs droits');
select is(
  (select nspowner::regrole::text from pg_namespace where nspname = 'public'),
  'facturx_proprietaire',
  'le schéma public appartient au propriétaire');
select is(
  (select count(*)::int from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v')
      and c.relowner <> 'facturx_proprietaire'::regrole),
  0,
  'toutes les tables et vues de public appartiennent au propriétaire');

-- ---------------------------------------------------------------------------------------------
-- facturx_serveur : choisit son rôle, ne devient jamais propriétaire
-- ---------------------------------------------------------------------------------------------
set local session authorization facturx_serveur;
select throws_ok($$ select 1 from public.utilisateurs $$, '42501', null, 'facturx_serveur seul : utilisateurs illisibles');
select throws_ok($$ set local role facturx_proprietaire $$, '42501', null, 'facturx_serveur ne devient pas propriétaire');
select lives_ok($$ set local role facturx_utilisateur $$, 'facturx_serveur devient facturx_utilisateur');
select is(current_user::text, 'facturx_utilisateur', '… et l''est');
select lives_ok($$ set local role facturx_systeme $$, 'facturx_serveur devient facturx_systeme');
select is(current_user::text, 'facturx_systeme', '… et l''est');
reset session authorization;

-- ---------------------------------------------------------------------------------------------
-- facturx_utilisateur : rien des tables de Better Auth
-- ---------------------------------------------------------------------------------------------
select tests.agir_comme(:'a');
select throws_ok($$ select 1 from utilisateurs $$, '42501', null, 'facturx_utilisateur : utilisateurs illisibles');
select throws_ok($$ select 1 from comptes_auth $$, '42501', null, 'facturx_utilisateur : comptes_auth illisibles');
select throws_ok($$ select 1 from sessions $$, '42501', null, 'facturx_utilisateur : sessions illisibles');
select throws_ok($$ select 1 from verifications $$, '42501', null, 'facturx_utilisateur : verifications illisibles');
select throws_ok($$ select 1 from limites_debit $$, '42501', null, 'facturx_utilisateur : limites_debit illisibles');
select throws_ok($$ select 1 from entreprises_purgees $$, '42501', null, 'facturx_utilisateur : entreprises_purgees illisible');
reset role;
select is(
  (select has_any_column_privilege('facturx_utilisateur', 'public.entreprises_purgees', 'select, insert, update, references')
       or has_table_privilege('facturx_utilisateur', 'public.entreprises_purgees', 'delete, truncate, trigger')),
  false,
  'facturx_utilisateur : aucun droit sur entreprises_purgees');
select is(
  (select count(*)::int
     from (values ('utilisateurs'), ('comptes_auth'), ('sessions'), ('verifications'), ('limites_debit')) t(n)
    where has_any_column_privilege('facturx_utilisateur', 'public.' || t.n, 'select, insert, update, references')
       or has_table_privilege('facturx_utilisateur', 'public.' || t.n, 'delete, truncate, trigger')),
  0,
  'facturx_utilisateur : aucun droit sur les tables de Better Auth');

-- ---------------------------------------------------------------------------------------------
-- facturx_systeme : lit et écrit tout, ne change pas le schéma
-- ---------------------------------------------------------------------------------------------
select set_config('facturx.utilisateur', '', true);
set local role facturx_systeme;
select is((select count(*)::int from entreprises), 2, 'facturx_systeme : toutes les entreprises, hors RLS');
select lives_ok(
  format($$ insert into sessions (id, utilisateur_id, jeton, expire_le) values (gen_random_uuid(), %L, 'jeton-de-test', now() + interval '1 day') $$, :'a'),
  'facturx_systeme écrit une session');
select is(
  (select count(*)::int from sessions s join utilisateurs u on u.id = s.utilisateur_id where u.email = 'a@test'),
  1,
  'facturx_systeme lit les sessions et les utilisateurs');
select throws_ok($$ create table public.intruse (id int) $$, '42501', null, 'facturx_systeme : pas de create table');
select throws_ok($$ alter table public.factures add column intruse int $$, '42501', null, 'facturx_systeme : pas d''alter table');
select throws_ok($$ drop table public.clients $$, '42501', null, 'facturx_systeme : pas de drop table');
reset role;

-- ---------------------------------------------------------------------------------------------
-- mes_entreprises() avec un réglage vidé
-- ---------------------------------------------------------------------------------------------
-- Une transaction qui a posé `facturx.utilisateur` puis l'a vidé le laisse à '' : aucun compte.
select set_config('facturx.utilisateur', '', true);
set local role facturx_utilisateur;
select is_empty($$ select * from mes_entreprises() $$, 'facturx.utilisateur vide : mes_entreprises() est vide');
select is((select count(*)::int from entreprises), 0, '… et aucune entreprise n''est lisible');
reset role;
select tests.agir_comme(:'a');
select results_eq(
  $$ select * from mes_entreprises() $$,
  format($$ values (%L::uuid) $$, :'entreprise_a'),
  'avec facturx.utilisateur : l''entreprise du compte');
reset role;

select * from finish();
rollback;
