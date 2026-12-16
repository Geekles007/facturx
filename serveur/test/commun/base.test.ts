// Ce que `emettre` et `importer` font de la table `factures` (`src/commun/factures.ts`), et le
// délai de grâce de la suppression (`src/commun/suppression.ts`), sous `systeme()` comme les appelants.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toPortableJson } from '../../../site-src/shared/portable.ts';
import { enregistrerFacture, reessayerApres } from '../../src/commun/factures.ts';
import { SDK_VERSION } from '../../src/commun/sdk-version.ts';
import { DELAI_GRACE_JOURS, echue } from '../../src/commun/suppression.ts';
import { systeme } from '../../src/db.ts';
import {
  apparenceDeTest,
  baseDeTest,
  creerUtilisateur,
  detruireBases,
  factureDeTest,
} from '../aide.ts';

let sql: Sql;
let userId: string;
let entrepriseId: string;

beforeAll(async () => {
  sql = await baseDeTest();
  userId = await creerUtilisateur(sql, 'base@exemple.fr');
  const [m] = await systeme(
    sql,
    (q) => q`select entreprise_id from membres where user_id = ${userId}`,
  );
  entrepriseId = m?.entreprise_id as string;
});

afterAll(detruireBases);

async function enregistrer(numero: string, origine: 'emise' | 'importee' = 'emise') {
  const facture = { ...factureDeTest(), id: numero };
  const id = randomUUID();
  await systeme(sql, (q) =>
    enregistrerFacture(q, {
      id,
      entrepriseId,
      facture,
      clientId: null,
      invoice: toPortableJson(facture, { compact: true }),
      form: '{}',
      appearance: toPortableJson(apparenceDeTest(), { compact: true }),
      pdfChemin: `${entrepriseId}/${id}.pdf`,
      factureOrigineId: null,
      brouillonId: null,
      origine,
      emisePar: userId,
    }),
  );
  return id;
}

describe('enregistrerFacture', () => {
  it('une ligne : colonnes tirées de la facture, version du SDK, JSON en jsonb (objets, non chaînes)', async () => {
    const id = await enregistrer('F-2026-0001');
    const [l] = await systeme(
      sql,
      (q) => q`select numero, ht, ttc, net_a_payer, devise, sdk_version, origine,
                      jsonb_typeof(invoice) as t_invoice, jsonb_typeof(form) as t_form,
                      jsonb_typeof(appearance) as t_apparence
                 from factures where id = ${id}`,
    );
    expect(l).toMatchObject({
      numero: 'F-2026-0001',
      devise: 'EUR',
      sdk_version: SDK_VERSION,
      origine: 'emise',
      t_invoice: 'object',
      t_form: 'object',
      t_apparence: 'object',
    });
  });

  it('SDK_VERSION est la version de packages/facturx/package.json', () => {
    const { version } = JSON.parse(
      readFileSync(new URL('../../../packages/facturx/package.json', import.meta.url), 'utf8'),
    );
    expect(SDK_VERSION).toEqual(version);
  });
});

describe('reessayerApres', () => {
  it('place libre : undefined ; fenêtre pleine : une heure après la plus ancienne qui compte', async () => {
    await enregistrer('F-2026-0002', 'importee');
    await enregistrer('F-2026-0003', 'importee');
    const libre = await systeme(sql, (q) => reessayerApres(q, entrepriseId, 'importee', 3));
    expect(libre).toBeUndefined();
    const pleine = await systeme(sql, (q) => reessayerApres(q, entrepriseId, 'importee', 2));
    expect(pleine).toBeInstanceOf(Date);
    expect((pleine as Date).getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
    // Les factures émises ne comptent pas dans la fenêtre des importées.
    const autre = await systeme(sql, (q) => reessayerApres(q, entrepriseId, 'emise', 2));
    expect(autre).toBeUndefined();
  });
});

describe('echue', () => {
  it('une demande de plus de 30 jours est échue, une récente non, une absente jamais', async () => {
    expect(DELAI_GRACE_JOURS).toEqual(30);
    const [e1, e2, e3] = await Promise.all(
      ['a', 'b', 'c'].map(async (p) => {
        const id = await creerUtilisateur(sql, `${p}-grace@exemple.fr`);
        const [m] = await systeme(
          sql,
          (q) => q`select entreprise_id from membres where user_id = ${id}`,
        );
        return m?.entreprise_id as string;
      }),
    );
    await systeme(sql, async (q) => {
      await q`update entreprises set suppression_demandee_le = now() - interval '31 days' where id = ${e1 as string}`;
      await q`update entreprises set suppression_demandee_le = now() - interval '29 days' where id = ${e2 as string}`;
    });
    const echues = await systeme(
      sql,
      (q) =>
        q`select id from entreprises where ${echue(q)} and id in ${q([e1, e2, e3] as string[])}`,
    );
    expect(echues.map((l) => l.id)).toEqual([e1]);
  });
});
