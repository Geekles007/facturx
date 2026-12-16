/**
 * Le schéma OpenAPI 3.1 de `/v1` (`site/api/openapi.json`). Le document est construit ici : le schéma
 * `NouvelleFacture` vient de `schemaFacture` (le contrat que la route lit), les autres décrivent les
 * réponses. Le test le compare au fichier publié ; `ECRIRE_OPENAPI=1` réécrit le fichier.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { schemaFacture } from '../../src/api/contrat.ts';
import { routesApi } from '../../src/api/index.ts';
import type { Dependances } from '../../src/app.ts';

const FICHIER = join(dirname(fileURLToPath(import.meta.url)), '../../../site/api/openapi.json');

/** Les codes d'erreur de `/v1` (plan, Global Constraints), avec leur statut. */
const CODES_ERREUR = [
  'CORPS',
  'CLE',
  'ABONNEMENT',
  'QUOTA',
  'NON_CONFIRME',
  'SUPPRESSION',
  'PROFIL',
  'INTROUVABLE',
  'DATE',
  'DOUBLON',
  'IDEMPOTENCE',
  'TAILLE',
  'TYPE',
  'ANOMALIES',
  'ORIGINE',
  'AUCUN_XML',
  'XML_ILLISIBLE',
  'FORMAT_INCONNU',
  'DELAI',
  'LIMITE',
  'REQUETE',
  'INTERNE',
] as const;

const DESCRIPTIONS_ERREUR: Record<number, string> = {
  400: 'Requête illisible ou hors contrat (`CORPS`, avec `champ`).',
  401: 'Clé absente, inconnue ou révoquée (`CLE`).',
  402: 'Quota du mois atteint (`QUOTA`) ou offre inactive (`ABONNEMENT`).',
  403: 'Adresse non confirmée, suppression demandée ou SIREN du profil absent (`NON_CONFIRME`, `SUPPRESSION`, `PROFIL`).',
  404: 'Ressource introuvable (`INTROUVABLE`).',
  409: 'Date refusée, numéro pris ou clé d’idempotence réutilisée (`DATE`, `DOUBLON`, `IDEMPOTENCE`).',
  413: 'Corps trop gros (`TAILLE`) : 10 Mio au plus, 2 Mio pour un XML à valider.',
  415: 'Type de fichier non pris en charge (`TYPE`).',
  422: 'Facture ou fichier refusé (`ANOMALIES`, `ORIGINE`, `AUCUN_XML`, `XML_ILLISIBLE`, `FORMAT_INCONNU`), ou analyse de plus de 20 s (`DELAI`).',
  429: 'Trop de requêtes, ou trop de validations en cours (`LIMITE`) ; `Retry-After` dit combien de secondes attendre.',
  500: 'Erreur interne (`INTERNE`) ; `details.requete` est à citer au support.',
};

const reponseErreur = (statut: number) => ({
  description: DESCRIPTIONS_ERREUR[statut],
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Erreur' } } },
  ...(statut === 429
    ? {
        headers: {
          'Retry-After': {
            description: 'Secondes à attendre avant de réessayer.',
            schema: { type: 'integer', minimum: 1 },
          },
        },
      }
    : {}),
});

const erreurs = (...statuts: number[]) =>
  Object.fromEntries(statuts.map((s) => [String(s), reponseErreur(s)]));

const montant = (description: string) => ({
  type: 'string',
  pattern: '^-?\\d+\\.\\d{2}$',
  description,
  examples: ['1656.00'],
});

const EXEMPLE_FACTURE = {
  type: 'facture',
  date: '2026-12-15',
  devise: 'EUR',
  nature: 'services',
  langue: 'fr',
  client: {
    nom: 'Atelier Durand SARL',
    siren: '732829320',
    tva: 'FR44732829320',
    email: 'compta@atelier-durand.fr',
    adresse: { ligne1: '12 rue des Lilas', code_postal: '69003', ville: 'Lyon', pays: 'FR' },
  },
  lignes: [
    {
      libelle: 'Développement site vitrine',
      quantite: '1',
      unite: 'forfait',
      prix_unitaire_ht: '1200.00',
      tva: '20',
    },
    {
      libelle: 'Hébergement (12 mois)',
      quantite: '12',
      unite: 'mois',
      prix_unitaire_ht: '15.00',
      tva: '20',
    },
  ],
  reference_commande: 'CMD-2026-118',
  note: 'Merci pour votre confiance.',
};

