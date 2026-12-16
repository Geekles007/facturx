// Qui appelle et quel jour il est (`src/commun/contexte.ts`) : l'horloge, sans la pile, puis le
// contexte d'une requête contre une vraie session Better Auth et une base neuve.
import type { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { creerApp, type EnvServeur } from '../../src/app.ts';
import { mailpitEnvoyeur } from '../../src/auth/courriels.ts';
import { type Auth, creerAuth, fermerAuth } from '../../src/auth/index.ts';
import {
  aujourdhui,
  aujourdhuiImpose,
  contexte,
  exigerCompteActif,
} from '../../src/commun/contexte.ts';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { systeme } from '../../src/db.ts';
import type { Stockage } from '../../src/stockage.ts';
import {
  baseDeTest,
  configDeTest,
  creerUtilisateur,
  detruireBases,
  ouvrirSession,
  urlDe,
  validateurDeTest,
} from '../aide.ts';

// Chaque session ouverte (inscription, scrypt, Mailpit, connexion) prend quelques secondes sur une
// machine chargée (la CI, deux cœurs, les rendus PDF des fichiers voisins) : 5 s y ont déjà manqué.
vi.setConfig({ testTimeout: 30_000 });

const requete = (date?: string) =>
  new Request('http://localhost/', { headers: date ? { 'x-facturx-aujourdhui': date } : {} });

const avecTests = { facturxTests: true };
const sansTests = { facturxTests: false };

describe('l’horloge', () => {
  it('sans FACTURX_TESTS, aujourdhui() ignore l’en-tête x-facturx-aujourdhui', () => {
    // `lireConfig` ne retient que `FACTURX_TESTS=1` exactement : ' 1', 'true' ou '0' ne l'activent pas.
    expect(aujourdhui(requete('2001-02-03'), sansTests)).toEqual(aujourdhuiParis(new Date()));
  });

  it('avec FACTURX_TESTS=1, aujourdhui() lit l’en-tête, et la date de Paris sans lui', () => {
    expect(aujourdhui(requete('2001-02-03'), avecTests)).toEqual('2001-02-03');
    expect(aujourdhui(requete(), avecTests)).toEqual(aujourdhuiParis(new Date()));
    // Un en-tête qui n'est pas une date ISO ne remplace pas l'horloge.
    expect(aujourdhui(requete('demain'), avecTests)).toEqual(aujourdhuiParis(new Date()));
  });

  it('en-tête de date ignoré en production, même avec FACTURX_TESTS=1', () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(aujourdhui(requete('2001-02-03'), avecTests)).toEqual(aujourdhuiParis(new Date()));
      expect(aujourdhuiImpose(requete('2001-02-03'), avecTests)).toEqual(undefined);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('aujourdhuiImpose() : le jour de l’en-tête sous les mêmes gardes, sinon rien (la vraie horloge)', () => {
    expect(aujourdhuiImpose(requete('2001-02-03'), avecTests)).toEqual('2001-02-03');
    expect(aujourdhuiImpose(requete(), avecTests)).toEqual(undefined);
    expect(aujourdhuiImpose(requete('demain'), avecTests)).toEqual(undefined);
    expect(aujourdhuiImpose(requete('2001-02-03'), sansTests)).toEqual(undefined);
  });
});

describe('contexte', () => {
  let sql: Sql;
  let auth: Auth;
  let app: Hono<EnvServeur>;
  let deps: { auth: Auth; sql: Sql };

  beforeAll(async () => {
    sql = await baseDeTest();
    const config = { ...configDeTest, databaseUrl: urlDe(sql) };
    auth = creerAuth(config, sql, mailpitEnvoyeur);
    app = creerApp({ config, sql, stockage: {} as Stockage, auth, validateur: validateurDeTest });
    deps = { auth, sql };
  });

  afterAll(async () => {
    await fermerAuth(auth);
    await detruireBases();
  });

  const avecCookie = (cookie?: string) =>
    new Request('http://localhost/', { headers: cookie ? { cookie } : {} });

  /** La réponse que la requête fait lever, pour en lire le statut et le corps. */
  async function refus(req: Request): Promise<{ status: number; corps: { code: string } }> {
    try {
      await contexte(req, deps);
    } catch (e) {
      if (e instanceof Response)
        return { status: e.status, corps: (await e.json()) as { code: string } };
      throw e;
    }
    throw new Error('aucun refus');
  }

  it('contexte sans cookie : 401 SESSION', async () => {
    const r = await refus(avecCookie());
    expect(r.status).toEqual(401);
    expect(r.corps.code).toEqual('SESSION');
  });

  it('un cookie qui n’est pas une session : 401 SESSION', async () => {
    const r = await refus(
      avecCookie('__Secure-facturx.session_token=faux.faux; facturx_connecte=1'),
    );
    expect(r.status).toEqual(401);
    expect(r.corps.code).toEqual('SESSION');
  });

  it('une session ouverte : le compte, son entreprise, sa confirmation', async () => {
    const { email, userId, cookie } = await ouvrirSession(app);
    const ctx = await contexte(avecCookie(cookie), deps);
    expect(ctx.userId).toEqual(userId);
    expect(ctx.email).toEqual(email);
    expect(ctx.confirme).toEqual(true);
    expect(ctx.suppressionDemandee).toEqual(false);
    const [membre] = await systeme(
      sql,
      (q) => q`select entreprise_id from membres where user_id = ${userId}`,
    );
    expect(ctx.entrepriseId).toEqual(membre?.entreprise_id);
  });

  it('une suppression demandée est lue, et exigerCompteActif la refuse en 403 SUPPRESSION', async () => {
    const { userId, cookie } = await ouvrirSession(app);
    await systeme(
      sql,
      (q) => q`update entreprises set suppression_demandee_le = now()
                where id = (select entreprise_id from membres where user_id = ${userId})`,
    );
    const ctx = await contexte(avecCookie(cookie), deps);
    expect(ctx.suppressionDemandee).toEqual(true);
    try {
      exigerCompteActif(ctx, 'Rien n’a été émis');
      throw new Error('aucun refus');
    } catch (e) {
      expect(e).toBeInstanceOf(Response);
      expect((e as Response).status).toEqual(403);
      expect(((await (e as Response).json()) as { code: string }).code).toEqual('SUPPRESSION');
    }
  });

  it('un compte sans entreprise : 403 DROITS', async () => {
    const { userId, cookie } = await ouvrirSession(app);
    await systeme(sql, (q) => q`delete from membres where user_id = ${userId}`);
    const r = await refus(avecCookie(cookie));
    expect(r.status).toEqual(403);
    expect(r.corps.code).toEqual('DROITS');
  });

  it('un compte repris sans session ne passe pas : l’adresse seule ne suffit pas', async () => {
    await creerUtilisateur(sql, 'sans-session@exemple.fr');
    const r = await refus(avecCookie());
    expect(r.status).toEqual(401);
  });
});
