#!/usr/bin/env bash
# Restaure une archive de scripts/sauvegarde-coolify.sh dans une base Postgres 17 et des buckets
# VIDES. Le pas à pas est dans docs/compte.md (« Restaurer une sauvegarde de Coolify »).
#
#   restaurer-coolify.sh <archive.tar.age> --cle <clé privée age>
#   restaurer-coolify.sh <archive.tar.age> --cle <clé privée age> --base-seule
#   restaurer-coolify.sh <archive.tar.age> --cle <clé privée age> --buckets-seuls
#
# La cible est désignée par des variables RESTAURATION_* : jamais celles du serveur ou de la
# sauvegarde, pour ne rien restaurer par accident là où l'on ne l'a pas dit.
#   RESTAURATION_DB_URL                URL de la base vide, EN TANT QUE `facturx_proprietaire`
#   RESTAURATION_S3_ENDPOINT, RESTAURATION_S3_REGION, RESTAURATION_S3_CLE, RESTAURATION_S3_SECRET
#   RESTAURATION_BUCKET_FACTURES, RESTAURATION_BUCKET_FICHIERS
# (PG_RESTORE et PSQL : chemins des outils, facultatifs.) L'URL de la base est décomposée en variables
# PG* : le mot de passe n'apparaît dans la ligne de commande d'aucun processus.
#
# 1. Déchiffre et ouvre l'archive dans un dossier temporaire privé, effacé en toute sortie.
# 2. Vérifie TOUT avant d'écrire quoi que ce soit : le contenu de l'archive (chaque fichier, son type
#    reconnu à ses premiers octets, aucun fichier vide, objets et octets égaux au manifeste), puis la
#    cible : connexion en `facturx_proprietaire`, rôles de l'application présents (serveur/sql/roles.sql),
#    base sans table ni fonction, buckets vides. Un contenu ou une cible qui ne convient pas : échec, rien
#    d'écrit.
# 3. `pg_restore --no-owner --single-transaction` : tout appartient au rôle connecté, donc à
#    `facturx_proprietaire`, et les droits (GRANT), la RLS et les déclencheurs sont ceux de la
#    sauvegarde. `pg_dump` range les déclencheurs et les contraintes après les données : aucun ne joue
#    pendant le chargement. Puis `truncate public.sessions, public.verifications` : une session ou un
#    lien de la sauvegarde ne se rouvre pas (les comptes se reconnectent).
# 4. Envoie les fichiers dans les deux buckets, avec leur type (PDF ; PNG, JPEG, TTF).
# 5. Recompte les lignes de CHAQUE table, les migrations, et les objets et octets de chaque bucket, et
#    les compare au manifeste de l'archive : un écart est dit, et le script sort en erreur.
#
# --base-seule : la base seule, buckets ni lus ni écrits (la base perdue, buckets intacts : pleins, ils
# seraient sinon refusés). --buckets-seuls : les fichiers seuls, base ni lue ni écrite (la base a été
# restaurée, puis l'envoi des fichiers a échoué : buckets à vider, ou incomplets, à reprendre). Il n'y a
# pas d'option pour écraser une cible non vide : une restauration ne remplace jamais rien, on vide (ou
# recrée) la cible d'abord, en le décidant soi-même.
set -euo pipefail
umask 077

readonly PG_RESTORE="${PG_RESTORE:-pg_restore}"
readonly PSQL="${PSQL:-psql}"

echec() {
  echo "restauration : $*" >&2
  exit 1
}

# Les restes d'un passage tué (SIGKILL) : les dossiers de plus d'un jour sont effacés.
find "${TMPDIR:-/tmp}" -maxdepth 1 -type d -name 'restauration.*' -mtime +0 \
  -exec rm -rf {} + 2>/dev/null || true

archive=''
cle=''
base_seule=''
buckets_seuls=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cle)
      [[ $# -ge 2 ]] || echec '--cle attend le fichier de la clé privée age.'
      cle="$2"
      shift 2
      ;;
    --base-seule)
      base_seule=1
      shift
      ;;
    --buckets-seuls)
      buckets_seuls=1
      shift
      ;;
    -*) echec "option inconnue : $1" ;;
    *)
      [[ -z "$archive" ]] || echec 'une seule archive à la fois.'
      archive="$1"
      shift
      ;;
  esac
done
[[ -n "$archive" && -f "$archive" ]] || echec 'archive .tar.age absente (premier argument).'
[[ -n "$cle" && -f "$cle" ]] || echec 'clé privée age absente (--cle <fichier>).'
[[ -z "$base_seule" || -z "$buckets_seuls" ]] || echec '--base-seule et --buckets-seuls s’excluent.'

