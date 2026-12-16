-- Les aides des tests pgTAP de serveur/tests/sql/, chargées par `pnpm serveur:test:sql` après les
-- migrations, par le superutilisateur, sur la base de test seulement. Ce n'est pas une migration :
-- rien de ce fichier n'existe en production.

-- pgTAP et les extensions des tests (pgrowlocks, 02) dans `extensions`, comme chez Supabase : les
-- assertions s'appellent sans préfixe, y compris sous `facturx_utilisateur`, qui doit donc voir le
-- schéma. Le chemin de recherche de la base vaut pour les connexions suivantes, celles de pg_prove.
create schema if not exists extensions;
create extension if not exists pgtap with schema extensions;
grant usage on schema extensions to facturx_utilisateur, facturx_systeme, facturx_serveur;
do $aide$
begin
  execute format('alter database %I set search_path = "$user", public, extensions', current_database());
end
$aide$;

-- Le schéma `tests` n'est ouvert à aucun rôle de l'application : un test l'appelle avant de prendre
-- un rôle, ou après `reset role`.
create schema if not exists tests;

-- Crée un utilisateur à l'adresse confirmée, qui a accepté les CGU `2026-11` : le déclencheur de
-- l'inscription lui crée alors son entreprise, son membre et sa numérotation.
create or replace function tests.creer_utilisateur(email text) returns uuid
language sql
as $$
  insert into public.utilisateurs (id, email, email_verifie, cgu_version)
  values (gen_random_uuid(), email, true, '2026-11')
  returning id
$$;

-- Les requêtes suivantes, jusqu'à `reset role` ou la fin de la transaction, passent par le rôle
-- `facturx_utilisateur` pour le compte `uid`, comme une route de données du serveur : la RLS
-- s'applique, `mes_entreprises()` lit `facturx.utilisateur`. Le réglage reste posé après
-- `reset role` : un test qui écrit ensuite « sans compte » le vide (`set_config(…, '', true)`).
-- Pas de `security definer` : `set role` n'y est pas permis.
create or replace function tests.agir_comme(uid uuid) returns void
language plpgsql
as $$
begin
  perform set_config('facturx.utilisateur', uid::text, true);
  set local role facturx_utilisateur;
end;
$$;
