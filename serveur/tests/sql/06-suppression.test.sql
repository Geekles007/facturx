-- Dépôt dans `fichiers` pendant le délai de grâce d'une suppression de compte. Porté de
-- supabase/tests/06-suppression.test.sql, dont les 9 assertions essayaient toutes la règle
-- `fichiers_ajout` de `storage.objects` (migration 20261104000700_fichiers_suppression.sql). Elles sont
-- retirées au portage avec `storage.*`, que 0001_socle.sql ne reprend pas : les fichiers vont chez
-- Cloudflare R2 par S3, et le serveur applique cette règle lui-même (refus de dépôt quand la suppression de
-- l'entreprise est demandée, lecture et suppression permises), avec ses propres tests.
--
-- Ce que la règle du serveur lit dans la base reste vérifié ici : sous la RLS, un compte voit
-- `suppression_demandee_le` de son entreprise, et de la sienne seulement.
begin;
select plan(4);

select tests.creer_utilisateur('a@test') as a \gset
select tests.creer_utilisateur('b@test') as b \gset
select entreprise_id as entreprise_a from membres where user_id = :'a' \gset
select entreprise_id as entreprise_b from membres where user_id = :'b' \gset

select ok(
  not exists (select 1 from pg_namespace where nspname = 'storage'),
  'pas de schéma storage : les règles des fichiers sont au serveur');

update public.entreprises set suppression_demandee_le = now() where id = :'entreprise_a';
select tests.agir_comme(:'a');
select ok(
  (select suppression_demandee_le is not null from entreprises where id = :'entreprise_a'),
  'A voit que la suppression de son entreprise est demandée');
reset role;

select tests.agir_comme(:'b');
select results_eq(
  $$ select suppression_demandee_le from entreprises $$,
  $$ values (null::timestamptz) $$,
  'B voit son entreprise, sans demande');
select is_empty(
  format($$ select 1 from entreprises where id = %L $$, :'entreprise_a'),
  'B ne voit rien de la demande de A');
reset role;

select * from finish();
rollback;