const EXEMPLE_RESULTAT = {
  id: '6f1c2f3e-1c0b-4c55-9d0e-2a9f4f7a1b10',
  numero: 'FA-2026-0001',
  type: 'facture',
  date: '2026-12-15',
  echeance: '2027-01-14',
  devise: 'EUR',
  total_ht: '1380.00',
  total_tva: '276.00',
  total_ttc: '1656.00',
  net_a_payer: '1656.00',
  mode: 'live',
  pdf: {
    url: 'https://exemple.test/factures/FA-2026-0001.pdf?signature=…',
    expire_le: '2026-12-15T11:00:00Z',
  },
};

function nouvelleFacture(): Record<string, unknown> {
  const schema = z.toJSONSchema(schemaFacture, { io: 'input' }) as Record<string, unknown>;
  const { $schema: _, ...reste } = schema;
  return { ...reste, examples: [EXEMPLE_FACTURE] };
}

const reponseJson = (description: string, schema: unknown, exemple?: unknown) => ({
  description,
  content: {
    'application/json': { schema, ...(exemple === undefined ? {} : { example: exemple }) },
  },
});

/** Le document OpenAPI 3.1 de l'API. */
function construireOpenApi(): Record<string, unknown> {
  const ref = (nom: string) => ({ $ref: `#/components/schemas/${nom}` });
  const idFacture = {
    name: 'id',
    in: 'path',
    required: true,
    description: 'Identifiant de la facture (UUID), tel que rendu à l’émission.',
    schema: { type: 'string', format: 'uuid' },
  };
  const securite = [{ cle: [] }];

  return {
    openapi: '3.1.0',
    info: {
      title: 'API facturx',
      version: '1.0.0',
      summary: 'Émettre des factures Factur-X et valider des fichiers de facture.',
      description:
        'L’API ne sert pas à antidater : la date d’une facture n’est ni postérieure à aujourd’hui (Europe/Paris) ni antérieure à celle de la dernière facture émise. ' +
        'Les montants sont des chaînes décimales (`"1656.00"`), en entrée comme en sortie. ' +
        'Les messages sont en français ; `Accept-Language` n’est pas pris en compte (prévu en v1.1). ' +
        'Documentation : https://facturx.ibird.dev/api/',
      license: { name: 'AGPL-3.0-or-later', identifier: 'AGPL-3.0-or-later' },
    },
    servers: [{ url: 'https://api.facturx.ibird.dev/v1', description: 'Production' }],
    security: securite,
    tags: [
      { name: 'Factures', description: 'Émission et lecture des factures.' },
      { name: 'Validations', description: 'Contrôle d’un fichier de facture produit ailleurs.' },
      { name: 'Compte', description: 'L’entreprise de la clé, son offre et ses quotas.' },
    ],
    paths: {
      '/factures': {
        post: {
          operationId: 'emettreFacture',
          tags: ['Factures'],
          summary: 'Émettre une facture',
          description:
            'Émet une facture, un acompte ou un avoir au nom de l’entreprise de la clé. Le vendeur, les ' +
            'moyens de paiement et les conditions viennent du profil de l’entreprise dans le Studio. ' +
            'Avec une clé `live`, `Idempotency-Key` est obligatoire : le même appel rejoué renvoie la ' +
            'même facture (200, nouvelle URL signée) ; la même clé avec un autre corps répond 409 ' +
            '`IDEMPOTENCE`. Avec une clé `test`, rien n’est conservé : le PDF « SPÉCIMEN — sans valeur » ' +
            'est rendu en base64.',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              description:
                'De 1 à 255 caractères. Obligatoire avec une clé `live`, facultative et sans effet avec une clé `test`.',
              schema: { type: 'string', minLength: 1, maxLength: 255 },
            },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('NouvelleFacture') } },
          },
          responses: {
            '201': reponseJson('Facture émise.', ref('FactureApi'), EXEMPLE_RESULTAT),
            '200': reponseJson(
              'Rejeu : la facture déjà émise sous cette `Idempotency-Key`, avec une nouvelle URL signée.',
              ref('FactureApi'),
            ),
            ...erreurs(400, 401, 402, 403, 409, 413, 422, 429, 500),
          },
        },
        get: {
          operationId: 'listerFactures',
          tags: ['Factures'],
          summary: 'Lister les factures',
          description:
            'Les factures de l’entreprise, les plus récentes d’abord, par pages de 100. Le PDF n’y est ' +
            'pas : l’URL signée se demande facture par facture. Une clé `test` ne lit rien de live : ' +
            'la liste est vide.',
          parameters: [
            {
              name: 'depuis',
              in: 'query',
              description: 'Date d’émission minimale, AAAA-MM-JJ.',
              schema: { type: 'string', format: 'date' },
            },
            {
              name: 'jusqu_a',
              in: 'query',
              description: 'Date d’émission maximale, AAAA-MM-JJ.',
              schema: { type: 'string', format: 'date' },
            },
            {
              name: 'curseur',
              in: 'query',
              description: 'Le `suivant` de la page précédente.',
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': reponseJson('Une page de factures.', ref('ListeFactures')),
            ...erreurs(400, 401, 403, 429, 500),
          },
        },
      },
      '/factures/{id}': {
        get: {
          operationId: 'lireFacture',
          tags: ['Factures'],
          summary: 'Lire une facture',
          description:
            'Une facture de l’entreprise, avec son statut de paiement (sauf un avoir) et l’URL signée ' +
            'de son PDF, valable 3 600 secondes. Une clé `test` obtient toujours 404.',
          parameters: [idFacture],
          responses: {
            '200': reponseJson('La facture.', ref('FactureApi')),
            ...erreurs(401, 403, 404, 429, 500),
          },
        },
      },
      '/factures/{id}/pdf': {
        get: {
          operationId: 'telechargerPdf',
          tags: ['Factures'],
          summary: 'Télécharger le PDF',
          description:
            'Le PDF Factur-X de la facture (`application/pdf`). Une clé `test` obtient 404.',
          parameters: [idFacture],
          responses: {
            '200': {
              description: 'Le PDF.',
              content: {
                'application/pdf': { schema: { type: 'string', format: 'binary' } },
              },
            },
            ...erreurs(401, 403, 404, 429, 500),
          },
        },
      },
      '/validations': {
        post: {
          operationId: 'validerFichier',
          tags: ['Validations'],
          summary: 'Valider un fichier de facture',
          description:
            'Juge un PDF Factur-X (`application/pdf`) ou un XML CII ou UBL (`application/xml`) avec les ' +
            'règles officielles, sans rien conserver. Un PDF pèse 10 Mio au plus ; le XML jugé, envoyé ' +
            'seul ou embarqué dans le PDF, 2 Mio. L’analyse dure 20 s au plus (sinon 422 `DELAI`) ; ' +
            'trois au plus attendent leur tour (sinon 429 `LIMITE`, `Retry-After: 15`) ; ni l’une ni ' +
            'l’autre ne décompte de validation. La conformité PDF/A-3 n’est pas contrôlée. Un profil sans jeu de règles ' +
            'officiel (MINIMUM, BASIC, UBL hors EN 16931) répond 200 `valide: false` avec un contrôle ' +
            '`profil`. Les messages des juges restent dans leur langue d’origine.',
          requestBody: {
            required: true,
            content: {
              'application/pdf': { schema: { type: 'string', format: 'binary' } },
              'application/xml': { schema: { type: 'string', format: 'binary' } },
            },
          },
          responses: {
            '200': reponseJson('Le verdict et les contrôles.', ref('Validation')),
            ...erreurs(401, 403, 413, 415, 422, 429, 500),
          },
        },
      },
      '/compte': {
        get: {
          operationId: 'lireCompte',
          tags: ['Compte'],
          summary: 'Lire le compte',
          description:
            'L’entreprise de la clé, son offre, la période en cours et les quotas consommés.',
          responses: {
            '200': reponseJson('Le compte.', ref('Compte')),
            ...erreurs(401, 403, 429, 500),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        cle: {
          type: 'http',
          scheme: 'bearer',
          description:
            '`Authorization: Bearer fx_live_…` ou `fx_test_…`. Les clés se créent dans le Studio, rubrique API.',
        },
      },
      schemas: {
        NouvelleFacture: nouvelleFacture(),
        FactureApi: {
          type: 'object',
          required: [
            'id',
            'numero',
            'type',
            'date',
            'echeance',
            'devise',
            'total_ht',
            'total_tva',
            'total_ttc',
            'net_a_payer',
            'mode',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            numero: { type: 'string' },
            type: { type: 'string', enum: ['facture', 'acompte', 'avoir'] },
            date: { type: 'string', format: 'date' },
            echeance: { type: ['string', 'null'], format: 'date' },
            devise: { type: 'string', pattern: '^[A-Z]{3}$' },
            total_ht: montant('Total hors taxes.'),
            total_tva: montant('Total de la TVA.'),
            total_ttc: montant('Total toutes taxes comprises.'),
            net_a_payer: montant('Net à payer.'),
            mode: { type: 'string', enum: ['live', 'test'] },
            pdf: {
              description:
                'Absent d’une liste. Clé live : URL signée valable 3 600 secondes. Clé test : le PDF « SPÉCIMEN » en base64.',
              oneOf: [
                {
                  type: 'object',
                  required: ['url', 'expire_le'],
                  properties: {
                    url: { type: 'string', format: 'uri' },
                    expire_le: { type: 'string', format: 'date-time' },
                  },
                },
                {
                  type: 'object',
                  required: ['base64'],
                  properties: { base64: { type: 'string', contentEncoding: 'base64' } },
                },
              ],
            },
            paiement: {
              description: 'Lectures seulement ; absent d’un avoir.',
              type: 'object',
              required: ['statut', 'reste_du'],
              properties: {
                statut: { type: 'string' },
                reste_du: montant('Reste à payer.'),
              },
            },
          },
        },
        ListeFactures: {
          type: 'object',
          required: ['factures', 'suivant'],
          properties: {
            factures: { type: 'array', maxItems: 100, items: ref('FactureApi') },
            suivant: {
              type: ['string', 'null'],
              description: 'Le curseur de la page suivante, `null` à la dernière.',
            },
          },
        },
        Compte: {
          type: 'object',
          required: ['entreprise', 'offre', 'mode', 'periode', 'factures', 'validations'],
          properties: {
            entreprise: {
              type: 'object',
              required: ['nom', 'siren'],
              properties: {
                nom: { type: ['string', 'null'] },
                siren: { type: ['string', 'null'] },
              },
            },
            offre: { type: 'string', enum: ['decouverte', 'starter', 'pro', 'business'] },
            mode: { type: 'string', enum: ['live', 'test'] },
            periode: {
              type: 'object',
              required: ['debut', 'fin'],
              description: 'Le mois civil en cours (Europe/Paris) ; `fin` est exclue.',
              properties: {
                debut: { type: 'string', format: 'date' },
                fin: { type: 'string', format: 'date' },
              },
            },
            factures: ref('Quota'),
            validations: ref('Quota'),
          },
        },
        Quota: {
          type: 'object',
          required: ['quota', 'consommees'],
          properties: {
            quota: {
              type: ['integer', 'null'],
              minimum: 0,
              description: 'Le plafond du mois ; `null` : sans plafond (les validations).',
            },
            consommees: { type: 'integer', minimum: 0 },
          },
        },
        Validation: {
          type: 'object',
          required: ['valide', 'format', 'profil', 'facture', 'controles'],
          properties: {
            valide: { type: 'boolean' },
            format: { type: 'string', enum: ['facturx-pdf', 'cii', 'ubl'] },
            profil: { type: ['string', 'null'], examples: ['EN 16931'] },
            facture: {
              type: ['object', 'null'],
              required: ['numero', 'date', 'vendeur', 'acheteur', 'total_ttc', 'devise'],
              properties: {
                numero: { type: ['string', 'null'] },
                date: { type: ['string', 'null'] },
                vendeur: { type: ['string', 'null'] },
                acheteur: { type: ['string', 'null'] },
                total_ttc: { type: ['string', 'null'] },
                devise: { type: ['string', 'null'] },
              },
            },
            controles: {
              type: 'array',
              items: {
                type: 'object',
                required: ['juge', 'valide', 'anomalies'],
                properties: {
                  juge: {
                    type: 'string',
                    enum: [
                      'sdk',
                      'schematron-en16931',
                      'schematron-facturx',
                      'schematron-facturx-basicwl',
                      'schematron-facturx-extended',
                      'schematron-extended-ctc-fr',
                      'regles-francaises',
                      'profil',
                    ],
                  },
                  valide: { type: 'boolean' },
                  anomalies: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['regle', 'gravite', 'chemin', 'message'],
                      properties: {
                        regle: { type: 'string' },
                        gravite: { type: 'string', enum: ['erreur', 'avertissement', 'toleree'] },
                        chemin: { type: ['string', 'null'] },
                        message: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        Erreur: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string', enum: [...CODES_ERREUR] },
            message: { type: 'string', description: 'En français.' },
            champ: {
              type: 'string',
              description: 'Avec `CORPS` : le chemin pointé du champ fautif (`lignes.0.tva`).',
            },
            anomalies: {
              type: 'array',
              description: 'Avec `ANOMALIES` et `ORIGINE` : les règles en défaut.',
              items: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  path: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
            details: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
  };
}

const texteDuDocument = () => `${JSON.stringify(construireOpenApi(), null, 2)}\n`;

describe('openapi.json', () => {
  it('le fichier publié est celui que le contrat produit', () => {
    if (process.env.ECRIRE_OPENAPI === '1') writeFileSync(FICHIER, texteDuDocument());
    let publie: string;
    try {
      publie = readFileSync(FICHIER, 'utf8');
    } catch {
      throw new Error('site/api/openapi.json absent : relancer avec ECRIRE_OPENAPI=1');
    }
    if (publie !== texteDuDocument()) {
      throw new Error('site/api/openapi.json périmé : relancer avec ECRIRE_OPENAPI=1');
    }
  });

  it('NouvelleFacture est le schéma JSON du contrat, énumérations comprises', () => {
    const doc = JSON.parse(texteDuDocument());
    const s = doc.components.schemas.NouvelleFacture;
    expect(s.required).toEqual(expect.arrayContaining(['client', 'lignes']));
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.type.enum).toEqual(['facture', 'acompte', 'avoir']);
    expect(s.properties.client.properties.adresse_electronique.properties.schema.enum).toEqual([
      '0225',
      '0009',
      'EM',
      '0088',
      '0002',
    ]);
  });

  it('chaque code d’erreur de /v1 est dans l’énumération de Erreur', () => {
    const doc = JSON.parse(texteDuDocument());
    const codes: string[] = doc.components.schemas.Erreur.properties.code.enum;
    for (const c of CODES_ERREUR) expect(codes).toContain(c);
    expect(codes).toHaveLength(CODES_ERREUR.length);
  });

  it('chaque route de routesApi est dans paths, et chaque chemin décrit existe', () => {
    const doc = JSON.parse(texteDuDocument());
    const app = routesApi({} as Dependances);
    const routes = app.routes
      .filter((r) => r.method !== 'ALL' && r.path !== '/*' && r.path !== '*')
      .map((r) => `${r.method.toLowerCase()} ${r.path.replace(/:(\w+)/g, '{$1}')}`);
    expect(routes.length).toBeGreaterThanOrEqual(5);
    const decrites = Object.entries(doc.paths as Record<string, Record<string, unknown>>).flatMap(
      ([chemin, ops]) => Object.keys(ops).map((m) => `${m} ${chemin}`),
    );
    for (const r of routes) expect(decrites, r).toContain(r);
    for (const d of decrites) expect(routes, d).toContain(d);
  });

  it('chaque $ref pointe un schéma qui existe', () => {
    const texte = texteDuDocument();
    const doc = JSON.parse(texte);
    for (const m of texte.matchAll(/"\$ref": "#\/components\/schemas\/(\w+)"/g)) {
      expect(doc.components.schemas, String(m[1])).toHaveProperty(String(m[1]));
    }
  });
});
