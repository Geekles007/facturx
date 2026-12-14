-- La tâche de nuit. Porté de supabase/tests/05-purge.test.sql, dont les 17 assertions portaient
-- toutes sur `pg_cron`, `pg_net` et le Vault : la tâche `purger-chaque-nuit`, sa planification, sa
-- commande et la requête qu'elle met en file. Elles sont retirées au portage avec la migration
-- 20261104000600_purge.sql, que 0001_socle.sql ne reprend pas : la purge est désormais une tâche planifiée
-- de Coolify (`node dist/purger.js`, spec § 9), et la base ne réveille plus personne.
-- Ce qui reste à vérifier ici, c'est que rien de cette mécanique ne subsiste dans la base.
begin;
select plan(3);

select ok(
  not exists (select 1 from pg_extension where extname in ('pg_cron', 'pg_net')),
  'ni pg_cron ni pg_net : la base ne planifie et n''appelle plus rien');
select ok(
  not exists (select 1 from pg_namespace where nspname in ('cron', 'net', 'vault')),
  'ni cron, ni net, ni vault');
-- Aucun secret à garder dans la base : l'adresse et le secret de la purge ne la concernent plus.
select ok(
  not exists (select 1 from pg_proc where proname ~ 'purger' and pronamespace = 'public'::regnamespace),
  'aucune fonction de réveil de la purge dans public');

select * from finish();
rollback;
