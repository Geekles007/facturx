/**
 * Les fichiers du serveur : PDF des factures et fichiers de l'entreprise (logo, police), chez
 * Scaleway par S3 (MinIO en local). Les chemins sont `{entreprise_id}/…` ; l'appelant les a validés.
 */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';

export type Bucket = 'factures' | 'fichiers';

export class StockageExiste extends Error {
  readonly code = 'EXISTE';
  constructor(chemin: string) {
    super(`EXISTE : ${chemin}`);
  }
}

export interface ObjetStocke {
  chemin: string;
  taille: number;
  modifieLe: Date;
}

export interface Stockage {
  /** Sans `remplacer`, un chemin déjà pris lève `EXISTE` (écriture conditionnelle, sans course). */
  deposer(
    bucket: Bucket,
    chemin: string,
    octets: Uint8Array,
    type: string,
    options: { remplacer: boolean },
  ): Promise<void>;
  /** `undefined` si le chemin n'existe pas. */
  lire(bucket: Bucket, chemin: string): Promise<Uint8Array | undefined>;
  /** Comme `lire`, avec le type de contenu rangé avec l'objet (la migration le recopie). */
  lireAvecType(
    bucket: Bucket,
    chemin: string,
  ): Promise<{ octets: Uint8Array; type: string | undefined } | undefined>;
  supprimer(bucket: Bucket, chemins: string[]): Promise<void>;
  lister(bucket: Bucket, prefixe: string): AsyncIterable<ObjetStocke>;
  urlSignee(bucket: Bucket, chemin: string, secondes?: number): Promise<string>;
}

const etat = (e: unknown): number | undefined =>
  (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

/** Ce dont le stockage a besoin : la migration en ouvre un sur les buckets de Supabase. */
export type ConfigS3 = Pick<
  Config,
  's3Endpoint' | 's3Region' | 's3Cle' | 's3Secret' | 's3BucketFactures' | 's3BucketFichiers'
>;

export function s3Stockage(config: ConfigS3): Stockage {
  const s3 = new S3Client({
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    credentials: { accessKeyId: config.s3Cle, secretAccessKey: config.s3Secret },
    // MinIO et Scaleway acceptent tous deux l'adressage par chemin.
    forcePathStyle: true,
    // Depuis 2025, le SDK ajoute par défaut des sommes de contrôle CRC32 à chaque envoi et les
    // vérifie à chaque lecture ; les S3 qui ne sont pas AWS ne les connaissent pas tous. On s'en
    // tient à celles que l'opération exige (DeleteObjects).
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const nom = (bucket: Bucket) =>
    bucket === 'factures' ? config.s3BucketFactures : config.s3BucketFichiers;

  async function lireObjet(bucket: Bucket, chemin: string) {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket: nom(bucket), Key: chemin }));
      const octets = await (
        r.Body as { transformToByteArray(): Promise<Uint8Array> }
      ).transformToByteArray();
      return { octets, type: r.ContentType };
    } catch (e) {
      // Seule une clé absente donne `undefined` : un bucket inconnu (404 aussi) est une erreur.
      if ((e as { name?: string }).name === 'NoSuchKey') return undefined;
      throw e;
    }
  }

  return {
    async deposer(bucket, chemin, octets, type, { remplacer }) {
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket: nom(bucket),
            Key: chemin,
            Body: octets,
            ContentType: type,
            ...(remplacer ? {} : { IfNoneMatch: '*' }),
          }),
        );
      } catch (e) {
        if (!remplacer && etat(e) === 412) throw new StockageExiste(chemin);
        throw e;
      }
    },

    async lire(bucket, chemin) {
      return (await lireObjet(bucket, chemin))?.octets;
    },

    lireAvecType: (bucket, chemin) => lireObjet(bucket, chemin),

    async supprimer(bucket, chemins) {
      // S3 supprime 1 000 clés au plus par appel.
      for (let i = 0; i < chemins.length; i += 1000) {
        const r = await s3.send(
          new DeleteObjectsCommand({
            Bucket: nom(bucket),
            Delete: { Objects: chemins.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
          }),
        );
        if (r.Errors?.length) {
          throw new Error(`Suppression S3 en échec : ${r.Errors[0]?.Key} (${r.Errors[0]?.Code})`);
        }
      }
    },

    async *lister(bucket, prefixe) {
      let suite: string | undefined;
      do {
        const r = await s3.send(
          new ListObjectsV2Command({
            Bucket: nom(bucket),
            Prefix: prefixe,
            ContinuationToken: suite,
          }),
        );
        for (const o of r.Contents ?? []) {
          yield { chemin: o.Key as string, taille: o.Size ?? 0, modifieLe: o.LastModified as Date };
        }
        suite = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (suite);
    },

    urlSignee(bucket, chemin, secondes = 60) {
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: nom(bucket), Key: chemin }), {
        expiresIn: secondes,
      });
    },
  };
}
