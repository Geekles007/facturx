/**
 * `node dist/migration-cli.js transferer|controler` : la migration depuis Supabase, jouée à la
 * bascule (docs/compte.md, « Migration depuis Supabase »), dans le conteneur du serveur.
 *
 *   transferer  copie les comptes, les tables et les fichiers (`transferer.ts`) ;
 *   transferer --fichiers-seulement | --base-seulement
 *   controler  --fichiers-seulement | --base-seulement
 *               l'ordre de repli de la bascule (docs/compte.md, 12.4) : les fichiers copiés et
 *               contrôlés avant le gel de Supabase, la base après, sans lire Supabase Storage ;
 *   controler   compare la source et la cible (`controler.ts`) ; code 1 au premier écart.
 *
 * Les bases : `--source <url>` et `--cible <url>`, ou, mieux (une option se lit dans la liste des
 * processus), `MIGRATION_SOURCE_URL` et `MIGRATION_CIBLE_URL`. La source est la connexion directe
 * de Supabase avec le rôle `postgres` (pas le pooler : `copy` y passe mal) ; la cible, la nouvelle
 * base avec le rôle `facturx_proprietaire`.
 *
 * Les buckets : la source par `SOURCE_S3_ENDPOINT`, `SOURCE_S3_REGION`, `SOURCE_S3_CLE`,
 * `SOURCE_S3_SECRET` (les clés S3 de Supabase Storage), et `SOURCE_S3_BUCKET_FACTURES`,
 * `SOURCE_S3_BUCKET_FICHIERS` (`factures` et `fichiers` par défaut) ; la cible par les variables du
 * serveur, `S3_ENDPOINT`, `S3_REGION`, `S3_CLE`, `S3_SECRET`, `S3_BUCKET_FACTURES`,
 * `S3_BUCKET_FICHIERS`.
 *
 * Une commande, un drapeau ou une option inconnus (`--base-seul`), ou une option sans valeur : la ligne
 * d'usage sur la sortie d'erreur, code 2, rien n'est lu ni écrit.
 *
 * Une seule ligne JSON sur la sortie standard : le rapport du transfert, ou le bilan du contrôle
 * (ses 200 premiers écarts et leur nombre). Jamais une URL, une clé, une adresse ni une empreinte :
 * les écarts ne citent que des identifiants et des valeurs sans donnée personnelle.
 */
import postgres, { type Sql } from 'postgres';
import { s3Stockage } from '../stockage.ts';
import { controler } from './controler.ts';
import { MigrationRefusee, transferer, transfererFichiers } from './transferer.ts';

/** Les écarts écrits au plus ; leur nombre total l'est toujours. */
const ECARTS_ECRITS = 200;

const USAGE =
  'Usage : migration-cli.js transferer|controler [--fichiers-seulement|--base-seulement] [--source URL] [--cible URL]';

/**
 * Les arguments : la commande, puis des drapeaux connus seulement. Une commande ou un drapeau
 * inconnu (`--base-seul`), ou une option sans sa valeur : la ligne d'usage sur la sortie d'erreur,
 * code 2, et rien n'est lu ni écrit. Un drapeau mal tapé ne lance jamais un transfert complet.
 */
function lireArguments(argv: string[]): {
  commande: 'transferer' | 'controler';
  drapeaux: Set<string>;
  options: Map<string, string>;
} {
  const refuser = (): never => {
    console.error(USAGE);
    process.exit(2);
  };
  const [commande, ...reste] = argv;
  if (commande !== 'transferer' && commande !== 'controler') return refuser();
  const drapeaux = new Set<string>();
  const options = new Map<string, string>();
  for (let i = 0; i < reste.length; i++) {
    const arg = reste[i] as string;
    if (arg === '--fichiers-seulement' || arg === '--base-seulement') drapeaux.add(arg);
    else if (arg === '--source' || arg === '--cible') {
      const valeur = reste[++i];
      if (valeur === undefined || valeur.startsWith('--')) return refuser();
      options.set(arg.slice(2), valeur);
    } else return refuser();
  }
  return { commande, drapeaux, options };
}

