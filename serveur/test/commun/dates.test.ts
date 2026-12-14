// Le jour de Paris (`src/commun/dates.ts`) : les dates d'affaires se comptent en Europe/Paris.
import { describe, expect, it } from 'vitest';
import { aujourdhuiParis, dateAdmise, PREMIER_JOUR } from '../../src/commun/dates.ts';

describe('aujourdhuiParis', () => {
  it('à 00 h 30 à Paris, la date UTC est encore celle de la veille : c’est Paris qui compte', () => {
    expect(aujourdhuiParis(new Date('2026-12-31T23:30:00Z'))).toEqual('2027-01-01');
    expect(aujourdhuiParis(new Date('2026-06-30T22:30:00Z'))).toEqual('2026-07-01');
    expect(aujourdhuiParis(new Date('2026-12-31T22:30:00Z'))).toEqual('2026-12-31');
  });
});

describe('dateAdmise', () => {
  it('l’an 0 est refusé, l’année 1 admise', () => {
    expect(dateAdmise('0000-01-01')).toBe(false);
    expect(dateAdmise(PREMIER_JOUR)).toBe(true);
    expect(dateAdmise('2026-12-14')).toBe(true);
  });
});
