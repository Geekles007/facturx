-- L'API par clé (0004_api.sql) : clés, factures de l'API, compteurs de validations, limites.
-- Les clés se lisent sans leur empreinte ; tout le reste de l'écriture passe par `facturx_systeme`.
-- Comme dans 01 : psql n'interpole pas `:a` dans une chaîne `$$ … $$`, d'où `format($$ … %L … $$, :'a')`.
begin;
select plan(33);

select tests.creer_utilisateur('a@test') as a \gset
select tests.creer_utilisateur('b@test') as b \gset
select entreprise_id as entreprise_a from membres where user_id = :'a' \gset
select entreprise_id as entreprise_b from membres where user_id = :'b' \gset

select has_table('public', 'cles_api', 'cles_api existe');
select has_table('public', 'compteurs_validations', 'compteurs_validations existe');
select has_table('public', 'limites_api', 'limites_api existe');
select col_type_is('public', 'cles_api', 'empreinte', 'bytea', 'cles_api.empreinte est un bytea');

-- Une clé par entreprise, posée comme le fera le serveur (`facturx_systeme`).
set local role facturx_systeme;
insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
values (:'entreprise_a', 'Compta', 'live', 'fx_live_abcd', '\x01', :'a'),
       (:'entreprise_b', 'Autre', 'test', 'fx_test_efgh', '\x02', :'b');
reset role;

select throws_ok(
  format($$ insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
            values (%L, 'x', 'live', 'fx_live_abcd', '\x01', %L) $$, :'entreprise_a', :'a'),
  '23505', null, 'deux clés ne partagent pas leur empreinte');
select throws_ok(
  format($$ insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
            values (%L, 'x', 'prod', 'fx_live_abcd', '\x03', %L) $$, :'entreprise_a', :'a'),
  '23514', null, 'le mode est live ou test');
select throws_ok(
  format($$ insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
            values (%L, 'x', 'live', 'fx_live_ab', '\x03', %L) $$, :'entreprise_a', :'a'),
  '23514', null, 'le préfixe a 12 caractères');
select throws_ok(
  format($$ insert into cles_api (entreprise_id, nom, mode, prefixe, empreinte, cree_par)
            values (%L, '', 'live', 'fx_live_abcd', '\x03', %L) $$, :'entreprise_a', :'a'),
  '23514', null, 'le nom n''est pas vide');

-- Droits et RLS de facturx_utilisateur
select ok(has_column_privilege('facturx_utilisateur', 'public.cles_api', 'prefixe', 'SELECT'),
  'facturx_utilisateur lit le préfixe');
select ok(not has_column_privilege('facturx_utilisateur', 'public.cles_api', 'empreinte', 'SELECT'),
  'facturx_utilisateur ne lit pas l''empreinte');

select tests.agir_comme(:'a');
select is((select count(*)::int from cles_api), 1, 'un compte lit les clés de son entreprise');
select is((select nom from cles_api), 'Compta', '… et seulement les siennes');
select is_empty(format($$ select 1 from cles_api where entreprise_id = %L $$, :'entreprise_b'),
  'rien d''une autre entreprise');
select throws_ok($$ select empreinte from cles_api $$, '42501', null,
  'lire l''empreinte est refusé');
reset role;

select ok(not has_table_privilege('facturx_utilisateur', 'public.cles_api', 'INSERT')
      and not has_table_privilege('facturx_utilisateur', 'public.cles_api', 'UPDATE'),
  'facturx_utilisateur n''écrit pas cles_api');
select ok(not has_table_privilege('facturx_utilisateur', 'public.compteurs_validations', 'INSERT')
      and not has_table_privilege('facturx_utilisateur', 'public.compteurs_validations', 'UPDATE'),
  'facturx_utilisateur n''écrit pas compteurs_validations');
select ok(not has_table_privilege('facturx_utilisateur', 'public.limites_api', 'INSERT')
      and not has_table_privilege('facturx_utilisateur', 'public.limites_api', 'UPDATE')
      and not has_table_privilege('facturx_utilisateur', 'public.limites_api', 'SELECT'),
  'facturx_utilisateur n''a rien sur limites_api');

