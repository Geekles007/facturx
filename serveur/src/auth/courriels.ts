/**
 * L'envoi des courriels du compte : par l'API transactionnelle de Brevo en production, depuis
 * `COMPTE_EXPEDITEUR` ; par Mailpit (la pile locale) en local et dans les tests.
 *
 * La clé de l'API n'apparaît qu'en en-tête de la requête. Une erreur ne porte ni le corps de la
 * réponse de Brevo, qui peut citer l'adresse, ni la cause d'une exception de `fetch`, ni le message :
 * un lien de confirmation est un secret.
 */
import type { Config } from '../config.js';

export type Envoyeur = (m: {
  a: string;
  objet: string;
  html: string;
  texte: string;
}) => Promise<void>;

/** Le point d'envoi de Brevo, le même que celui des relances (`supabase/functions/relancer/brevo.ts`). */
const BREVO = 'https://api.brevo.com/v3/smtp/email';

/** Au-delà, l'envoi est abandonné : la demande (inscription, réinitialisation) échoue. */
const DELAI_MS = 15_000;

export function brevoEnvoyeur(config: Config): Envoyeur {
  return async ({ a, objet, html, texte }) => {
    let reponse: Response;
    try {
      reponse = await fetch(BREVO, {
        method: 'POST',
        headers: {
          'api-key': config.brevoApiKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { email: config.compteExpediteur, name: 'facturx' },
          to: [{ email: a }],
          subject: objet,
          htmlContent: html,
          textContent: texte,
        }),
        signal: AbortSignal.timeout(DELAI_MS),
      });
    } catch {
      throw new Error('Brevo : envoi du courriel sans réponse.');
    }
    await reponse.body?.cancel();
    if (!reponse.ok) {
      throw new Error(`Brevo : envoi du courriel refusé (statut ${reponse.status}).`);
    }
  };
}

/** L'API d'envoi de Mailpit, sur la pile locale (`docker compose up -d`) ou `FACTURX_TEST_MAILPIT`. */
const MAILPIT = `${process.env.FACTURX_TEST_MAILPIT || 'http://localhost:8025'}/api/v1/send`;

/** Dépose le courriel dans Mailpit, d'où les tests le lisent (`test/aide.ts`, `courriels`). */
export const mailpitEnvoyeur: Envoyeur = async ({ a, objet, html, texte }) => {
  const reponse = await fetch(MAILPIT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      From: { Email: 'compte@ibird.dev', Name: 'facturx' },
      To: [{ Email: a }],
      Subject: objet,
      HTML: html,
      Text: texte,
    }),
  });
  await reponse.body?.cancel();
  if (!reponse.ok) throw new Error(`Mailpit : envoi refusé (statut ${reponse.status}).`);
};
