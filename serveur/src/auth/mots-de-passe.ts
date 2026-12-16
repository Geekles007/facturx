/**
 * Les empreintes des mots de passe (spec § 6). Better Auth hache en scrypt ; les comptes repris de
 * Supabase arrivent avec une empreinte bcrypt (`$2a$`, `$2b$` ou `$2y$`), vérifiée ici par
 * `bcryptjs`. Après une connexion réussie, le crochet de connexion (`auth/index.ts`) la remplace par
 * une empreinte scrypt : `verifier` ne réécrit rien lui-même.
 */
import bcrypt from 'bcryptjs';
import { hashPassword, verifyPassword } from 'better-auth/crypto';

/** Une empreinte bcrypt, telle que `auth.users` de Supabase la tenait. */
export function estBcrypt(empreinte: string): boolean {
  return /^\$2[aby]\$/.test(empreinte);
}

/** L'empreinte scrypt de Better Auth. */
export function hacher(motDePasse: string): Promise<string> {
  return hashPassword(motDePasse);
}

export async function verifier({ hash, password }: { hash: string; password: string }) {
  if (estBcrypt(hash)) return bcrypt.compare(password, hash);
  // Une empreinte que scrypt ne sait pas lire (corrompue) ne vérifie rien : Better Auth lèverait.
  try {
    return await verifyPassword({ hash, password });
  } catch {
    return false;
  }
}
