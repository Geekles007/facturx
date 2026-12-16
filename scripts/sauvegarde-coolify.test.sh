#!/usr/bin/env bash
# Essai de bout en bout de scripts/sauvegarde-coolify.sh et restaurer-coolify.sh, sur la pile Compose
# (`docker compose up -d --wait` : Postgres 17 et MinIO), dans l'image de la production
# (serveur/sauvegarde.Dockerfile) :
#
#   pnpm sauvegarde:test
#
#   1. une base jetable (rôles, migrations en propriétaire) et trois buckets jetables dans MinIO ;
#      données : comptes, entreprises, factures, caractères difficiles ; PDF, PNG, TTF ;
#   2. la sauvegarde, avec une clé age jetable (créée dans un dossier temporaire, effacée à la fin) :
#      dépôt, manifeste, rien de secret dans le journal ; clé privée refusée comme destinataire ;
#   3. la rétention : une nuit en échec n'efface rien, une nuit réussie efface l'ancienne seulement ;
#   4. la base et les buckets sont vidés ; refus d'une cible non vide (bucket, puis base) ;
#   5. la restauration ; mêmes lignes (empreinte de chaque table), sauf les sessions et vérifications
#      de Better Auth, vidées ; mêmes fichiers (SHA-256), objets aux bons propriétaires, droits et RLS
#      en place ; une seconde restauration est refusée ;
#   6. un manifeste qui ment (un compte de trop) fait échouer la restauration, bruyamment ;
#      `--base-seule` ne touche pas aux buckets.
#
# Aucun secret : les mots de passe sont ceux de la pile locale, versionnés, sans valeur ailleurs.
set -euo pipefail

racine=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$racine"

IMAGE=facturx-sauvegarde:essai
BASE=facturx_sauvegarde_essai
BF=sauv-essai-factures
BI=sauv-essai-fichiers
BA=sauv-essai-archives
MDP=facturx
S3_CLE=facturx
S3_SECRET=facturx-local-secret
PG_HOTE="${FACTURX_TEST_PG:-localhost:54329}"

echec() {
  echo "ÉCHEC : $*" >&2
  exit 1
}
ok() { echo "ok  $*"; }

command -v docker >/dev/null || echec 'docker absent.'
[[ -n "$(docker compose ps -q postgres)" ]] || echec 'la pile ne tourne pas : docker compose up -d --wait'
reseau=$(docker inspect "$(docker compose ps -q postgres)" \
  -f '{{range $nom, $_ := .NetworkSettings.Networks}}{{$nom}}{{end}}')

tmp=$(mktemp -d "${TMPDIR:-/tmp}/sauvegarde-essai.XXXXXX")
chmod 755 "$tmp"
nettoyer() {
  set +e
  outil_sql postgres -c "drop database if exists $BASE with (force)" >/dev/null 2>&1
  for b in "$BF" "$BI" "$BA"; do rc purge "m:$b" >/dev/null 2>&1; done
  rm -rf "$tmp"
}
trap nettoyer EXIT

