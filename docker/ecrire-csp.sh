#!/bin/sh
# Écrit la CSP du site : le gabarit docker/csp.conf, avec l'origine des URL S3 présignées.
#
# Lancé à la CONSTRUCTION de l'image (voir le Dockerfile), pas au démarrage, à partir de l'argument
# FACTURX_S3_PUBLIC. Avec le compte, le Studio lit les PDF des factures émises par des URL que le
# serveur signe pour 60 s (`S3_ENDPOINT` du serveur, adressage par chemin :
# https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/<entreprise>/<facture>.pdf?X-Amz-…) : le bucket
# (origine et chemin), et lui seul, s'ajoute à connect-src. Une autre adresse, ou aucune, et le
# Studio ne peut plus ouvrir un PDF émis.
#
# Usage : ecrire-csp.sh URL [GABARIT [SORTIE]]
#   URL      le bucket des PDF (https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/),
#            une origine seule (https://<id-compte>.eu.r2.cloudflarestorage.com, tous les buckets du
#            compte R2), ou rien : image sans compte
#   GABARIT  /etc/nginx/csp.gabarit par défaut
#   SORTIE   /etc/nginx/csp.conf par défaut, inclus par docker/nginx.conf
set -eu

gabarit="${2:-/etc/nginx/csp.gabarit}"
sortie="${3:-/etc/nginx/csp.conf}"

refuser() {
    echo "csp : FACTURX_S3_PUBLIC doit être une origine, ou une origine et le chemin d'un bucket (https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/), reçu « $url » — construction abandonnée" >&2
    exit 1
}

# Les espaces autour et les barres finales ne changent pas l'adresse ; un chemin reçoit ensuite sa
# barre finale (plus bas), sans laquelle la CSP n'admettrait que ce chemin exact, et non ce qu'il y a
# dessous.
url=$(printf '%s' "${1-}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's|/*$||')

# L'adresse est insérée telle quelle dans un en-tête et dans la configuration nginx : un espace, un
# point-virgule ou un guillemet y ajouterait une directive que personne n'a écrite. On n'admet donc
# que les caractères d'une origine et d'un chemin simple, avant même de regarder sa forme.
case "$url" in
    *[!A-Za-z0-9.:/-]*) refuser ;;
esac
if [ -n "$url" ]; then
    printf '%s\n' "$url" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9.-]+)*$' || refuser
    # Ni `.` ni `..` comme segment : le chemin ne remonte nulle part.
    case "$url/" in
        */./*|*/../*) refuser ;;
    esac
    # Un chemin après l'origine : la barre finale fait de la source un préfixe (le bucket entier).
    if printf '%s\n' "$url" | grep -Eq '^https?://[^/]+/'; then
        url="$url/"
    fi
fi

if [ -z "$url" ]; then
    # Sans compte, connect-src se réduit à 'self' : ni espace ni jeton vide en trop.
    csp=$(sed 's| \${FACTURX_S3_PUBLIC}||' "$gabarit")
else
    csp=$(sed 's|\${FACTURX_S3_PUBLIC}|'"$url"'|' "$gabarit")
fi

# Un jeton qui resterait dans l'en-tête serait envoyé tel quel aux navigateurs.
case "$csp" in
    *'${'*) echo "csp : un jeton du gabarit n'a pas été remplacé — construction abandonnée" >&2; exit 1 ;;
esac

printf '%s\n' "$csp" >"$sortie"
echo "csp : connect-src 'self'${url:+ $url}" >&2
