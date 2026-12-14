import bcrypt from 'bcryptjs';
import { describe, expect, it } from 'vitest';
import { hacher, verifier } from '../src/auth/mots-de-passe.ts';

describe('mots de passe', () => {
  it('hacher donne une empreinte scrypt que verifier reconnaît', async () => {
    const h = await hacher('motdepasse-1');
    expect(h).not.toMatch(/^\$2/);
    expect(await verifier({ hash: h, password: 'motdepasse-1' })).toBe(true);
    expect(await verifier({ hash: h, password: 'motdepasse-2' })).toBe(false);
  });

  it.each(['$2a$', '$2b$', '$2y$'])('une empreinte %s se vérifie en bcrypt', async (prefixe) => {
    const h = prefixe + bcrypt.hashSync('abcdef', 4).slice(4);
    expect(await verifier({ hash: h, password: 'abcdef' })).toBe(true);
    expect(await verifier({ hash: h, password: 'abcdefg' })).toBe(false);
  });

  it('une empreinte illisible ne se vérifie pas', async () => {
    expect(await verifier({ hash: 'nimportequoi', password: 'abcdef' })).toBe(false);
  });
});
