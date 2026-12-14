# syntax=docker/dockerfile:1
#
# Image de la sauvegarde et de la restauration (scripts/sauvegarde-coolify.sh, restaurer-coolify.sh),
# construite depuis la racine du dépôt :
#
#   docker build -f serveur/sauvegarde.Dockerfile -t facturx-sauvegarde .
#
# Coolify la déploie comme application distincte du serveur (docs/compte.md, § 9) : le conteneur
# reste en veille, et la tâche planifiée y lance `sauvegarde-coolify.sh` à 2 h 23. Il n'écoute sur
# aucun port.
#
# Les outils, et pourquoi ceux-là :
#   - `postgresql17-client` : `pg_dump` et `pg_restore` de la version majeure du serveur (17) ; un
#     `pg_dump` plus ancien que le serveur refuse de s'y connecter ;
#   - `age` : le chiffrement de l'archive, pour une clé publique ;
#   - `rclone` : le client S3, un binaire Go sans interpréteur (une quinzaine de Mio, contre ~100 Mio
#     pour l'AWS CLI et son Python). Il parle à Cloudflare R2 et à MinIO en adresses « chemin », se règle
#     entièrement par variables d'environnement (aucun fichier de clés), et donne en une commande le
#     nombre d'objets et d'octets d'un bucket (`size --json`), ce que le manifeste consigne ;
#   - `bash`, `jq`, `tar`, `coreutils` : les scripts.
FROM alpine:3.22
RUN apk add --no-cache bash coreutils jq tar age rclone postgresql17-client \
    && adduser -D -u 10001 sauvegarde
COPY --chmod=0755 scripts/sauvegarde-coolify.sh scripts/restaurer-coolify.sh /usr/local/bin/
USER sauvegarde
WORKDIR /home/sauvegarde
# Veille : la tâche planifiée de Coolify exécute les scripts dans ce conteneur.
CMD ["tail", "-f", "/dev/null"]
