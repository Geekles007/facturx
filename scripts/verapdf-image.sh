#!/usr/bin/env bash
# L'image veraPDF que la CI utilise, et sa copie dans notre registre.
#
# Le registre officiel ne garde que ses dernières versions : une version épinglée y disparaît en
# quelques semaines, et la CI comme la publication s'arrêtent. Le workflow « Copie de veraPDF » en
# garde donc une copie, inchangée, dans les paquets GitHub du dépôt.
#
#   scripts/verapdf-image.sh tirer    tire la copie, à défaut l'image officielle, et la donne au
#                                     shim scripts/verapdf par VERAPDF_IMAGE
#   scripts/verapdf-image.sh copier   copie l'image officielle, si la copie n'existe pas encore
#
# Changer de version : VERSION et EMPREINTE ci-dessous, et rien d'autre. L'empreinte se lit avec
#   docker buildx imagetools inspect ghcr.io/verapdf/cli:vX.Y.Z
# C'est elle qui désigne l'image : la copie et l'officielle sont la même, à l'octet près.
set -euo pipefail

VERSION=v1.31.273 # le `latest` du 29 décembre 2026
EMPREINTE=sha256:5293b7354615db5e6576aa0e7a56159a4b35bf7a0c81575bfed6b6ef7df33df9
OFFICIELLE=ghcr.io/verapdf/cli
COPIE="${VERAPDF_COPIE:-ghcr.io/geekles007/verapdf-cli}"

empreinte_de() {
  docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}'
}

tirer() {
  local image
  if docker pull --quiet "$COPIE@$EMPREINTE"; then
    image="$COPIE@$EMPREINTE"
  else
    echo "::warning::veraPDF : copie $COPIE illisible (absente ou privée), image officielle utilisée."
    docker pull --quiet "$OFFICIELLE@$EMPREINTE"
    image="$OFFICIELLE@$EMPREINTE"
  fi
  echo "veraPDF $VERSION : $image"
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    echo "VERAPDF_IMAGE=$image" >>"$GITHUB_ENV"
    (cd "$(dirname "$0")" && pwd -P) >>"$GITHUB_PATH"
  fi
}

copier() {
  local obtenue
  if [[ "$(empreinte_de "$COPIE:$VERSION" 2>/dev/null || true)" == "$EMPREINTE" ]]; then
    echo "$COPIE:$VERSION existe déjà, à la bonne empreinte."
    return
  fi
  docker buildx imagetools create --tag "$COPIE:$VERSION" "$OFFICIELLE@$EMPREINTE"
  obtenue=$(empreinte_de "$COPIE:$VERSION")
  if [[ "$obtenue" != "$EMPREINTE" ]]; then
    echo "::error::La copie a l'empreinte $obtenue, attendu $EMPREINTE." >&2
    exit 1
  fi
  echo "$COPIE:$VERSION copiée, même empreinte que l'officielle."
}

case "${1:-}" in
  tirer) tirer ;;
  copier) copier ;;
  *) echo "usage : $0 tirer|copier" >&2; exit 64 ;;
esac