# Un conteneur jetable de l'image, sur le réseau de la pile, sous l'utilisateur courant (le dossier
# partagé est celui du poste) ; les arguments qui précèdent `--` sont ceux de `docker run`.
dans_image() {
  local docker_args=()
  while [[ "$1" != -- ]]; do
    docker_args+=("$1")
    shift
  done
  shift
  docker run --rm --network "$reseau" --user "$(id -u):$(id -g)" -e HOME=/tmp -e TMPDIR=/tmp \
    -v "$tmp:/essai" -v "$racine/serveur/sql:/sql:ro" ${docker_args[@]+"${docker_args[@]}"} "$IMAGE" "$@"
}
# psql en superutilisateur sur la base $1 ; le reste des arguments est celui de psql.
outil_sql() {
  local base="$1"
  shift
  dans_image -i -e PGPASSWORD=postgres -- psql -X -q -A -t -h postgres -U postgres -d "$base" \
    -v ON_ERROR_STOP=1 "$@"
}
# rclone sur MinIO (remote `m:`).
rc() {
  dans_image -e RCLONE_CONFIG=/tmp/rclone.conf -e RCLONE_CONFIG_M_TYPE=s3 -e RCLONE_CONFIG_M_PROVIDER=Other \
    -e RCLONE_CONFIG_M_FORCE_PATH_STYLE=true -e RCLONE_CONFIG_M_ENDPOINT=http://minio:9000 \
    -e RCLONE_CONFIG_M_ACCESS_KEY_ID="$S3_CLE" -e RCLONE_CONFIG_M_SECRET_ACCESS_KEY="$S3_SECRET" \
    -- rclone --quiet "$@"
}
URL_PROPRIETAIRE="postgres://facturx_proprietaire:$MDP@postgres:5432/$BASE"
env_sauvegarde=(
  -e "SAUVEGARDE_DB_URL=$URL_PROPRIETAIRE"
  -e S3_ENDPOINT=http://minio:9000 -e S3_REGION=auto -e "S3_CLE=$S3_CLE" -e "S3_SECRET=$S3_SECRET"
  -e "S3_BUCKET_FACTURES=$BF" -e "S3_BUCKET_FICHIERS=$BI"
  -e SAUVEGARDE_S3_ENDPOINT=http://minio:9000 -e "SAUVEGARDE_S3_BUCKET=$BA"
  -e "SAUVEGARDE_S3_CLE=$S3_CLE" -e "SAUVEGARDE_S3_SECRET=$S3_SECRET"
)
env_restauration=(
  -e "RESTAURATION_DB_URL=$URL_PROPRIETAIRE"
  -e RESTAURATION_S3_ENDPOINT=http://minio:9000 -e RESTAURATION_S3_REGION=auto
  -e "RESTAURATION_S3_CLE=$S3_CLE" -e "RESTAURATION_S3_SECRET=$S3_SECRET"
  -e "RESTAURATION_BUCKET_FACTURES=$BF" -e "RESTAURATION_BUCKET_FICHIERS=$BI"
)

# --- 0. L'image, la clé jetable.
echo 'essai : image'
docker build -q -f serveur/sauvegarde.Dockerfile -t "$IMAGE" . >/dev/null || echec "l'image ne se construit pas."
dans_image -- age-keygen -o /essai/cle.txt 2>/dev/null
CLE_PRIVEE="$(grep '^AGE-SECRET-KEY-' "$tmp/cle.txt")"
PUBLIQUE=$(dans_image -- age-keygen -y /essai/cle.txt)

# --- 1. Une base jetable et trois buckets jetables, avec des données.
creer_base_vide() {
  outil_sql postgres -c "drop database if exists $BASE with (force)" -c "create database $BASE"
  outil_sql "$BASE" -v mot_de_passe_proprietaire="$MDP" -v mot_de_passe_serveur="$MDP" -f /sql/roles.sql
}
creer_base_vide
DATABASE_URL_PROPRIETAIRE="postgres://facturx_proprietaire:$MDP@$PG_HOTE/$BASE" \
  pnpm --silent serveur:migrer >/dev/null
for b in "$BF" "$BI" "$BA"; do
  rc purge "m:$b" >/dev/null 2>&1 || true
  rc mkdir "m:$b"
done

outil_sql "$BASE" <<'SQL'
insert into public.utilisateurs (email, email_verifie, cgu_version, nom)
values ('a@exemple.fr', true, '2026-11', E'Zoé "Éloïse"\tTab\\barre'),
       ('b@exemple.fr', true, '2026-11', 'Bruno'),
       ('c@exemple.fr', false, '2026-11', '');
insert into public.clients (id, entreprise_id, party, nom, email)
select 'c-1', m.entreprise_id, '{"nom":"Société Étoile"}', E'Société Étoile\n(ligne 2)', null
  from public.membres m join public.utilisateurs u on u.id = m.user_id where u.email = 'a@exemple.fr';
insert into public.factures (id, entreprise_id, numero, type_code, date_emission, client_nom, devise,
    ht, ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version, origine, emise_par)
select f.id, f.entreprise_id, 'F-' || f.n, '380', date '2026-12-01', 'Client ' || f.n, 'EUR',
       1000 * f.n, 1200 * f.n, 1200 * f.n, '{"n":1}', '{}', '{}',
       f.entreprise_id || '/' || f.id || '.pdf', '1.0.0', 'emise', f.user_id
  from (select gen_random_uuid() as id, m.entreprise_id, m.user_id, n
          from public.membres m join public.utilisateurs u on u.id = m.user_id,
               generate_series(1, 3) n
         where u.email in ('a@exemple.fr', 'b@exemple.fr')) f;
