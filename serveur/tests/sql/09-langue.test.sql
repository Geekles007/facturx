-- La langue du compte (0003_langue.sql) : facultative, `fr` ou `en` seulement, lue et écrite par le
-- système seul, comme le reste de `utilisateurs`.
begin;
select plan(12);

select tests.creer_utilisateur('a@test') as a \gset

select has_column('public', 'utilisateurs', 'langue', 'utilisateurs.langue existe');
select col_type_is('public', 'utilisateurs', 'langue', 'text', '… en texte');
select col_is_null('public', 'utilisateurs', 'langue', '… facultative (un compte repris sans langue)');
select col_hasnt_default('public', 'utilisateurs', 'langue', '… sans valeur par défaut');
select ok(has_column_privilege('facturx_systeme', 'public.utilisateurs', 'langue', 'SELECT'),
  'facturx_systeme lit la langue');
select ok(has_column_privilege('facturx_systeme', 'public.utilisateurs', 'langue', 'UPDATE'),
  'facturx_systeme écrit la langue');
select ok(not has_column_privilege('facturx_utilisateur', 'public.utilisateurs', 'langue', 'SELECT'),
  'facturx_utilisateur ne la lit pas');
select ok(not has_column_privilege('facturx_utilisateur', 'public.utilisateurs', 'langue', 'UPDATE'),
  'facturx_utilisateur ne l''écrit pas');
select ok(not has_column_privilege('facturx_utilisateur', 'public.utilisateurs', 'langue', 'INSERT'),
  'facturx_utilisateur ne l''insère pas');
select is((select langue from utilisateurs where id = :'a'), null, 'un compte créé sans langue n''en a pas');

select lives_ok(
  format($$ update utilisateurs set langue = 'en' where id = %L $$, :'a'),
  'fr ou en : acceptée');
select throws_ok(
  format($$ update utilisateurs set langue = 'de' where id = %L $$, :'a'),
  '23514', null, 'une autre valeur : refusée par la contrainte');

select * from finish();
rollback;
