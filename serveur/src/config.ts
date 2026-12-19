/**
 * La configuration du serveur, lue une fois au démarrage dans l'environnement. Une variable absente
 * ou vide arrête le démarrage en la nommant : mieux vaut cela qu'une erreur à la première requête.
 */

export interface Config {
  databaseUrl: string;
  /** L'origine du site ; toute requête autre que GET ou HEAD doit la porter dans `Origin`. */
  facturxOrigine: string;
  /** Le secret des sessions (32 octets au moins). */
  facturxSecretAuth: string;
  s3Endpoint: string;
  s3Region: string;
  s3Cle: string;
  s3Secret: string;
  s3BucketFactures: string;
  s3BucketFichiers: string;
  brevoApiKey: string;
  compteExpediteur: string;
  relancesExpediteur: string;
  /** `FACTURX_TESTS=1` : les points d'appui des tests de bout en bout (horloge, courriels). */
  facturxTests: boolean;
  /**
   * `FACTURX_INSCRIPTIONS=1` : les inscriptions sont ouvertes. Toute autre valeur, ou son absence, les
   * ferme (403 `INSCRIPTIONS_FERMEES`) : le serveur est joignable dès son premier déploiement, bien
   * avant la bascule (docs/compte.md, 12.4). La connexion des comptes existants n'en dépend pas.
   */
  facturxInscriptions: boolean;
  /**
   * `FACTURX_OPERATEURS` : les identifiants de comptes (`utilisateurs.id`) qui peuvent ouvrir la page
   * d'activité de l'éditeur, séparés par des virgules. Absente ou vide : la page n'existe pour personne.
   */
  operateurs: readonly string[];
  /**
   * `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` : la connexion avec Google. Présent seulement si les
   * deux sont posés ; sans lui, rien de Google n'est actif (routes coupées, bouton absent).
   */
  google?: { clientId: string; clientSecret: string };
}

/** Les variables obligatoires, dans l'ordre où l'absence est signalée. */
const OBLIGATOIRES = [
  'DATABASE_URL',
  'FACTURX_ORIGINE',
  'FACTURX_SECRET_AUTH',
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_CLE',
  'S3_SECRET',
  'S3_BUCKET_FACTURES',
  'S3_BUCKET_FICHIERS',
  'BREVO_API_KEY',
  'COMPTE_EXPEDITEUR',
  'RELANCES_EXPEDITEUR',
] as const;

/** Les identifiants séparés par des virgules : espaces retirés, entrées vides ignorées. */
function lireOperateurs(brut: string | undefined): readonly string[] {
  return (brut ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
}

export function lireConfig(env: Record<string, string | undefined> = process.env): Config {
  const manquante = OBLIGATOIRES.find((nom) => !env[nom]);
  if (manquante) throw new Error(`Variable d'environnement manquante : ${manquante}`);
  const v = (nom: (typeof OBLIGATOIRES)[number]): string => env[nom] as string;

  // 32 caractères ASCII font 32 octets ; un secret plus court est refusé.
  if (Buffer.byteLength(v('FACTURX_SECRET_AUTH')) < 32) {
    throw new Error('FACTURX_SECRET_AUTH doit faire 32 octets au moins');
  }

  const clientId = (env.GOOGLE_CLIENT_ID ?? '').trim();
  const clientSecret = (env.GOOGLE_CLIENT_SECRET ?? '').trim();
  if ((clientId === '') !== (clientSecret === '')) {
    throw new Error('GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET vont ensemble');
  }

  return {
    databaseUrl: v('DATABASE_URL'),
    facturxOrigine: v('FACTURX_ORIGINE'),
    facturxSecretAuth: v('FACTURX_SECRET_AUTH'),
    s3Endpoint: v('S3_ENDPOINT'),
    s3Region: v('S3_REGION'),
    s3Cle: v('S3_CLE'),
    s3Secret: v('S3_SECRET'),
    s3BucketFactures: v('S3_BUCKET_FACTURES'),
    s3BucketFichiers: v('S3_BUCKET_FICHIERS'),
    brevoApiKey: v('BREVO_API_KEY'),
    compteExpediteur: v('COMPTE_EXPEDITEUR'),
    relancesExpediteur: v('RELANCES_EXPEDITEUR'),
    facturxTests: env.FACTURX_TESTS === '1',
    facturxInscriptions: env.FACTURX_INSCRIPTIONS === '1',
    operateurs: lireOperateurs(env.FACTURX_OPERATEURS),
    ...(clientId !== '' ? { google: { clientId, clientSecret } } : {}),
  };
}
