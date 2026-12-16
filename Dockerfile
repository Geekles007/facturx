# syntax=docker/dockerfile:1
#
# Image du site : construit le validateur puis sert des fichiers statiques.
# Prévue pour Coolify (build pack « Dockerfile »), mais utilisable partout :
#   docker build -t facturx-site . && docker run --rm -p 8080:80 facturx-site

# --- Étape 1 : construire le SDK, récupérer les ressources, bundler le validateur
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app

# Manifestes d'abord : la couche d'installation n'est refaite que si les dépendances changent.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/facturx/package.json packages/facturx/
COPY examples/deposit-node/package.json examples/deposit-node/
COPY examples/emit-node/package.json examples/emit-node/
COPY examples/http-handler/package.json examples/http-handler/
COPY examples/receive-node/package.json examples/receive-node/
RUN pnpm install --frozen-lockfile

COPY . .
# Le compte : `FACTURX_COMPTE=1` l'offre dans le Studio (qui parle alors au serveur, sous /serveur/ de
# la même origine) et publie les pages qui en parlent. Vide, le Studio n'offre aucun compte.
ARG FACTURX_COMPTE=""
ENV FACTURX_COMPTE=$FACTURX_COMPTE
# Télécharge le runtime Saxon-JS (saxonica.com) et les schematrons officiels (France_RFE, XSD
# mustangproject), les compile, puis produit site/validateur/. Nécessite un accès réseau pendant
# la construction.
RUN pnpm site:dist
# Les pages publiées, dans /app/publie : sans compte, ni texte du compte, ni CGU, ni accord de
# sous-traitance (scripts/publier-site.mjs) ; jamais le README de site/.
RUN node scripts/publier-site.mjs /app/publie

# --- Étape 2 : servir
FROM nginx:1.27-alpine
ENV TZ=Europe/Paris
# goaccess : rapport de fréquentation ; apache2-utils : htpasswd ; tzdata : horodatage local.
RUN apk add --no-cache goaccess apache2-utils tzdata
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
# La CSP : le gabarit, puis le script qui en tire /etc/nginx/csp.conf (voir plus bas).
COPY docker/csp.conf /etc/nginx/csp.gabarit
COPY docker/entrypoint.sh docker/goaccess-report.sh docker/compteurs-report.sh docker/ecrire-csp.sh \
    docker/elaguer-journal.sh /usr/local/bin/
# Le complément du rapport : un lien vers la page des compteurs. /var/lib/goaccess, servi sur
# /stats/, n'est pas un volume : le fichier de l'image y est à chaque démarrage.
COPY docker/rapport.js /var/lib/goaccess/
# La CSP : le Studio lit les PDF des factures émises par des URL S3 présignées, chez Cloudflare R2,
# hors de l'origine du site. FACTURX_S3_PUBLIC est le bucket de ces URL, seule adresse extérieure
# que connect-src autorise : `https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/` (le
# serveur signe en adressage par chemin,
# https://<id-compte>.eu.r2.cloudflarestorage.com/facturx-factures/<entreprise>/<facture>.pdf).
# Elle est écrite ici, à la construction, comme le compte l'est dans le bundle : une image avec
# compte sans elle arrête la construction (le Studio ne pourrait pas ouvrir un seul PDF émis). Une
# valeur qui n'est pas une origine, suivie ou non d'un chemin simple, l'arrête aussi (voir
# docker/ecrire-csp.sh).
ARG FACTURX_COMPTE=""
ARG FACTURX_S3_PUBLIC=""
# Dans l'image nginx, access.log est un lien vers /dev/stdout : GoAccess a besoin d'un vrai fichier.
# Le stats.conf écrit ici est une valeur de repli : la configuration nginx reste valide même si
# l'entrypoint ne s'exécutait pas. Le « nginx -t » final fait échouer la construction plutôt que
# le démarrage du site — une erreur de configuration ne peut donc pas atteindre la production.
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/goaccess-report.sh \
        /usr/local/bin/compteurs-report.sh /usr/local/bin/ecrire-csp.sh /usr/local/bin/elaguer-journal.sh \
    && rm -f /var/log/nginx/access.log \
    && mkdir -p /var/lib/goaccess \
    && echo '17 3 * * * /usr/local/bin/elaguer-journal.sh' >/etc/crontabs/root \
    && echo 'location /stats/ { return 404; }' >/etc/nginx/stats.conf \
    && if [ "$FACTURX_COMPTE" = 1 ] && [ -z "$FACTURX_S3_PUBLIC" ]; then \
         echo "csp : FACTURX_COMPTE=1 sans FACTURX_S3_PUBLIC — construction abandonnée" >&2; exit 1; \
       fi \
    && /usr/local/bin/ecrire-csp.sh "$FACTURX_S3_PUBLIC" \
    && nginx -t
COPY --from=build /app/publie /usr/share/nginx/html
EXPOSE 80
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