manquants=()
for outil in age rclone jq "$PSQL" "$PG_RESTORE" tar od; do
  command -v "$outil" >/dev/null 2>&1 || manquants+=("$outil")
done
[[ ${#manquants[@]} -eq 0 ]] || echec "outils absents : ${manquants[*]}."

requises=()
[[ -n "$buckets_seuls" ]] || requises+=(RESTAURATION_DB_URL)
[[ -n "$base_seule" ]] || requises+=(RESTAURATION_S3_ENDPOINT RESTAURATION_S3_REGION RESTAURATION_S3_CLE
  RESTAURATION_S3_SECRET RESTAURATION_BUCKET_FACTURES RESTAURATION_BUCKET_FICHIERS)
manquants=()
for nom in ${requises[@]+"${requises[@]}"}; do
  [[ -n "${!nom:-}" ]] || manquants+=("$nom")
done
[[ ${#manquants[@]} -eq 0 ]] || echec "variables absentes ou vides : ${manquants[*]}."

travail=$(mktemp -d "${TMPDIR:-/tmp}/restauration.XXXXXX")
trap 'rm -rf "$travail"' EXIT
clair="$travail/clair"
mkdir -p "$clair"

# L'URL de la base en variables PG* (hôte, port, rôle, mot de passe décodé, base, sslmode).
if [[ -z "$buckets_seuls" ]]; then
  re='^postgres(ql)?://([^:@/]+)(:([^@]*))?@([^:/?]+)(:([0-9]+))?/([^?]+)(\?(.*))?$'
  [[ "$RESTAURATION_DB_URL" =~ $re ]] || echec 'RESTAURATION_DB_URL : postgres://rôle:mot-de-passe@hôte:port/base attendu.'
  export PGUSER="${BASH_REMATCH[2]}" PGHOST="${BASH_REMATCH[5]}" PGPORT="${BASH_REMATCH[7]:-5432}"
  export PGDATABASE="${BASH_REMATCH[8]}"
  mdp="${BASH_REMATCH[4]}"
  mdp="${mdp//\\/\\\\}"
  PGPASSWORD=$(printf '%b' "${mdp//%/\\x}")
  export PGPASSWORD
  [[ "${BASH_REMATCH[10]}" =~ sslmode=([a-z-]+) ]] && export PGSSLMODE="${BASH_REMATCH[1]}"
  unset RESTAURATION_DB_URL mdp
fi

# rclone, réglé comme à la sauvegarde : par l'environnement seul, adresses de chemin.
: >"$travail/rclone.conf"
export RCLONE_CONFIG="$travail/rclone.conf"
export RCLONE_S3_NO_CHECK_BUCKET=true
if [[ -z "$base_seule" ]]; then
  export RCLONE_CONFIG_CIBLE_TYPE=s3 RCLONE_CONFIG_CIBLE_PROVIDER=Other
  export RCLONE_CONFIG_CIBLE_FORCE_PATH_STYLE=true
  export RCLONE_CONFIG_CIBLE_ENDPOINT="$RESTAURATION_S3_ENDPOINT"
  export RCLONE_CONFIG_CIBLE_REGION="$RESTAURATION_S3_REGION"
  export RCLONE_CONFIG_CIBLE_ACCESS_KEY_ID="$RESTAURATION_S3_CLE"
  export RCLONE_CONFIG_CIBLE_SECRET_ACCESS_KEY="$RESTAURATION_S3_SECRET"
fi

cible_sql() {
  "$PSQL" -X -A -t -q -v ON_ERROR_STOP=1 "$@"
}
# La taille du bucket ; l'échec de l'appel est vérifié à part (dans `$(…)`, `set -e` ne joue pas, et
# une sortie vide passerait pour un bucket vide).
taille_bucket() { # <bucket> <count|bytes>
  local sortie champ="$2"
  sortie=$(rclone size --json "cible:$1") || echec "bucket $1 : taille impossible à lire."
  jq -er ".$champ" <<<"$sortie" || echec "bucket $1 : taille illisible."
}

# --- 1. L'archive.
echo 'restauration : déchiffrement'
age -d -i "$cle" "$archive" | tar -xf - -C "$clair" || echec "archive illisible (clé, ou archive abîmée)."
for fichier in manifeste.json base.dump; do
  [[ -f "$clair/$fichier" ]] || echec "l'archive n'a pas $fichier : ce n'est pas une sauvegarde de Coolify."
done
jq -e '.version == 1 and (.lignes | type == "object") and (.buckets | has("factures") and has("fichiers"))' \
  "$clair/manifeste.json" >/dev/null || echec 'manifeste illisible ou d’une version inconnue.'
jq -r '"date : " + .date, "pg_dump : " + .pg_dump' "$clair/manifeste.json"

# --- 2a. Le contenu de l'archive, avant toute écriture : chaque fichier est rangé par type (reconnu à
# ses premiers octets, comme le fait le serveur à l'envoi), et un fichier vide ou d'un type inconnu
# arrête tout, nommé, sans que rien ait été écrit.
tries="$travail/tries"
if [[ -z "$base_seule" ]]; then
  mkdir -p "$clair/stockage/factures" "$clair/stockage/fichiers"
  while IFS= read -r -d '' fichier; do
    relatif="${fichier#"$clair/stockage/"}"  # factures/… ou fichiers/…
    [[ -s "$fichier" ]] || echec "archive : $relatif est vide ; restauration refusée, rien n'a été écrit."
    entete=$(head -c 5 "$fichier" | od -An -tx1 | tr -d ' \n')
    case "$relatif" in
      factures/*)
        [[ "$entete" == 255044462d ]] ||
          echec "archive : $relatif n'est pas un PDF ; restauration refusée, rien n'a été écrit."
        type=pdf
        ;;
      *)
        case "$entete" in
          89504e47*) type=png ;;
          ffd8ff*) type=jpeg ;;
          00010000* | 74727565*) type=ttf ;;
          *) echec "archive : $relatif n'est ni PNG, ni JPEG, ni TTF (le serveur ne l'a pas accepté) ; restauration refusée, rien n'a été écrit." ;;
        esac
        ;;
    esac
    mkdir -p "$(dirname "$tries/$type/$relatif")"
    mv "$fichier" "$tries/$type/$relatif"
  done < <(find "$clair/stockage" -type f -print0)
  # Ce qui est dans l'archive est ce que dit le manifeste.
  for role in factures fichiers; do
    attendus=$(jq -r --arg r "$role" '.buckets[$r] | "\(.objets) \(.octets)"' "$clair/manifeste.json")
    if [[ "$role" == factures ]]; then
      lus=$(rclone size --json "$tries/pdf/factures" 2>/dev/null || echo '{"count":0,"bytes":0}')
    else
      lus=$(jq -s '{count: (map(.count) | add), bytes: (map(.bytes) | add)}' < <(
        for t in png jpeg ttf; do
          rclone size --json "$tries/$t/fichiers" 2>/dev/null || echo '{"count":0,"bytes":0}'
        done))
    fi
    [[ "$(jq -r '"\(.count) \(.bytes)"' <<<"$lus")" == "$attendus" ]] ||
      echec "archive : le bucket $role n'a pas le nombre d'objets et d'octets du manifeste ; restauration refusée, rien n'a été écrit."
  done
fi

# --- 2b. La cible : le bon rôle, les rôles de l'application, et rien dedans.
if [[ -z "$buckets_seuls" ]]; then
  role=$(cible_sql -c 'select current_user') || echec 'la base de la cible ne répond pas.'
  [[ "$role" == facturx_proprietaire ]] ||
    echec 'RESTAURATION_DB_URL doit se connecter en facturx_proprietaire (les objets lui appartiendront).'
  roles=$(cible_sql -c "select count(*) from pg_roles where rolname in
    ('facturx_utilisateur', 'facturx_systeme', 'facturx_serveur')")
  [[ "$roles" == 3 ]] ||
    echec 'les rôles de l’application manquent : jouer serveur/sql/roles.sql sur la base, d’abord.'
  occupee=$(cible_sql -c "select
    (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_%'
        and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f'))
    + (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_%')")
  [[ "$occupee" == 0 ]] ||
    echec 'la base de la cible a déjà des tables ou des fonctions : restaurez dans une base neuve (roles.sql joué, aucune migration).'
fi
if [[ -z "$base_seule" ]]; then
  for bucket in "$RESTAURATION_BUCKET_FACTURES" "$RESTAURATION_BUCKET_FICHIERS"; do
    [[ "$(taille_bucket "$bucket" count)" == 0 ]] ||
      echec "le bucket $bucket n'est pas vide : rien n'a été écrit (--base-seule pour ne restaurer que la base)."
  done
fi

# --- 3. La base, en une transaction.
if [[ -z "$buckets_seuls" ]]; then
  echo 'restauration : base'
  "$PG_RESTORE" --no-owner --single-transaction --exit-on-error --dbname="$PGDATABASE" \
    "$clair/base.dump" || echec 'pg_restore a échoué ; la transaction est annulée, la base est restée vide.'
  # Les sessions et vérifications de Better Auth de la sauvegarde rouvriraient des sessions fermées
  # depuis (déconnexion, mot de passe changé) et des liens déjà servis : vidées. Chacun se reconnecte.
  cible_sql -c 'truncate public.sessions, public.verifications' >/dev/null ||
    echec 'les sessions et vérifications restaurées n’ont pas pu être vidées : ne pas ouvrir le serveur.'
fi

# --- 4. Les fichiers, type par type.
envoyer() { # <dossier> <bucket> <type MIME>
  [[ -d "$1" ]] || return 0
  rclone copy "$1" "cible:$2" --header-upload "Content-Type: $3" --quiet ||
    echec "bucket $2 : envoi impossible. La base est restaurée : relancer avec --buckets-seuls après avoir vidé les buckets (docs/compte.md, 10)."
}
if [[ -z "$base_seule" ]]; then
  echo 'restauration : buckets'
  envoyer "$tries/pdf/factures" "$RESTAURATION_BUCKET_FACTURES" application/pdf
  envoyer "$tries/png/fichiers" "$RESTAURATION_BUCKET_FICHIERS" image/png
  envoyer "$tries/jpeg/fichiers" "$RESTAURATION_BUCKET_FICHIERS" image/jpeg
  envoyer "$tries/ttf/fichiers" "$RESTAURATION_BUCKET_FICHIERS" font/ttf
fi

# --- 5. Le compte : lignes, migrations, objets et octets, contre le manifeste.
ecarts=0
if [[ -z "$buckets_seuls" ]]; then
  while IFS=' ' read -r table attendu; do
    [[ -n "$table" ]] || continue
    # Vidées après le chargement (étape 3).
    [[ "$table" != public.sessions && "$table" != public.verifications ]] || attendu=0
    trouve=$(cible_sql -c "select count(*) from $table")
    if [[ "$trouve" != "$attendu" ]]; then
      echo "restauration : $table : $attendu lignes sauvegardées, $trouve restaurées" >&2
      ecarts=$((ecarts + 1))
    fi
  done < <(jq -r '.lignes | to_entries[] | "\(.key) \(.value)"' "$clair/manifeste.json")
  if [[ "$(cible_sql -c 'select nom from public.migrations order by nom')" != \
    "$(jq -r '.migrations[]' "$clair/manifeste.json")" ]]; then
    echo 'restauration : les migrations restaurées ne sont pas celles du manifeste' >&2
    ecarts=$((ecarts + 1))
  fi
fi
if [[ -z "$base_seule" ]]; then
  for role in factures fichiers; do
    variable="RESTAURATION_BUCKET_${role^^}"
    bucket="${!variable}"
    attendus=$(jq -r --arg r "$role" '.buckets[$r] | "\(.objets) \(.octets)"' "$clair/manifeste.json")
    trouves="$(taille_bucket "$bucket" count) $(taille_bucket "$bucket" bytes)"
    if [[ "$trouves" != "$attendus" ]]; then
      echo "restauration : bucket $role : $attendus (objets octets) sauvegardés, $trouves restaurés" >&2
      ecarts=$((ecarts + 1))
    fi
  done
fi
[[ "$ecarts" == 0 ]] || echec "$ecarts écart(s) avec le manifeste."

tables=$(jq -r '.lignes | length' "$clair/manifeste.json")
if [[ -n "$base_seule" ]]; then
  echo "restauration : terminée, base conforme au manifeste ($tables tables) ; buckets non touchés"
elif [[ -n "$buckets_seuls" ]]; then
  echo 'restauration : terminée, buckets conformes au manifeste ; base non touchée'
else
  echo "restauration : terminée, conforme au manifeste ($tables tables, deux buckets)"
fi
cat <<'RAPPEL'

À FAIRE MAINTENANT, avant tout le reste :
  - Coolify, application « serveur » : SUSPENDRE la tâche planifiée « purge » (Scheduled Tasks).
    La purge efface les PDF qu'aucune facture ne cite, entre 1 et 7 jours d'âge : une base restaurée
    d'une sauvegarde de la veille ne cite pas les factures émises depuis, et la nuit suivante
    effacerait leurs PDF.
  - Ne la réactiver qu'une fois la restauration vérifiée (docs/compte.md, « Restaurer une sauvegarde
    de Coolify »).
RAPPEL
