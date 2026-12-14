import { afterAll, describe, expect, it } from 'vitest';
import { s3Stockage } from '../src/stockage.ts';
import { configDeTest, nettoyerStockages, stockageDeTest } from './aide.ts';

afterAll(nettoyerStockages, 60_000);

const octets = (t: string) => new TextEncoder().encode(t);
const texte = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);

describe('stockage S3', () => {
  it('dépose puis lit ; un chemin absent rend undefined', async () => {
    const s = stockageDeTest();
    await s.deposer('factures', 'e/f.pdf', octets('pdf'), 'application/pdf', { remplacer: false });
    expect(texte(await s.lire('factures', 'e/f.pdf'))).toBe('pdf');
    expect(await s.lire('factures', 'e/absent.pdf')).toBeUndefined();
  });

  it('lire dans un bucket inexistant lève au lieu de rendre undefined', async () => {
    const s = s3Stockage({ ...configDeTest, s3BucketFactures: 'facturx-bucket-inexistant' });
    await expect(s.lire('factures', 'e/f.pdf')).rejects.toMatchObject({ name: 'NoSuchBucket' });
  });

  it('dépôt sans remplacement lève EXISTE, avec remplacement écrase', async () => {
    const s = stockageDeTest();
    await s.deposer('fichiers', 'e/logo.png', octets('un'), 'image/png', { remplacer: false });
    await expect(
      s.deposer('fichiers', 'e/logo.png', octets('deux'), 'image/png', { remplacer: false }),
    ).rejects.toMatchObject({ code: 'EXISTE' });
    expect(texte(await s.lire('fichiers', 'e/logo.png'))).toBe('un');
    await s.deposer('fichiers', 'e/logo.png', octets('trois'), 'image/png', { remplacer: true });
    expect(texte(await s.lire('fichiers', 'e/logo.png'))).toBe('trois');
  });

  it('supprime', async () => {
    const s = stockageDeTest();
    await s.deposer('factures', 'e/a.pdf', octets('a'), 'application/pdf', { remplacer: true });
    await s.deposer('factures', 'e/b.pdf', octets('b'), 'application/pdf', { remplacer: true });
    await s.supprimer('factures', ['e/a.pdf', 'e/b.pdf']);
    expect(await s.lire('factures', 'e/a.pdf')).toBeUndefined();
    expect(await s.lire('factures', 'e/b.pdf')).toBeUndefined();
  });

  it('URL signée lisible puis expirée', async () => {
    const s = stockageDeTest();
    await s.deposer('factures', 'e/f.pdf', octets('contenu'), 'application/pdf', {
      remplacer: true,
    });
    const url = await s.urlSignee('factures', 'e/f.pdf', 1);
    const avant = await fetch(url);
    expect(avant.status).toBe(200);
    expect(await avant.text()).toBe('contenu');
    await new Promise((r) => setTimeout(r, 2100));
    expect((await fetch(url)).status).toBe(403);
  });

  it('lister rend tout au-delà de 1 000 objets, sous le préfixe seulement', async () => {
    const s = stockageDeTest();
    const autre = stockageDeTest();
    await autre.deposer('fichiers', 'e/x.txt', octets('x'), 'text/plain', { remplacer: true });
    const total = 1005;
    for (let i = 0; i < total; i += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, total - i) }, (_, k) =>
          s.deposer(
            'fichiers',
            `e/${String(i + k).padStart(4, '0')}.txt`,
            octets('x'),
            'text/plain',
            {
              remplacer: true,
            },
          ),
        ),
      );
    }
    const vus: string[] = [];
    for await (const o of s.lister('fichiers', 'e/')) {
      expect(o.taille).toBe(1);
      expect(o.modifieLe).toBeInstanceOf(Date);
      vus.push(o.chemin);
    }
    expect(vus).toHaveLength(total);
    expect(new Set(vus).size).toBe(total);
    expect(vus[0]).toBe('e/0000.txt');
  }, 60_000);
});
