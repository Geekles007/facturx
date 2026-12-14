-- Les entreprises purgées (spec § 12) : la pierre tombale que la purge de nuit pose, dans la transaction
-- qui supprime l'entreprise, pour retrouver ses fichiers si leur effacement échoue après la validation.
-- Le balayage des fichiers n'efface qu'un dossier dont l'identifiant est ici, jamais un dossier que la
-- base « ne connaît pas » : une base vide, mauvaise ou restaurée d'une vieille sauvegarde ne doit pas
-- pouvoir vider les buckets. La ligne est supprimée quand les deux dossiers sont confirmés vides.
--
-- Aucun droit pour `facturx_utilisateur` : seul le serveur, en `facturx_systeme`, la lit et l'écrit.
create table public.entreprises_purgees (
  id uuid primary key,
  purgee_le timestamptz not null default now()
);

alter table public.entreprises_purgees enable row level security;

grant select, insert, delete on public.entreprises_purgees to facturx_systeme;
