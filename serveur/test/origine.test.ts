import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { creerApp } from '../src/app.ts';
import type { Auth } from '../src/auth/index.ts';
import type { Stockage } from '../src/stockage.ts';
import { configDeTest, validateurDeTest } from './aide.ts';

const ORIGINE = configDeTest.facturxOrigine;

function app() {
  // Better Auth remplacé par un gestionnaire qui répond 200 : seul le middleware est en cause.
  const handler = vi.fn(async () => new Response('{}', { status: 200 }));
  const a = creerApp({
    config: configDeTest,
    sql: vi.fn() as unknown as Sql,
    stockage: {} as Stockage,
    auth: { handler } as unknown as Auth,
    validateur: validateurDeTest,
  });
  a.post('/serveur/essai', (c) => c.json({ ok: true }));
  a.get('/serveur/essai', (c) => c.json({ ok: true }));
  return { a, handler };
}

describe('exigerOrigine', () => {
  it('un POST sans Origin : 403 ORIGINE', async () => {
    const rep = await app().a.request('/serveur/essai', { method: 'POST' });
    expect(rep.status).toBe(403);
    const corps = (await rep.json()) as { code: string; message: string };
    expect(corps.code).toBe('ORIGINE');
    expect(corps.message).not.toBe('');
  });

  it('un POST d’une autre origine : 403 ORIGINE', async () => {
    const rep = await app().a.request('/serveur/essai', {
      method: 'POST',
      headers: { origin: 'https://ailleurs.example' },
    });
    expect(rep.status).toBe(403);
    expect(((await rep.json()) as { code: string }).code).toBe('ORIGINE');
  });

  it('PUT, PATCH, DELETE aussi', async () => {
    const { a } = app();
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const rep = await a.request('/serveur/essai', { method });
      expect(rep.status).toBe(403);
    }
  });

  it('les routes de Better Auth aussi : le gestionnaire n’est pas appelé', async () => {
    const { a, handler } = app();
    const rep = await a.request('/serveur/auth/sign-in/email', {
      method: 'POST',
      headers: { origin: 'https://ailleurs.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rep.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('un POST de la bonne origine passe', async () => {
    const rep = await app().a.request('/serveur/essai', {
      method: 'POST',
      headers: { origin: ORIGINE },
    });
    expect(rep.status).toBe(200);
  });

  it('un GET passe sans Origin', async () => {
    const rep = await app().a.request('/serveur/essai');
    expect(rep.status).toBe(200);
  });

  it('un HEAD passe sans Origin', async () => {
    const rep = await app().a.request('/serveur/essai', { method: 'HEAD' });
    expect(rep.status).toBe(200);
  });
});
