import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrer } from '../src/migrer.ts';

// Superutilisateur de la pile locale : il ne sert qu'à créer et détruire une base par test.
const ADMIN = 'postgres://postgres:postgres@localhost:54329';

let admin: Sql;
let base: string;
let sql: Sql;
let dossier: string;

const ecrire = (nom: string, contenu: string) => writeFileSync(join(dossier, nom), contenu);

beforeEach(async () => {
  admin = postgres(`${ADMIN}/postgres`, { onnotice: () => {} });
  base = `test_migrer_${randomUUID().replaceAll('-', '')}`;
  await admin.unsafe(`create database ${base}`);
  sql = postgres(`${ADMIN}/${base}`, { onnotice: () => {} });
  dossier = mkdtempSync(join(tmpdir(), 'migrations-'));
  mkdirSync(dossier, { recursive: true });
});

afterEach(async () => {
  await sql.end({ timeout: 5 });
  await admin.unsafe(`drop database ${base} with (force)`);
  await admin.end({ timeout: 5 });
  rmSync(dossier, { recursive: true, force: true });
});

describe('migrer', () => {
  it("applique dans l'ordre et une seule fois", async () => {
    ecrire('0002_suite.sql', 'insert into essai (v) values (2);');
    ecrire('0001_debut.sql', 'create table essai (id serial primary key, v int);');
    ecrire('notes.txt', 'ignoré');

    expect(await migrer(sql, dossier)).toEqual(['0001_debut.sql', '0002_suite.sql']);
    expect(await migrer(sql, dossier)).toEqual([]);

    expect((await sql`select v from essai`).map((r) => r.v)).toEqual([2]);
    const notees = await sql`select nom, empreinte from public.migrations order by nom`;
    expect(notees.map((r) => r.nom)).toEqual(['0001_debut.sql', '0002_suite.sql']);
    expect(notees[0]?.empreinte).toMatch(/^[0-9a-f]{64}$/);
  });

  it('applique seulement les nouveaux fichiers au passage suivant', async () => {
    ecrire('0001_debut.sql', 'create table essai (v int);');
    await migrer(sql, dossier);
    ecrire('0002_suite.sql', 'alter table essai add column w int;');
    expect(await migrer(sql, dossier)).toEqual(['0002_suite.sql']);
  });

  it('une migration déjà appliquée et modifiée lève MIGRATION_MODIFIEE', async () => {
    ecrire('0001_debut.sql', 'create table essai (v int);');
    await migrer(sql, dossier);
    ecrire('0001_debut.sql', 'create table essai (v int, w int);');

    await expect(migrer(sql, dossier)).rejects.toThrow(/MIGRATION_MODIFIEE.*0001_debut\.sql/);
  });

  it("une migration en échec n'est pas notée et n'a rien laissé", async () => {
    ecrire('0001_debut.sql', 'create table bonne (v int);');
    ecrire('0002_casse.sql', 'create table a_moitie (v int); select 1/0;');

    await expect(migrer(sql, dossier)).rejects.toThrow();

    const notees = await sql`select nom from public.migrations`;
    expect(notees.map((r) => r.nom)).toEqual(['0001_debut.sql']);
    const [ligne] = await sql`select to_regclass('public.a_moitie') is not null as existe`;
    expect(ligne?.existe).toBe(false);
    // La connexion reste saine et le verrou est relâché : on peut corriger et relancer.
    ecrire('0002_casse.sql', 'create table a_moitie (v int);');
    expect(await migrer(sql, dossier)).toEqual(['0002_casse.sql']);
  });

  it('deux déploiements simultanés ne s’appliquent pas deux fois', async () => {
    ecrire('0001_debut.sql', 'create table essai (v int); insert into essai values (1);');
    const resultats = await Promise.all([migrer(sql, dossier), migrer(sql, dossier)]);

    expect(resultats.flat()).toEqual(['0001_debut.sql']);
    expect(await sql`select v from essai`).toHaveLength(1);
  });
});