-- Compteurs de validations
set local role facturx_systeme;
insert into compteurs_validations (entreprise_id, periode_debut, nombre)
values (:'entreprise_a', '2026-12-01', 7);
reset role;
select tests.agir_comme(:'a');
select is((select nombre from compteurs_validations), 7, 'un compte lit ses compteurs de validations');
reset role;
select tests.agir_comme(:'b');
select is((select count(*)::int from compteurs_validations), 0, '… pas ceux d''une autre entreprise');
reset role;
select throws_ok(
  format($$ insert into compteurs_validations values (%L, '2026-11-01', -1) $$, :'entreprise_a'),
  '23514', null, 'un compteur n''est pas négatif');
select throws_ok(
  $$ insert into limites_api values ((select id from cles_api where prefixe = 'fx_live_abcd'),
       'minute', now(), -1) $$,
  '23514', null, 'une fenêtre de débit ne compte pas sous zéro');

-- Le rapprochement par SIREN (`api/clients.ts`) compare le SIREN sans ses blancs : l'index porte
-- cette expression.
select ok(
  (select pg_get_indexdef('public.clients_siren_idx'::regclass))
    like '%regexp_replace((party ->> ''siren''::text), ''[[:space:]]''::text, ''''::text, ''g''::text)%',
  'clients_siren_idx porte le SIREN sans ses blancs');

-- Factures de l'API
create function pg_temp.facture(ent uuid, num text, orig text, idem text, cle uuid default null)
returns void language sql as $$
  insert into factures (entreprise_id, numero, type_code, date_emission, client_nom, devise, ht, ttc,
    net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version, origine, emise_par,
    cle_idempotence, cle_api_id)
  values (ent, num, '380', '2026-12-10', 'Client', 'EUR', 100, 120, 120, '{}', '{}', '{}',
    'x.pdf', '1.0.0', orig, ent, idem, cle)
$$;

select lives_ok(
  format($$ select pg_temp.facture(%L, 'F-1', 'api', 'idem-1', (select id from cles_api where prefixe = 'fx_live_abcd')) $$,
    :'entreprise_a'),
  'une facture origine = api s''insère');
select throws_ok(format($$ select pg_temp.facture(%L, 'F-2', 'autre', null) $$, :'entreprise_a'),
  '23514', null, 'une autre origine est refusée');
select lives_ok(format($$ select pg_temp.facture(%L, 'F-3', 'emise', null) $$, :'entreprise_a'),
  'emise reste admise');
select throws_ok(format($$ select pg_temp.facture(%L, 'F-4', 'api', 'idem-1') $$, :'entreprise_a'),
  '23505', null, 'même cle_idempotence, même entreprise : refusée');
select lives_ok(format($$ select pg_temp.facture(%L, 'F-5', 'api', 'idem-1') $$, :'entreprise_b'),
  '… une autre entreprise peut la reprendre');
select throws_ok(format($$ select pg_temp.facture(%L, 'F-6', 'api', '') $$, :'entreprise_a'),
  '23514', null, 'cle_idempotence : 1 à 255 caractères');

-- indicateurs_api : en `facturx_systeme`, sur le mois courant (Paris). Les deux factures `api` ci-dessus
-- y comptent, pas la facture `emise` ; les 7 validations de décembre aussi ; une clé sur deux est
-- révoquée avant le calcul.
set local role facturx_systeme;
update cles_api set revoquee_le = now() where prefixe = 'fx_test_efgh';
select is((select factures_api from indicateurs_api(
    (date_trunc('month', now() at time zone 'Europe/Paris'))::date)), 2::bigint,
  'indicateurs_api : factures_api compte les factures origine = api du mois');
select is((select validations from indicateurs_api('2026-12-01')), 7::bigint,
  '… validations somme les compteurs du mois');
select is((select validations from indicateurs_api('2026-11-01')), 0::bigint,
  '… et rien pour un mois sans compteur');
select is((select cles_actives from indicateurs_api('2026-12-01')), 1::bigint,
  '… cles_actives ignore les clés révoquées');
reset role;

select tests.agir_comme(:'a');
select throws_ok($$ select * from indicateurs_api('2026-12-01') $$, '42501', null,
  'indicateurs_api est refusée à facturx_utilisateur');
reset role;

select * from finish();
rollback;
