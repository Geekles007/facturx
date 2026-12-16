#!/usr/bin/env bash
# Sauvegarde chiffrée du compte sur Coolify (spec de sortie de Supabase, § 11) : la base Postgres 17 et
# les deux buckets R2, en une archive chiffrée par `age`, déposée dans un bucket de sauvegarde.
# Lancée chaque nuit à 2 h 23 par une tâche planifiée de Coolify, dans le conteneur de
# serveur/sauvegarde.Dockerfile (docs/compte.md, § 9). Remplace scripts/sauvegarde.sh, qui sauvegarde
# encore Supabase jusqu'à la bascule.
#
#   sauvegarde-coolify.sh                  dépose l'archive chez Cloudflare R2 et applique la rétention
#   sauvegarde-coolify.sh --dossier <d>    écrit l'archive, chiffrée de même, dans le dossier <d> (essai)
#
# 1. La base : `pg_dump --format=custom` entière (schéma, données, droits), sans les propriétaires :
#    la restauration rend tout à `facturx_proprietaire`. La connexion est celle du rôle
#    `facturx_proprietaire`, qui possède toutes les tables et n'est soumis à la RLS sur aucune (aucune
#    table n'est en `force row level security`) : il lit toutes les lignes sans être superutilisateur.
#    Aucun autre rôle ne convient : `facturx_systeme` n'a aucun droit sur le schéma, `facturx_serveur`
#    ne lit rien seul.
# 2. Les buckets `S3_BUCKET_FACTURES` et `S3_BUCKET_FICHIERS`, copiés ; tout objet listé doit être arrivé.
# 3. Le manifeste (manifeste.json) : date, versions, migrations de `public.migrations`, lignes de chaque
#    table (relues dans le dump lui-même), objets et octets de chaque bucket.
# 4. Une archive tar (manifeste.json, base.dump, stockage/), chiffrée pour `AGE_RECIPIENT` : la clé
#    privée n'est ni sur ce serveur ni dans le dépôt, et ce script ne peut pas relire ce qu'il écrit.
# 5. Le dépôt dans SAUVEGARDE_S3_BUCKET, sous `coolify/`, vérifié par sa taille ; puis la rétention : les
#    archives de plus de 12 semaines sont effacées, et seulement après ce dépôt vérifié. Une nuit en
#    échec n'efface rien. Garde-fous contre une horloge détraquée : les 14 archives les plus récentes
#    (par leur nom, daté) ne sont jamais effacées, quel que soit leur âge ; si le nom de ce soir est
#    antérieur à celui de la plus récente déjà là, la rétention n'a pas lieu (avertissement) ; la durée
#    ne descend pas sous 7 jours. Un effacement qui échoue (verrouillage d'objets) est un avertissement :
#    le dépôt a réussi, la sauvegarde aussi.
#
# Variables (Coolify, application de sauvegarde ; les secrets en « secret » ; docs/compte.md § 9) :
#   SAUVEGARDE_DB_URL     URL Postgres du rôle facturx_proprietaire (le même que DATABASE_URL_PROPRIETAIRE)
#   S3_ENDPOINT, S3_REGION, S3_CLE, S3_SECRET, S3_BUCKET_FACTURES, S3_BUCKET_FICHIERS
#                         ceux du serveur (de préférence une clé en lecture seule de ces deux buckets)
#   SAUVEGARDE_S3_ENDPOINT, SAUVEGARDE_S3_BUCKET, SAUVEGARDE_S3_CLE, SAUVEGARDE_S3_SECRET
#                         le bucket des sauvegardes (sans --dossier) ; le point d'accès n'a pas de valeur
#                         par défaut : chez R2, il contient l'ID du compte
#                         (https://<id-compte>.eu.r2.cloudflarestorage.com, juridiction UE)
#   AGE_RECIPIENT         la ou les clés publiques age (age1…), séparées par des espaces
# Facultatives : SAUVEGARDE_S3_REGION (auto, la région de R2), SAUVEGARDE_RETENTION_JOURS (84, 7 au moins), PG_DUMP, PSQL, PG_RESTORE (chemins des outils).
# SAUVEGARDE_SANS_PLANCHER=1 (essais seulement) lève le plancher de 7 jours.
# L'URL de la base est décomposée en variables PG* : le mot de passe n'est dans aucune ligne de commande.
#
# Échoue bruyamment à la première étape qui échoue. Ce qui est en clair (le dump, les fichiers) ne vit
# que dans un dossier temporaire privé, effacé dès l'archive chiffrée et en toute sortie. Le journal ne
# dit ni secret, ni contenu, ni nombre de comptes ou de factures : le dépôt est public, ses journaux
# aussi.
set -euo pipefail
umask 077