-- Une session et une vérification : sauvegardées, mais vidées à la restauration.
insert into public.sessions (utilisateur_id, jeton, expire_le, adresse_ip)
select id, 'jeton-essai', now() + interval '1 day', '203.0.113.9'
  from public.utilisateurs where email = 'a@exemple.fr';
insert into public.verifications (identifiant, valeur, expire_le)
select 'reset-password:essai', id::text, now() + interval '1 hour'
  from public.utilisateurs where email = 'a@exemple.fr';
SQL
mkdir -p "$tmp/graine/factures" "$tmp/graine/fichiers"
while IFS='|' read -r entreprise facture; do
  mkdir -p "$tmp/graine/factures/$entreprise" "$tmp/graine/fichiers/$entreprise"
  { printf '%%PDF-1.7\n'; head -c 20000 /dev/urandom; } >"$tmp/graine/factures/$entreprise/$facture.pdf"
  { printf '\x89PNG\r\n\x1a\n'; head -c 3000 /dev/urandom; } >"$tmp/graine/fichiers/$entreprise/logo.png"
  { printf '\x00\x01\x00\x00'; head -c 4000 /dev/urandom; } >"$tmp/graine/fichiers/$entreprise/police.ttf"
done < <(outil_sql "$BASE" -c "select entreprise_id || '|' || id from public.factures")
rc copy /essai/graine/factures "m:$BF"
rc copy /essai/graine/fichiers "m:$BI"
rm -rf "$tmp/graine"

# Empreinte de chaque table (lignes triées, texte) et SHA-256 de chaque fichier de chaque bucket.
empreintes_base() {
  local table
  for table in $(outil_sql "$BASE" -c "select tablename from pg_tables where schemaname = 'public' order by 1"); do
    outil_sql "$BASE" -c "select '$table', count(*), md5(coalesce(string_agg(x::text, '|' order by x::text), ''))
      from public.$table x" | tr '|' ' '
  done
}
empreintes_fichiers() {
  local b
  for b in "$BF" "$BI"; do
    rc hashsum sha256 --download "m:$b" | sort -k2
  done
}
avant_base=$(empreintes_base)
avant_fichiers=$(empreintes_fichiers)
grep -qE '^sessions 1 ' <<<"$avant_base" && grep -qE '^verifications 1 ' <<<"$avant_base" ||
  echec 'graine : une session et une vérification attendues.'
# Après une restauration, les sessions et vérifications sont vides (restaurer-coolify.sh les vide :
# elles rouvriraient des sessions fermées depuis la sauvegarde) ; md5 de la chaîne vide.
attendu_base=$(sed -E 's/^(sessions|verifications) .*/\1 0 d41d8cd98f00b204e9800998ecf8427e/' <<<"$avant_base")
[[ $(wc -l <<<"$avant_fichiers") -eq 10 ]] || echec "graine : 10 fichiers attendus, $(wc -l <<<"$avant_fichiers") trouvés."
ok "graine : $(wc -l <<<"$avant_base" | tr -d ' ') tables, 10 fichiers"