const { commande, drapeaux, options } = lireArguments(process.argv.slice(2));
const option = (nom: string): string | undefined => options.get(nom);

function requise(nom: string, valeur: string | undefined): string {
  if (!valeur) throw new MigrationRefusee(`Paramètre manquant : ${nom}`);
  return valeur;
}

const env = (nom: string) => requise(nom, process.env[nom]);

function connecter(url: string): Sql {
  return postgres(url, {
    max: 2,
    onnotice: () => {},
    connection: { application_name: 'facturx-migration' },
  });
}

let source: Sql | undefined;
let cible: Sql | undefined;
try {
  source = connecter(
    requise(
      '--source ou MIGRATION_SOURCE_URL',
      option('source') ?? process.env.MIGRATION_SOURCE_URL,
    ),
  );
  cible = connecter(
    requise('--cible ou MIGRATION_CIBLE_URL', option('cible') ?? process.env.MIGRATION_CIBLE_URL),
  );
  const deps = {
    source,
    cible,
    s3Source: s3Stockage({
      s3Endpoint: env('SOURCE_S3_ENDPOINT'),
      s3Region: env('SOURCE_S3_REGION'),
      s3Cle: env('SOURCE_S3_CLE'),
      s3Secret: env('SOURCE_S3_SECRET'),
      s3BucketFactures: process.env.SOURCE_S3_BUCKET_FACTURES || 'factures',
      s3BucketFichiers: process.env.SOURCE_S3_BUCKET_FICHIERS || 'fichiers',
    }),
    s3Cible: s3Stockage({
      s3Endpoint: env('S3_ENDPOINT'),
      s3Region: env('S3_REGION'),
      s3Cle: env('S3_CLE'),
      s3Secret: env('S3_SECRET'),
      s3BucketFactures: env('S3_BUCKET_FACTURES'),
      s3BucketFichiers: env('S3_BUCKET_FICHIERS'),
    }),
  };

  const fichiersSeulement = drapeaux.has('--fichiers-seulement');
  const baseSeulement = drapeaux.has('--base-seulement');
  if (fichiersSeulement && baseSeulement) {
    throw new MigrationRefusee('--fichiers-seulement ou --base-seulement, pas les deux.');
  }
  if (commande === 'transferer' && fichiersSeulement) {
    const rapport = await transfererFichiers(deps);
    console.log(JSON.stringify({ transfert: 'fichiers seulement', ...rapport }));
  } else if (commande === 'transferer') {
    const rapport = await transferer(deps, { baseSeulement });
    console.log(
      JSON.stringify({
        transfert: 'fait',
        nombreLanguesIgnorees: rapport.languesIgnorees.length,
        ...rapport,
      }),
    );
  } else {
    const partie = fichiersSeulement ? 'fichiers' : baseSeulement ? 'base' : undefined;
    const { ecarts, ...bilan } = await controler(deps, partie ? { partie } : {});
    console.log(
      JSON.stringify({
        controle: ecarts.length === 0 ? 'aucun écart' : 'ÉCARTS',
        ...(partie ? { partie } : {}),
        nombreEcarts: ecarts.length,
        ...bilan,
        ecarts: ecarts.slice(0, ECARTS_ECRITS),
      }),
    );
    if (ecarts.length > 0) process.exitCode = 1;
  }
} catch (e) {
  // Un refus porte son message et des identifiants. Toute autre erreur (base, S3) : son nom et son
  // code seulement ; son message peut citer un hôte, un rôle ou une valeur.
  const err = e as { name?: unknown; code?: unknown };
  console.log(
    JSON.stringify({
      erreur:
        e instanceof MigrationRefusee
          ? { nom: e.name, message: e.message, details: e.details }
          : {
              nom: err?.name,
              code: err?.code,
              message: 'Erreur inattendue (base ou stockage) : voir son nom et son code.',
            },
    }),
  );
  process.exitCode = 1;
} finally {
  await source?.end({ timeout: 5 });
  await cible?.end({ timeout: 5 });
}
