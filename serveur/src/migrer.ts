/**
 * Applique les fichiers `NNNN_nom.sql` d'un dossier, dans l'ordre des noms, chacun dans sa propre
 * transaction, et les note dans `public.migrations` avec le SHA-256 de leur contenu. Un fichier déjà
 * appliqué dont l'empreinte a changé est une erreur : une migration publiée ne se modifie plus.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sql } from 'postgres';

// Clé du verrou consultatif : deux déploiements simultanés s'attendent au lieu de s'entremêler.
const CLE_VERROU = 7_461_001;

export class MigrationModifiee extends Error {
  readonly code = 'MIGRATION_MODIFIEE';
  constructor(nom: string) {
    super(`MIGRATION_MODIFIEE : ${nom} a changé depuis son application`);
  }
}

export async function migrer(sql: Sql, dossier: string): Promise<string[]> {
  const fichiers = readdirSync(dossier)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();

  // Une connexion réservée porte le verrou de session pendant tout le passage.
  const connexion = await sql.reserve();
  try {
    await connexion`select pg_advisory_lock(${CLE_VERROU})`;
    try {
      await connexion`create table if not exists public.migrations (
        nom text primary key,
        empreinte text not null,
        appliquee_le timestamptz not null default now())`;
      const notees = new Map<string, string>(
        (await connexion`select nom, empreinte from public.migrations`).map((r) => [
          r.nom as string,
          r.empreinte as string,
        ]),
      );

      const appliquees: string[] = [];
      for (const nom of fichiers) {
        const contenu = readFileSync(join(dossier, nom), 'utf8');
        const empreinte = createHash('sha256').update(contenu).digest('hex');
        const connue = notees.get(nom);
        if (connue !== undefined) {
          if (connue !== empreinte) throw new MigrationModifiee(nom);
          continue;
        }
        await connexion.unsafe('begin');
        try {
          await connexion.unsafe(contenu);
          await connexion`insert into public.migrations (nom, empreinte) values (${nom}, ${empreinte})`;
          await connexion.unsafe('commit');
        } catch (e) {
          await connexion.unsafe('rollback');
          throw e;
        }
        appliquees.push(nom);
      }
      return appliquees;
    } finally {
      await connexion`select pg_advisory_unlock(${CLE_VERROU})`;
    }
  } finally {
    connexion.release();
  }
}