# --- 2. La sauvegarde.
sortie=$(dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" -- sauvegarde-coolify.sh 2>&1) ||
  { echo "$sortie"; echec 'la sauvegarde a échoué.'; }
sed 's/^/    /' <<<"$sortie"
for secret in "$S3_SECRET" "$CLE_PRIVEE" "$MDP@"; do
  ! grep -qF -- "$secret" <<<"$sortie" || echec 'le journal de la sauvegarde contient un secret.'
done
grep -q 'déposée et vérifiée' <<<"$sortie" || echec 'dépôt non confirmé.'
liste=$(rc lsjson "m:$BA/coolify" --files-only)
[[ $(jq length <<<"$liste") -eq 1 ]] || echec "une archive attendue dans le bucket, $(jq length <<<"$liste")."
ok "sauvegarde déposée : $(jq -r '.[0].Name' <<<"$liste")"

rc copyto "m:$BA/coolify/$(jq -r '.[0].Name' <<<"$liste")" /essai/archive.tar.age
[[ "$(head -c 21 "$tmp/archive.tar.age")" == age-encryption.org/v1 ]] || echec "l'archive n'est pas chiffrée."
! grep -q 'PDF-1.7' "$tmp/archive.tar.age" || echec "du clair dans l'archive."
dans_image -- sh -c 'age -d -i /essai/cle.txt /essai/archive.tar.age | tar -xOf - manifeste.json' >"$tmp/manifeste.json"
jq -e '
  .version == 1 and (.migrations | length) >= 2
  and .comptes.utilisateurs == 3 and .comptes.entreprises == 3 and .comptes.factures == 6
  and .lignes["public.migrations"] == (.migrations | length)
  and .buckets.factures.objets == 6 and .buckets.fichiers.objets == 4
  and .buckets.factures.octets > 0 and .buckets.fichiers.octets > 0' "$tmp/manifeste.json" >/dev/null ||
  echec "manifeste inattendu : $(cat "$tmp/manifeste.json")"
ok 'manifeste : comptes, migrations, lignes par table, objets et octets par bucket'

# Une clé privée comme destinataire est refusée, sans être répétée.
if sortie=$(dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$CLE_PRIVEE" -- sauvegarde-coolify.sh 2>&1); then
  echec 'une clé privée a été acceptée comme destinataire.'
fi
! grep -qF -- "$CLE_PRIVEE" <<<"$sortie" || echec 'la clé privée est répétée dans le journal.'
ok 'clé privée refusée comme destinataire'

# Sans point d'accès du bucket des sauvegardes, rien ne part : aucune valeur par défaut (chez R2, il
# contient l'ID du compte).
if sortie=$(dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" -e SAUVEGARDE_S3_ENDPOINT= \
  -- sauvegarde-coolify.sh 2>&1); then
  echec 'une sauvegarde sans SAUVEGARDE_S3_ENDPOINT a réussi.'
fi
grep -q 'SAUVEGARDE_S3_ENDPOINT' <<<"$sortie" || echec "SAUVEGARDE_S3_ENDPOINT absent non nommé : $sortie"
ok 'point d accès des sauvegardes requis'

# --- 3. La rétention : `SAUVEGARDE_RETENTION_JOURS=-1` avec `SAUVEGARDE_SANS_PLANCHER=1` rend « ancienne »
# toute archive d'aujourd'hui ; ce sont les garde-fous qui l'empêchent de tout effacer.
retention=(-e SAUVEGARDE_RETENTION_JOURS=-1 -e SAUVEGARDE_SANS_PLANCHER=1)
nb_archives() { rc lsjson "m:$BA/coolify" --files-only | jq '[.[] | select(.Name | startswith("facturx-coolify-"))] | length'; }
# Le plancher de 7 jours : refusé sans l'option d'essai, avant toute lecture.
if dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" -e SAUVEGARDE_RETENTION_JOURS=3 \
  -- sauvegarde-coolify.sh >/dev/null 2>&1; then
  echec 'une rétention de 3 jours a été acceptée.'
fi
# Une nuit en échec (base injoignable, puis dépôt refusé) n'efface rien.
if dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" "${retention[@]}" \
  -e "SAUVEGARDE_DB_URL=postgres://facturx_proprietaire:mauvais@postgres:5432/$BASE" \
  -- sauvegarde-coolify.sh >/dev/null 2>&1; then
  echec 'la sauvegarde avec un mauvais mot de passe a réussi.'
fi
if dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" "${retention[@]}" \
  -e SAUVEGARDE_S3_SECRET=faux -- sauvegarde-coolify.sh >/dev/null 2>&1; then
  echec 'le dépôt avec une mauvaise clé a réussi.'
fi
[[ $(nb_archives) -eq 1 ]] || echec 'une nuit en échec a touché aux archives.'
ok 'plancher de 7 jours ; nuit en échec : aucune archive effacée'
# Horloge en retard : une archive « du futur » est déjà là ; la nuit réussit, rien n'est effacé.
echo x >"$tmp/x"
rc copyto /essai/x "m:$BA/coolify/facturx-coolify-2099-01-01T000000Z.tar.age"
sortie=$(dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" "${retention[@]}" \
  -- sauvegarde-coolify.sh 2>&1) || { echo "$sortie"; echec 'la sauvegarde a échoué (archive du futur).'; }
grep -q 'Rétention non appliquée' <<<"$sortie" || echec "horloge en retard non détectée : $sortie"
[[ $(nb_archives) -eq 3 ]] || echec "horloge en retard : 3 archives attendues, $(nb_archives)."
rc deletefile "m:$BA/coolify/facturx-coolify-2099-01-01T000000Z.tar.age"
ok 'horloge en retard : rétention suspendue, rien effacé'
# Seize archives anciennes, un nom étranger et une archive sous un autre préfixe : sur 19 archives, 14
# survivent (les plus récentes), les deux leurres aussi.
mkdir -p "$tmp/fausses"
for i in $(seq -w 1 16); do echo x >"$tmp/fausses/facturx-coolify-2020-01-${i}T000000Z.tar.age"; done
rc copy /essai/fausses "m:$BA/coolify"
echo x >"$tmp/notes.txt"
rc copyto /essai/notes.txt "m:$BA/coolify/notes.txt"
rc copyto /essai/x "m:$BA/autre/facturx-coolify-2020-01-01T000000Z.tar.age"
sortie=$(dans_image "${env_sauvegarde[@]}" -e "AGE_RECIPIENT=$PUBLIQUE" "${retention[@]}" \
  -- sauvegarde-coolify.sh 2>&1) || { echo "$sortie"; echec 'la sauvegarde a échoué (rétention).'; }
[[ $(nb_archives) -eq 14 ]] || echec "rétention : 14 archives attendues, $(nb_archives)."
rc lsjson "m:$BA/coolify" --files-only | jq -e 'any(.[]; .Name == "notes.txt")' >/dev/null ||
  echec 'le leurre notes.txt a été effacé.'
rc lsjson "m:$BA/autre" --files-only | jq -e 'length == 1' >/dev/null || echec "le leurre d'un autre préfixe a été effacé."
liste=$(rc lsjson "m:$BA/coolify" --files-only)
! jq -e 'any(.[]; .Name == "facturx-coolify-2020-01-01T000000Z.tar.age")' <<<"$liste" >/dev/null ||
  echec 'la plus ancienne archive survit.'
archive=$(jq -r '[.[] | .Name | select(startswith("facturx-coolify-") and (startswith("facturx-coolify-2020") | not))] | sort | last' <<<"$liste")
[[ -n "$archive" && "$archive" != null ]] || echec 'la dernière archive réelle est absente.'
ok "rétention : 14 archives sur 19, leurres intacts ; la plus récente ($archive) gardée"
rc copyto "m:$BA/coolify/$archive" /essai/archive.tar.age


# --- 4. On vide tout. Deux refus d'une cible non vide, rien d'écrit.
rc delete "m:$BF"
rc delete "m:$BI"
creer_base_vide
echo 'x' >"$tmp/intrus.txt"
rc copyto /essai/intrus.txt "m:$BF/intrus.txt"
if sortie=$(dans_image "${env_restauration[@]}" -- restaurer-coolify.sh /essai/archive.tar.age --cle /essai/cle.txt 2>&1); then
  echec 'restauration acceptée dans un bucket non vide.'
fi
grep -q "n'est pas vide" <<<"$sortie" || echec "refus du bucket non motivé : $sortie"
[[ $(outil_sql "$BASE" -c "select count(*) from pg_tables where schemaname = 'public'") == 0 ]] ||
  echec 'le refus a laissé des tables.'
rc deletefile "m:$BF/intrus.txt"
ok 'bucket non vide : refus, base intacte'

# --- 5. La restauration, dans la base vide (rôles joués, aucune migration) et les buckets vides.
sortie=$(dans_image "${env_restauration[@]}" -- restaurer-coolify.sh /essai/archive.tar.age --cle /essai/cle.txt 2>&1) ||
  { echo "$sortie"; echec 'la restauration a échoué.'; }
sed 's/^/    /' <<<"$sortie"
grep -q 'SUSPENDRE la tâche planifiée « purge »' <<<"$sortie" || echec 'le rappel de la purge manque.'
apres_base=$(empreintes_base)
[[ "$apres_base" == "$attendu_base" ]] || {
  diff <(echo "$attendu_base") <(echo "$apres_base") || true
  echec 'les tables restaurées diffèrent de celles sauvegardées (sessions et vérifications vidées).'
}
[[ "$(empreintes_fichiers)" == "$avant_fichiers" ]] || echec 'les fichiers restaurés diffèrent des sauvegardés.'
ok 'mêmes lignes (empreinte de chaque table), sessions et vérifications vidées ; mêmes fichiers (SHA-256)'

# Propriétaires et droits : tout à facturx_proprietaire, les droits des rôles et la RLS en place.
autres=$(outil_sql "$BASE" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'S', 'v') and pg_get_userbyid(c.relowner) <> 'facturx_proprietaire'")
[[ "$autres" == 0 ]] || echec "$autres objet(s) public n'appartiennent pas à facturx_proprietaire."
[[ "$(outil_sql "$BASE" -c "select pg_get_userbyid(nspowner) from pg_namespace where nspname = 'public'")" == facturx_proprietaire ]] ||
  echec 'le schéma public a changé de propriétaire.'
droits=$(outil_sql "$BASE" -c "select has_table_privilege('facturx_systeme', 'public.factures', 'select')
  and has_table_privilege('facturx_utilisateur', 'public.clients', 'insert')
  and not has_table_privilege('facturx_utilisateur', 'public.factures', 'insert')
  and (select relrowsecurity from pg_class where oid = 'public.factures'::regclass)")
[[ "$droits" == t ]] || echec 'droits ou RLS différents après restauration.'
# La RLS joue : un compte ne voit que ses factures (3 sur 6), par la connexion du serveur.
compte=$(outil_sql "$BASE" -c "select id from public.utilisateurs where email = 'a@exemple.fr'")
vues=$(dans_image -i -e PGPASSWORD="$MDP" -- psql -X -q -A -t -h postgres -U facturx_serveur -d "$BASE" \
  -v ON_ERROR_STOP=1 <<SQL | tail -n 1
begin;
set local role facturx_utilisateur;
select set_config('facturx.utilisateur', '$compte', true);
select count(*) from public.factures;
commit;
SQL
)
[[ "$vues" == 3 ]] || echec "RLS : 3 factures attendues pour le compte, $vues vues."
ok 'propriétaires, droits et RLS restaurés'

# Une seconde restauration est refusée : la base n'est plus vide.
if sortie=$(dans_image "${env_restauration[@]}" -- restaurer-coolify.sh /essai/archive.tar.age --cle /essai/cle.txt 2>&1); then
  echec 'restauration acceptée dans une base non vide.'
fi
grep -q 'a déjà des tables' <<<"$sortie" || echec "refus de la base non motivé : $sortie"
ok 'base non vide : refus'

# --- 6. Un manifeste qui ment fait échouer la restauration. On le truque dans une archive refaite.
dans_image -- sh -c 'cd /tmp && mkdir t && age -d -i /essai/cle.txt /essai/archive.tar.age | tar -xf - -C t &&
  jq ".lignes[\"public.utilisateurs\"] += 1" t/manifeste.json >t/m && mv t/m t/manifeste.json &&
  tar -C t -cf - manifeste.json base.dump stockage | age -r "$(age-keygen -y /essai/cle.txt)" -o /essai/menteuse.tar.age'
rc delete "m:$BF"
rc delete "m:$BI"
creer_base_vide
if sortie=$(dans_image "${env_restauration[@]}" -- restaurer-coolify.sh /essai/menteuse.tar.age --cle /essai/cle.txt 2>&1); then
  echec 'un manifeste qui ment a été accepté.'
fi
grep -q 'public.utilisateurs : 4 lignes sauvegardées, 3 restaurées' <<<"$sortie" || echec "écart non dit : $sortie"
grep -q '1 écart(s) avec le manifeste' <<<"$sortie" || echec "écart non conclu : $sortie"
ok 'manifeste qui ment : échec, écart dit'

# --- --base-seule : la base seule, buckets laissés tels quels (ici, pleins : ils auraient été refusés).
creer_base_vide
rc delete "m:$BF"
rc delete "m:$BI"
echo 'x' >"$tmp/intrus.txt"
rc copyto /essai/intrus.txt "m:$BF/intrus.txt"
sortie=$(dans_image -e "RESTAURATION_DB_URL=$URL_PROPRIETAIRE" -- restaurer-coolify.sh /essai/archive.tar.age \
  --cle /essai/cle.txt --base-seule 2>&1) || { echo "$sortie"; echec '--base-seule a échoué.'; }
[[ "$(empreintes_base)" == "$attendu_base" ]] || echec '--base-seule : tables différentes (sessions et vérifications vidées ?).'
[[ $(rc lsjson "m:$BF" --files-only | jq length) -eq 1 ]] || echec '--base-seule a touché au bucket.'
ok '--base-seule : base restaurée, buckets intacts'

# --- Un contenu d'archive inconnu échoue AVANT toute écriture : base restée vide, buckets vides.
dans_image -- sh -c 'cd /tmp && rm -rf u && mkdir u && age -d -i /essai/cle.txt /essai/archive.tar.age | tar -xf - -C u &&
  mkdir -p u/stockage/fichiers/zzz && head -c 100 /dev/urandom >u/stockage/fichiers/zzz/ancien.bin &&
  tar -C u -cf - manifeste.json base.dump stockage | age -r "$(age-keygen -y /essai/cle.txt)" -o /essai/inconnu.tar.age'
creer_base_vide
rc delete "m:$BF"
rc delete "m:$BI"
if sortie=$(dans_image "${env_restauration[@]}" -- restaurer-coolify.sh /essai/inconnu.tar.age --cle /essai/cle.txt 2>&1); then
  echec 'une archive au fichier inconnu a été restaurée.'
fi
grep -q 'ancien.bin n.est ni PNG' <<<"$sortie" || echec "fichier inconnu non nommé : $sortie"
grep -q "rien n'a été écrit" <<<"$sortie" || echec "échec non marqué « rien d'écrit » : $sortie"
[[ $(outil_sql "$BASE" -c "select count(*) from pg_tables where schemaname = 'public'") == 0 ]] ||
  echec 'un fichier inconnu a laissé la base restaurée.'
[[ $(rc size --json "m:$BF" | jq .count) -eq 0 && $(rc size --json "m:$BI" | jq .count) -eq 0 ]] ||
  echec 'un fichier inconnu a laissé des objets.'
ok 'fichier inconnu dans l archive : échec nommé avant toute écriture'

# --- Reprise : la base est restaurée, les buckets vides ; --buckets-seuls ne demande ni ne touche la base.
dans_image -e "RESTAURATION_DB_URL=$URL_PROPRIETAIRE" -- restaurer-coolify.sh /essai/archive.tar.age \
  --cle /essai/cle.txt --base-seule >/dev/null
sortie=$(dans_image -e RESTAURATION_S3_ENDPOINT=http://minio:9000 -e RESTAURATION_S3_REGION=auto \
  -e "RESTAURATION_S3_CLE=$S3_CLE" -e "RESTAURATION_S3_SECRET=$S3_SECRET" \
  -e "RESTAURATION_BUCKET_FACTURES=$BF" -e "RESTAURATION_BUCKET_FICHIERS=$BI" \
  -- restaurer-coolify.sh /essai/archive.tar.age --cle /essai/cle.txt --buckets-seuls 2>&1) ||
  { echo "$sortie"; echec '--buckets-seuls a échoué.'; }
[[ "$(empreintes_fichiers)" == "$avant_fichiers" ]] || echec '--buckets-seuls : fichiers différents.'
[[ "$(empreintes_base)" == "$attendu_base" ]] || echec '--buckets-seuls a touché à la base.'
if dans_image -e RESTAURATION_S3_ENDPOINT=http://minio:9000 -e RESTAURATION_S3_REGION=auto \
  -e "RESTAURATION_S3_CLE=$S3_CLE" -e "RESTAURATION_S3_SECRET=$S3_SECRET" \
  -e "RESTAURATION_BUCKET_FACTURES=$BF" -e "RESTAURATION_BUCKET_FICHIERS=$BI" \
  -- restaurer-coolify.sh /essai/archive.tar.age --cle /essai/cle.txt --buckets-seuls >/dev/null 2>&1; then
  echec '--buckets-seuls a écrasé des buckets pleins.'
fi
ok '--buckets-seuls : fichiers restaurés conformes, base intacte, buckets pleins refusés'

echo 'essai : tout est conforme.'
