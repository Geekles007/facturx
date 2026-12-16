-- La langue du compte (D76) : celle des courriels que le serveur lui envoie (confirmation,
-- réinitialisation, changement d'adresse). Le Studio la pose à l'inscription, au changement d'adresse,
-- et à l'ouverture quand elle a changé ; l'outil de migration la reprend de
-- `raw_user_meta_data ->> 'langue'` de Supabase.
--
-- `null` est un compte sans langue (repris de Supabase sans elle) : ses courriels partent en français,
-- comme `en` seul les met en anglais. Aucune valeur par défaut : la base ne prétend pas savoir ce que
-- le compte n'a pas dit.
--
-- Les droits sont ceux de la table : `facturx_systeme` seul la lit et l'écrit.
alter table public.utilisateurs
  add column langue text check (langue in ('fr', 'en'));
