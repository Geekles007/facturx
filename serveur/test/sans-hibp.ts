/**
 * Les tests ne dépendent pas du réseau : sauf si un test remplace `fetch` lui-même, Have I Been
 * Pwned répond « aucun mot de passe fuité » (les mots de passe d'essai, comme `motdepasse-1`,
 * figurent dans de vraies fuites). Les autres adresses (Mailpit, MinIO) passent par le vrai `fetch`.
 */
const fetchReel = globalThis.fetch;

globalThis.fetch = ((entree, init) => {
  const url = entree instanceof Request ? entree.url : String(entree);
  if (url.startsWith('https://api.pwnedpasswords.com/')) {
    return Promise.resolve(new Response('0000000000000000000000000000000000A:1\r\n'));
  }
  return fetchReel(entree, init);
}) as typeof fetch;
