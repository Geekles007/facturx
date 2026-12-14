/**
 * Applique `serveur/migrations/*.sql`, dans l'ordre des noms, chacune dans sa transaction, et note
 * les noms appliqués dans `public.migrations_appliquees`. Se connecte avec `MIGRATION_URL` (le rôle
 * `facturx_proprietaire`) ; à défaut, avec `DATABASE_URL`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import postgres from 'postgres';

const url = process.env.MIGRATION_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error("Variable d'environnement manquante : MIGRATION_URL ou DATABASE_URL");

const dossier = new URL('../migrations/', import.meta.url);
const sql = postgres(url, { onnotice: () => {} });

try {
  await sql`create table if not exists public.migrations_appliquees (
    nom text primary key, appliquee_le timestamptz not null default now())`;
  const faites = new Set(
    (await sql`select nom from public.migrations_appliquees`).map((r) => r.nom),
  );
  const fichiers = readdirSync(dossier)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const nom of fichiers) {
    if (faites.has(nom)) continue;
    const contenu = readFileSync(new URL(nom, dossier), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(contenu);
      await tx`insert into public.migrations_appliquees (nom) values (${nom})`;
    });
    console.log(`migration appliquée : ${nom}`);
  }
} finally {
  await sql.end({ timeout: 5 });
}
