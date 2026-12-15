# syntax=docker/dockerfile:1
#
# Image du serveur (`serveur/`), construite depuis la racine du dépôt : le serveur embarque le SDK
# et des modules de `site-src/shared/`, et ses polices viennent des paquets de la racine.
#
#   docker build -f serveur/Dockerfile -t facturx-serveur .
#
# Coolify la déploie par serveur/coolify.compose.yml (docs/compte.md, « Coolify ») : le service
# `migrer` lance `node dist/migrer-cli.js` (seul à recevoir l'URL du propriétaire), puis le service
# `serveur` la commande de l'image, `node dist/index.js` ; tâche planifiée `node dist/purger-cli.js`
# dans `serveur`. Aucun port publié : le proxy de Coolify seul y accède.

# --- Étape 1 : construire le SDK et le serveur, puis isoler ses dépendances de production
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app

# Manifestes d'abord : la couche d'installation n'est refaite que si les dépendances changent. Tous
# les paquets de l'espace de travail, comme le veut `--frozen-lockfile`.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/facturx/package.json packages/facturx/
COPY examples/deposit-node/package.json examples/deposit-node/
COPY examples/emit-node/package.json examples/emit-node/
COPY examples/http-handler/package.json examples/http-handler/
COPY examples/receive-node/package.json examples/receive-node/
COPY serveur/package.json serveur/
RUN pnpm install --frozen-lockfile

COPY . .
# Le SDK d'abord (le serveur l'embarque depuis son dist/), puis le serveur : polices copiées dans
# serveur/polices/, bundles dans serveur/dist/ (index, migrer-cli, purger-cli).
RUN pnpm build && pnpm serveur:build
# Les jeux de règles officiels de `POST /v1/validations` (schematrons compilés et bases de codes),
# téléchargés comme pour le site : site/validateur/schemas/<version>/.
RUN pnpm validator:fetch
# Les dépendances de production du serveur seules, sans liens vers l'espace de travail.
RUN pnpm --filter facturx-serveur deploy --prod --legacy /deploie

# --- Étape 2 : exécuter
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=3000 \
    TZ=Europe/Paris
WORKDIR /app
# Tout appartient à root et se lit seulement : le processus (utilisateur `node`) ne peut rien
# réécrire de son propre code.
COPY --from=build /deploie/node_modules ./node_modules
COPY --from=build /app/serveur/package.json /app/serveur/LICENSE ./
COPY --from=build /app/serveur/dist ./dist
COPY --from=build /app/serveur/migrations ./migrations
COPY --from=build /app/serveur/polices ./polices
COPY --from=build /app/site/validateur/schemas ./regles
ENV FACTURX_REGLES=/app/regles
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:3000/serveur/sante || exit 1
CMD ["node", "dist/index.js"]
