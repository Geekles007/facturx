# Postgres 17 avec pgTAP et pg_prove, pour les tests SQL de serveur/ (docker compose up -d postgres).
FROM postgres:17
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17-pgtap libtap-parser-sourcehandler-pgtap-perl \
 && rm -rf /var/lib/apt/lists/*