readonly SAUVEGARDE_S3_REGION="${SAUVEGARDE_S3_REGION:-auto}"
# Le dossier des archives dans le bucket (distinct de `facturx/`, celui de scripts/sauvegarde.sh), et
# leur durée de vie : 12 semaines.
readonly PREFIXE='coolify/'
readonly RETENTION_JOURS="${SAUVEGARDE_RETENTION_JOURS:-84}"
readonly PG_DUMP="${PG_DUMP:-pg_dump}"
readonly PG_RESTORE="${PG_RESTORE:-pg_restore}"
readonly PSQL="${PSQL:-psql}"

echec() {
  echo "sauvegarde : $*" >&2
  exit 1
}

dossier=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dossier)
      [[ $# -ge 2 ]] || echec '--dossier attend un chemin.'
      dossier="$2"
      shift 2
      ;;
    *) echec "argument inconnu : $1" ;;
  esac
done
[[ "$RETENTION_JOURS" =~ ^-?[0-9]+$ ]] || echec 'SAUVEGARDE_RETENTION_JOURS : un nombre entier de jours.'
[[ "$RETENTION_JOURS" -ge 7 || -n "${SAUVEGARDE_SANS_PLANCHER:-}" ]] ||
  echec 'SAUVEGARDE_RETENTION_JOURS : 7 jours au moins.'
# Les restes d'un passage tué (SIGKILL) : les dossiers de plus d'un jour sont effacés.
find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'sauvegarde.*' -mtime +0 \
  -exec rm -rf {} + 2>/dev/null || true

# --- Ce qu'il faut avant de commencer : rien n'est lu ni écrit si quelque chose manque.
manquants=()
for outil in "$PG_DUMP" "$PG_RESTORE" "$PSQL" rclone age jq tar; do
  command -v "$outil" >/dev/null 2>&1 || manquants+=("$outil")
done
[[ ${#manquants[@]} -eq 0 ]] || echec "outils absents : ${manquants[*]}."

requises=(SAUVEGARDE_DB_URL S3_ENDPOINT S3_REGION S3_CLE S3_SECRET S3_BUCKET_FACTURES
  S3_BUCKET_FICHIERS AGE_RECIPIENT)
[[ -n "$dossier" ]] || requises+=(SAUVEGARDE_S3_ENDPOINT SAUVEGARDE_S3_BUCKET SAUVEGARDE_S3_CLE
  SAUVEGARDE_S3_SECRET)
manquants=()
for nom in "${requises[@]}"; do
  [[ -n "${!nom:-}" ]] || manquants+=("$nom")
done
[[ ${#manquants[@]} -eq 0 ]] || echec "variables absentes ou vides : ${manquants[*]}."

# Les destinataires de l'archive : des clés publiques. Une clé privée collée là par erreur serait
# dans les variables de Coolify ; on refuse sans la répéter.
destinataires=()
read -r -a cles <<<"$(tr ',\n' '  ' <<<"$AGE_RECIPIENT")"
for destinataire in ${cles[@]+"${cles[@]}"}; do
  case "$destinataire" in
    AGE-SECRET-KEY-*)
      echec 'AGE_RECIPIENT contient une clé PRIVÉE age : n’y mettre que la clé publique (age1…).'
      ;;
    age1*) destinataires+=(-r "$destinataire") ;;
    *) echec 'AGE_RECIPIENT : une clé publique age (age1…) attendue.' ;;
  esac
done
[[ ${#destinataires[@]} -gt 0 ]] || echec 'AGE_RECIPIENT : aucune clé publique.'

# L'URL de la base en variables PG* (hôte, port, rôle, mot de passe décodé, base, sslmode).
re='^postgres(ql)?://([^:@/]+)(:([^@]*))?@([^:/?]+)(:([0-9]+))?/([^?]+)(\?(.*))?$'
[[ "$SAUVEGARDE_DB_URL" =~ $re ]] || echec 'SAUVEGARDE_DB_URL : postgres://rôle:mot-de-passe@hôte:port/base attendu.'
export PGUSER="${BASH_REMATCH[2]}" PGHOST="${BASH_REMATCH[5]}" PGPORT="${BASH_REMATCH[7]:-5432}"
export PGDATABASE="${BASH_REMATCH[8]}"
mdp="${BASH_REMATCH[4]}"
mdp="${mdp//\\/\\\\}"
PGPASSWORD=$(printf '%b' "${mdp//%/\\x}")
export PGPASSWORD
[[ "${BASH_REMATCH[10]}" =~ sslmode=([a-z-]+) ]] && export PGSSLMODE="${BASH_REMATCH[1]}"
unset SAUVEGARDE_DB_URL mdp

travail=$(mktemp -d "${TMPDIR:-/tmp}/sauvegarde.XXXXXX")
trap 'rm -rf "$travail"' EXIT
clair="$travail/clair"
mkdir -p "$clair/stockage"

# --- rclone, réglé par l'environnement seul : deux « remotes » S3 en adresses de chemin (MinIO, et
# Cloudflare R2 aussi bien), les clés de chacun, aucun fichier de configuration, aucun contrôle ni création de
# bucket (une clé restreinte à un bucket ne peut ni l'un ni l'autre).
: >"$travail/rclone.conf"
export RCLONE_CONFIG="$travail/rclone.conf"
export RCLONE_S3_NO_CHECK_BUCKET=true
export RCLONE_CONFIG_SOURCE_TYPE=s3 RCLONE_CONFIG_SOURCE_PROVIDER=Other
export RCLONE_CONFIG_SOURCE_FORCE_PATH_STYLE=true
export RCLONE_CONFIG_SOURCE_ENDPOINT="$S3_ENDPOINT" RCLONE_CONFIG_SOURCE_REGION="$S3_REGION"
export RCLONE_CONFIG_SOURCE_ACCESS_KEY_ID="$S3_CLE" RCLONE_CONFIG_SOURCE_SECRET_ACCESS_KEY="$S3_SECRET"
if [[ -z "$dossier" ]]; then
  export RCLONE_CONFIG_DEPOT_TYPE=s3 RCLONE_CONFIG_DEPOT_PROVIDER=Other
  export RCLONE_CONFIG_DEPOT_FORCE_PATH_STYLE=true
  export RCLONE_CONFIG_DEPOT_ENDPOINT="$SAUVEGARDE_S3_ENDPOINT"
  export RCLONE_CONFIG_DEPOT_REGION="$SAUVEGARDE_S3_REGION"
  export RCLONE_CONFIG_DEPOT_ACCESS_KEY_ID="$SAUVEGARDE_S3_CLE"
  export RCLONE_CONFIG_DEPOT_SECRET_ACCESS_KEY="$SAUVEGARDE_S3_SECRET"
fi

# --- 1. La base, en un fichier au format custom (compressé, restaurable table par table).
echo "sauvegarde : base ($("$PG_DUMP" --version))"
"$PG_DUMP" --format=custom --no-owner --file="$clair/base.dump"

# Les lignes de chaque table, comptées dans le dump lui-même (entre `COPY … FROM stdin;` et `\.`) : le
# manifeste les donne, la restauration les recompte.
lignes=$("$PG_RESTORE" --data-only --file=- "$clair/base.dump" | awk '
  /^COPY .* FROM stdin;$/ { table = $2; n = 0; next }
  table != "" && $0 == "\\." { print table, n; table = ""; next }
  table != "" { n++ }
')
for table in public.utilisateurs public.entreprises public.factures public.migrations; do
  grep -q "^$table " <<<"$lignes" || echec "le dump n'a pas la table $table : sauvegarde abandonnée."
done

# Les migrations appliquées : la restauration compare celles qu'elle retrouve.
migrations=$("$PSQL" -X -A -t -v ON_ERROR_STOP=1 \
  -c 'select nom from public.migrations order by nom')
[[ -n "$migrations" ]] || echec 'aucune migration lue dans public.migrations.'

# --- 2. Les buckets. On compte avant de copier : tout objet compté doit être arrivé (un objet déposé
# entre les deux peut s'ajouter, jamais en manquer). Le manifeste donne ce qui est dans l'archive.
objets='{}'
# Le manifeste et l'archive nomment les buckets par leur rôle (`factures`, `fichiers`), non par leur nom
# chez R2 : on peut restaurer vers d'autres buckets.
for role in factures fichiers; do
  variable="S3_BUCKET_${role^^}"
  bucket="${!variable}"
  echo "sauvegarde : bucket $role"
  attendus=$(rclone size --json "source:$bucket" | jq -er '.count') ||
    echec "bucket $role : taille illisible."
  mkdir -p "$clair/stockage/$role"
  rclone copy "source:$bucket" "$clair/stockage/$role" --quiet ||
    echec "bucket $role : copie impossible."
  recus=$(rclone size --json "$clair/stockage/$role")
  [[ "$(jq -r '.count' <<<"$recus")" -ge "$attendus" ]] ||
    echec "bucket $role : $attendus objets comptés, moins reçus. Sauvegarde abandonnée."
  objets=$(jq -c --arg b "$role" --argjson r "$recus" \
    '. + {($b): {objets: $r.count, octets: $r.bytes}}' <<<"$objets")
done

# --- Le manifeste, dans l'archive : de quoi vérifier une restauration sans rien deviner.
jq -n \
  --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg pg_dump "$("$PG_DUMP" --version)" \
  --arg migrations "$migrations" \
  --arg lignes "$lignes" \
  --argjson buckets "$objets" '
  ($lignes | split("\n") | map(select(length > 0) | split(" ") | {(.[0]): (.[1] | tonumber)}) | add) as $l
  | {
      version: 1,
      date: $date,
      pg_dump: $pg_dump,
      migrations: ($migrations | split("\n") | map(select(length > 0))),
      comptes: {utilisateurs: $l["public.utilisateurs"], entreprises: $l["public.entreprises"],
                factures: $l["public.factures"]},
      lignes: $l,
      buckets: $buckets
    }' >"$clair/manifeste.json"

# --- 3. L'archive chiffrée ; le clair est effacé aussitôt.
nom="facturx-coolify-$(date -u +%Y-%m-%dT%H%M%SZ).tar.age"
archive="$travail/$nom"
tar -C "$clair" -cf - manifeste.json base.dump stockage | age "${destinataires[@]}" -o "$archive"
rm -rf "$clair"
[[ "$(head -c 21 "$archive")" == 'age-encryption.org/v1' ]] || echec "l'archive n'est pas chiffrée par age."
taille=$(wc -c <"$archive" | tr -d ' ')
[[ "$taille" -gt 0 ]] || echec "l'archive est vide."

# --- 4. Le dépôt et la rétention.
if [[ -n "$dossier" ]]; then
  mkdir -p "$dossier"
  mv "$archive" "$dossier/$nom"
  echo "sauvegarde : $nom ($taille octets) écrite dans $dossier"
  exit 0
fi

rclone copyto "$archive" "depot:$SAUVEGARDE_S3_BUCKET/$PREFIXE$nom" --quiet ||
  echec 'dépôt impossible. Rétention non appliquée.'
liste=$(rclone lsjson "depot:$SAUVEGARDE_S3_BUCKET/$PREFIXE" --files-only) ||
  echec 'dépôt : liste impossible. Rétention non appliquée.'
depose=$(jq -r --arg nom "$nom" '[.[] | select(.Name == $nom) | .Size][0] // "absente"' <<<"$liste")
[[ "$depose" == "$taille" ]] ||
  echec "dépôt : $taille octets envoyés, $depose dans le bucket. Rétention non appliquée."
echo "sauvegarde : $PREFIXE$nom ($taille octets) déposée et vérifiée"

# La rétention. Trois garde-fous, parce que la date vient de l'horloge de ce conteneur : (1) les 14
# archives les plus récentes par leur NOM (daté, donc ordonné) ne sont jamais effacées, quel que soit
# leur âge ; (2) si le nom de ce soir est antérieur à celui d'une archive déjà là, l'horloge a reculé ou
# l'archive est étrangère : rien n'est effacé ; (3) seules les archives de plus de RETENTION_JOURS le
# sont. Un effacement qui échoue (verrouillage d'objets) n'est qu'un avertissement.
avertir() { echo "sauvegarde : AVERTISSEMENT : $*" >&2; }
noms=$(jq -r '[.[] | .Name | select(test("^facturx-coolify-[0-9TZ-]+\\.tar\\.age$"))] | sort | .[]' <<<"$liste")
plus_recente=$(grep -v -x -F "$nom" <<<"$noms" | tail -n 1 || true)
if [[ -n "$plus_recente" && "$nom" < "$plus_recente" ]]; then
  avertir "le nom de cette archive précède $plus_recente : horloge en retard ? Rétention non appliquée."
  exit 0
fi
s=$(($(date -u +%s) - RETENTION_JOURS * 86400))
limite=$(date -u -d "@$s" +%F 2>/dev/null || date -u -r "$s" +%F)
gardees=$(tail -n 14 <<<"$noms")
anciennes=$(jq -r --arg limite "$limite" --arg nom "$nom" --arg gardees "$gardees" '
  ($gardees | split("\n")) as $g
  | .[] | select((.Name | test("^facturx-coolify-[0-9TZ-]+\\.tar\\.age$")) and .Name != $nom
                 and ([.Name] | inside($g) | not) and .ModTime[0:10] < $limite) | .Name' <<<"$liste")
effacees=0
while IFS= read -r ancienne; do
  [[ -n "$ancienne" ]] || continue
  if rclone deletefile "depot:$SAUVEGARDE_S3_BUCKET/$PREFIXE$ancienne" --quiet; then
    effacees=$((effacees + 1))
  else
    avertir "effacement impossible d'une archive antérieure au $limite (verrouillage d'objets ?) ; la sauvegarde du jour est déposée."
  fi
done <<<"$anciennes"
echo "sauvegarde : rétention de $RETENTION_JOURS jours (14 archives au moins gardées), $effacees archive(s) antérieure(s) au $limite effacée(s)"
