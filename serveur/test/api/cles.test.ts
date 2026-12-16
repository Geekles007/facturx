/** Les clés d'API (génération, empreinte) et l'offre active : du calcul pur, sans la pile. */
import { describe, expect, it } from 'vitest';
import { empreinteDe, genererCle } from '../../src/api/cles.ts';
import { offreActive } from '../../src/api/offres.ts';

describe('genererCle', () => {
  it('une clé live : fx_live_ et 43 caractères base62, préfixe de 12', () => {
    const { cle, prefixe } = genererCle('live');
    expect(cle).toMatch(/^fx_live_[0-9A-Za-z]{43}$/);
    expect(prefixe).toEqual(cle.slice(0, 12));
    expect(genererCle('test').cle).toMatch(/^fx_test_[0-9A-Za-z]{43}$/);
  });

  it('deux appels donnent deux clés ; l’empreinte est le SHA-256 de la clé', () => {
    const a = genererCle('live');
    const b = genererCle('live');
    expect(a.cle).not.toEqual(b.cle);
    expect(Buffer.from(empreinteDe(a.cle)).equals(Buffer.from(a.empreinte))).toBe(true);
    expect(a.empreinte).toHaveLength(32);
  });
});

describe('offreActive', () => {
  it('Découverte sur le mois civil, fin exclue', async () => {
    const sql = null as never;
    expect(await offreActive(sql, 'e', '2026-12-15')).toEqual({
      offre: 'decouverte',
      periodeDebut: '2026-12-01',
      periodeFin: '2027-01-01',
    });
    expect(await offreActive(sql, 'e', '2026-02-28')).toMatchObject({
      periodeDebut: '2026-02-01',
      periodeFin: '2026-03-01',
    });
  });
});
