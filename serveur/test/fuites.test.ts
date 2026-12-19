import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { estFuite } from '../src/auth/fuites.ts';

const MOT_DE_PASSE = 'correct-cheval-pile';
const EMPREINTE = createHash('sha1').update(MOT_DE_PASSE).digest('hex').toUpperCase();

afterEach(() => vi.restoreAllMocks());

describe('estFuite', () => {
  it('estFuite : suffixe listé → true', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(`0000000000000000000000000000000000A:0\r\n${EMPREINTE.slice(5)}:42\r\n`),
    );
    expect(await estFuite(MOT_DE_PASSE)).toBe(true);
  });

  it('estFuite : suffixe absent → false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('0000000000000000000000000000000000A:3\r\n'),
    );
    expect(await estFuite(MOT_DE_PASSE)).toBe(false);
  });

  it('estFuite : suffixe de remplissage (compte 0) → false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`${EMPREINTE.slice(5)}:0\r\n`));
    expect(await estFuite(MOT_DE_PASSE)).toBe(false);
  });

  it('estFuite : fetch rejette → false', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('réseau coupé'));
    expect(await estFuite(MOT_DE_PASSE)).toBe(false);
  });

  it('estFuite : réponse au-delà du délai → false', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_, rejeter) => {
          init?.signal?.addEventListener('abort', () => rejeter(init.signal?.reason));
        }),
    );
    const debut = Date.now();
    expect(await estFuite(MOT_DE_PASSE, 50)).toBe(false);
    expect(Date.now() - debut).toBeLessThan(1_000);
  });

  it('n’envoie que 5 caractères', async () => {
    const espion = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(''));
    await estFuite(MOT_DE_PASSE);
    const url = String(espion.mock.calls[0]?.[0]);
    expect(url).toMatch(/\/range\/[0-9A-F]{5}$/);
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${EMPREINTE.slice(0, 5)}`);
    expect(url).not.toContain(EMPREINTE.slice(5));
  });
});
