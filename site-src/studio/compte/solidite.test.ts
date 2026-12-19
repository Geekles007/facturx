import { describe, expect, test } from 'vitest';
import { solidite } from './solidite.js';

describe('solidite', () => {
  test('vide : 0', () => {
    expect(solidite('')).toBe(0);
  });

  test('sous 10 caractères : au plus 1', () => {
    expect(solidite('abcdefghi')).toBeLessThanOrEqual(1);
    expect(solidite('Ab1!Ab1!')).toBeLessThanOrEqual(1);
  });

  test('la longueur en unités UTF-16, comme le serveur', () => {
    // Cinq émojis : cinq caractères, mais dix unités, ce que compte `password.length`.
    expect(solidite('🔑🌍🚀🎉🧩')).toBeGreaterThan(0);
  });

  test('un caractère répété sur plus de la moitié : plafonné à 1', () => {
    expect(solidite('aaaaaaaaaaaa')).toBe(1);
    expect(solidite('aaaaaaaaaaaaaaaaaaB7!')).toBe(1);
  });

  test('long et varié : 4', () => {
    expect(solidite('correct-horse-battery')).toBe(4);
  });

  test('ne baisse jamais quand la saisie s’allonge', () => {
    const cible = 'Tr0ub4dor&3-cheval-pile';
    let avant = 0;
    for (let n = 0; n <= cible.length; n++) {
      const niveau = solidite(cible.slice(0, n));
      expect(niveau).toBeGreaterThanOrEqual(avant);
      avant = niveau;
    }
    expect(avant).toBe(4);
  });
});
