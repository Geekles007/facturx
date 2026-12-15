/**
 * `POST /v1/validations` (spec API § 6) : un fichier de facture produit ailleurs, jugé par les règles
 * officielles, sans rien émettre ni conserver.
 *
 * L'ordre : `Content-Type` (PDF ou XML, sinon 415 `TYPE`), corps lu en octets (PDF 10 Mio, XML
 * 2 Mio, 413 `TAILLE`), quota du mois décompté (402 `QUOTA_VALIDATIONS`) — un fichier illisible a
 * consommé le service et compte —, puis l'analyse (`ValidateurDeFichiers`, dans un travailleur). Un
 * fichier qu'on ne lit pas comme une facture répond 422 : `AUCUN_XML`, `XML_ILLISIBLE`,
 * `FORMAT_INCONNU`.
 *
 * Une analyse que le serveur ne mène pas à terme rend la validation décomptée : file d'attente
 * pleine (429 `LIMITE`, `Retry-After: 15`), échéance de 20 s dépassée (422 `DELAI`), panne (500).
 *
 * Le fichier reste en mémoire le temps de la requête : ni base, ni stockage. Le journal n'en garde
 * qu'une ligne : taille, format, verdict et durée (jamais un nom, jamais un contenu).
 */
import { type Invoice, toDecimalString } from 'facturx-sdk';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import type { JudgeId, ProfileId, Severity } from '../../../site-src/validateur/analyze.ts';
import { looksLikePdf } from '../../../site-src/validateur/analyze.ts';
import type { CodeErreur, Dependances } from '../app.js';
import { aujourdhui } from '../commun/contexte.js';
import { lireOctets, PLAFOND_CORPS } from '../commun/corps.js';
import { systeme } from '../db.js';
import type { RapportDeValidation } from '../validateur.js';
import { AnalyseRefusee, PLAFOND_XML } from '../validateur-commun.js';
import type { EnvApi } from './authentification.js';
import { erreurApi } from './erreurs.js';
import { OFFRES, type OffreActive, offreActive } from './offres.js';

type Format = 'facturx-pdf' | 'cii' | 'ubl';

/** Identifiants publics des juges (décision 9) : le format dit si le CEN jugeait du CII ou de l'UBL. */
const JUGES: Record<JudgeId, string> = {
  sdk: 'sdk',
  cen: 'schematron-en16931',
  'cen-ubl': 'schematron-en16931',
  facturx: 'schematron-facturx',
  'facturx-basicwl': 'schematron-facturx-basicwl',
  'facturx-extended': 'schematron-facturx-extended',
  'extended-ctc-fr': 'schematron-extended-ctc-fr',
  brfr: 'regles-francaises',
};

const GRAVITES: Record<Severity, string> = {
  fatal: 'erreur',
  warning: 'avertissement',
  tolerated: 'toleree',
};

const PROFILS: Record<ProfileId, string> = {
  en16931: 'EN 16931',
  basicwl: 'BASIC WL',
  extended: 'EXTENDED',
  'extended-ctc-fr': 'EXTENDED-CTC-FR',
};

/** Ce que la route contrôle, dit au client dont le profil n'en fait pas partie. */
const PRIS_EN_CHARGE = 'EN 16931, BASIC WL, EXTENDED, EXTENDED-CTC-FR (CII) et EN 16931 (UBL)';

/** Le libellé d'un profil connu sans jeu de règles officiel (BT-24), d'après son suffixe. */
function libelleHorsRegles(guideline: string): string | undefined {
  if (/:minimum$/i.test(guideline)) return 'MINIMUM';
  if (/:basic$/i.test(guideline)) return 'BASIC';
  return undefined;
}

/**
 * Décompte une validation de la période : `insert … on conflict` atomique, qui n'incrémente pas
 * au-delà du quota. Faux si le quota est déjà atteint.
 */
export async function compterValidation(
  q: Sql,
  entrepriseId: string,
  periode: OffreActive,
  quota: number,
): Promise<boolean> {
  const lignes = await q<{ nombre: number }[]>`
    insert into public.compteurs_validations (entreprise_id, periode_debut, nombre)
    select ${entrepriseId}, ${periode.periodeDebut}::date, 1 where ${quota} > 0
    on conflict (entreprise_id, periode_debut) do update
      set nombre = public.compteurs_validations.nombre + 1
      where public.compteurs_validations.nombre < ${quota}
    returning nombre`;
  return lignes.length > 0;
}

/**
 * Rend une validation décomptée par `compterValidation` : l'analyse n'a pas abouti du fait du serveur
 * (file pleine, échéance, panne). Jamais sous zéro.
 */
export async function rendreValidation(
  q: Sql,
  entrepriseId: string,
  periode: OffreActive,
): Promise<void> {
  await q`
    update public.compteurs_validations set nombre = nombre - 1
     where entreprise_id = ${entrepriseId} and periode_debut = ${periode.periodeDebut}::date
       and nombre > 0`;
}

/** Les secondes que dit `Retry-After` quand la file des analyses est pleine. */
const ATTENTE_FILE_PLEINE = 15;

/** Le type annoncé du fichier : PDF, XML (paramètres admis, `charset=…`), sinon `undefined`. */
function typeDuFichier(entete: string | undefined): 'pdf' | 'xml' | undefined {
  const type = (entete ?? '').split(';')[0]?.trim().toLowerCase();
  if (type === 'application/pdf') return 'pdf';
  if (type === 'application/xml' || type === 'text/xml') return 'xml';
  return undefined;
}

const formatDe = (rapport: RapportDeValidation): Format =>
  rapport.source.kind === 'pdf' ? 'facturx-pdf' : rapport.source.kind === 'ubl' ? 'ubl' : 'cii';

/** Le résumé de la facture lue, montants en chaînes décimales. */
function resumer(facture: Invoice | undefined) {
  if (!facture) return null;
  return {
    numero: facture.id,
    date: facture.issueDate,
    vendeur: facture.seller?.name ?? null,
    acheteur: facture.buyer?.name ?? null,
    total_ttc:
      facture.totals?.taxInclusiveAmount === undefined
        ? null
        : toDecimalString(facture.totals.taxInclusiveAmount, 2),
    devise: facture.currency,
  };
}

/** Le refus d'un fichier illisible, d'après l'erreur de l'analyse. */
function refus(rapport: RapportDeValidation): Response {
  const erreur = rapport.error as { code: string; message: string };
  const details = { motif: erreur.message };
  // Un PDF dont l'analyse n'a pas atteint la pièce jointe : pas de XML Factur-X à juger.
  if (rapport.source.kind === 'pdf' && rapport.document.attachmentName === undefined) {
    return erreurApi(422, 'AUCUN_XML', 'Ce PDF ne porte aucune pièce jointe Factur-X lisible.', {
      details,
    });
  }
  if (erreur.code === 'MALFORMED' || erreur.code === 'TOO_LARGE') {
    return erreurApi(422, 'XML_ILLISIBLE', 'Le XML est mal formé ou refusé.', { details });
  }
  return erreurApi(
    422,
    'FORMAT_INCONNU',
    'Le XML n’est ni une facture CII ni une facture UBL lisible.',
    { details },
  );
}

/** La réponse 200 : verdict, format, profil, facture et contrôles des juges qui se sont prononcés. */
function presenter(rapport: RapportDeValidation) {
  // Un juge qui n'a pas pu s'exécuter est une panne du serveur (règles absentes) : pas un verdict.
  const enPanne = rapport.judges.find((j) => j.status === 'skipped');
  // La note ne porte que le code d'erreur de Saxon (`validateur.ts`), jamais le document.
  if (enPanne) throw new Error(`juge ${enPanne.id} non exécuté (${enPanne.note ?? '?'})`);
  if (rapport.unsupportedProfile) {
    const guideline = rapport.document.guidelineId;
    const libelle = guideline === undefined ? undefined : libelleHorsRegles(guideline);
    return {
      valide: false,
      format: formatDe(rapport),
      profil: libelle ?? null,
      facture: resumer(rapport.facture),
      controles: [
        {
          juge: 'profil',
          valide: false,
          anomalies: [
            {
              regle: 'PROFIL',
              gravite: 'erreur',
              chemin: null,
              message: `Profil ${libelle ?? guideline ?? 'inconnu'} non pris en charge : seuls ${PRIS_EN_CHARGE} sont contrôlés.`,
            },
          ],
        },
      ],
    };
  }
  const controles = rapport.judges
    .filter((j) => j.status === 'ok' || j.status === 'failed')
    .map((j) => {
      const anomalies = j.findings.map((f) => ({
        regle: f.code,
        gravite: GRAVITES[f.severity],
        chemin: f.path ?? null,
        message: f.message,
      }));
      return {
        juge: JUGES[j.id],
        valide: !anomalies.some((a) => a.gravite === 'erreur'),
        anomalies,
      };
    });
  return {
    // Par prudence : un rapport sans juge n'est jamais un fichier valide.
    valide: controles.length > 0 && controles.every((c) => c.valide),
    format: formatDe(rapport),
    profil: rapport.profile ? PROFILS[rapport.profile.id] : null,
    facture: resumer(rapport.facture),
    controles,
  };
}

export function validations(deps: Dependances): Hono<EnvApi> {
  const app = new Hono<EnvApi>();

  app.post('/validations', async (c) => {
    const debut = performance.now();
    const attendu = typeDuFichier(c.req.header('content-type'));
    if (!attendu) {
      return erreurApi(
        415,
        'TYPE',
        'Envoyez le fichier en application/pdf (PDF Factur-X) ou application/xml (CII ou UBL).',
      );
    }
    // Un XML envoyé seul est jugé tel quel : 2 Mio au plus, comme celui qu'un PDF embarque.
    const plafond = attendu === 'xml' ? PLAFOND_XML : PLAFOND_CORPS;
    let octets: Uint8Array;
    try {
      octets = await lireOctets(c.req.raw, plafond);
    } catch (e) {
      if (e instanceof Response && e.status === 413) {
        return erreurApi(
          413,
          'TAILLE',
          attendu === 'xml' ? 'Le fichier XML dépasse 2 Mo.' : 'Le fichier dépasse 10 Mo.',
        );
      }
      throw e;
    }

    const { entrepriseId } = c.get('appelant');
    const periode = await offreActive(deps.sql, entrepriseId, aujourdhui(c.req.raw, deps.config));
    const quota = OFFRES[periode.offre].validations;
    const decompte = await systeme(deps.sql, async (q) => {
      if (await compterValidation(q, entrepriseId, periode, quota)) return undefined;
      const [ligne] = await q<{ nombre: number }[]>`
        select nombre from public.compteurs_validations
         where entreprise_id = ${entrepriseId} and periode_debut = ${periode.periodeDebut}::date`;
      return ligne?.nombre ?? 0;
    });
    if (decompte !== undefined) {
      return erreurApi(402, 'QUOTA_VALIDATIONS', 'Le quota de validations du mois est atteint.', {
        details: { quota, consommees: decompte },
      });
    }

    const journaliser = (format: Format | null, valide: boolean) =>
      console.log(
        JSON.stringify({
          validation: {
            taille: octets.length,
            format,
            valide,
            duree_ms: Math.round(performance.now() - debut),
          },
        }),
      );

    // Le type annoncé et le contenu doivent s'accorder : un PDF annoncé qui n'en est pas un ne porte
    // pas de XML, un XML annoncé qui est un PDF n'est pas du XML.
    const pdf = looksLikePdf(octets);
    let erreur: { statut: 422; code: CodeErreur; message: string } | undefined;
    if (attendu === 'pdf' && !pdf) {
      erreur = { statut: 422, code: 'AUCUN_XML', message: 'Ce fichier n’est pas un PDF.' };
    } else if (attendu === 'xml' && pdf) {
      erreur = {
        statut: 422,
        code: 'XML_ILLISIBLE',
        message: 'Ce fichier est un PDF, pas un XML.',
      };
    }
    if (erreur) {
      journaliser(null, false);
      return erreurApi(erreur.statut, erreur.code, erreur.message);
    }

    let rapport: RapportDeValidation;
    let reponse: ReturnType<typeof presenter> | undefined;
    try {
      rapport = await deps.validateur.analyser({ filename: '', bytes: octets });
      if (!rapport.error) reponse = presenter(rapport);
    } catch (e) {
      // Le serveur n'a pas jugé le fichier : la validation n'est pas consommée.
      await systeme(deps.sql, (q) => rendreValidation(q, entrepriseId, periode));
      journaliser(null, false);
      if (e instanceof AnalyseRefusee && e.motif === 'FILE_PLEINE') {
        return erreurApi(
          429,
          'LIMITE',
          'Trop de validations en cours : réessayez dans quelques secondes.',
          { details: { retry_apres: ATTENTE_FILE_PLEINE } },
        );
      }
      if (e instanceof AnalyseRefusee && e.motif === 'DELAI') {
        return erreurApi(422, 'DELAI', 'L’analyse du fichier a dépassé 20 secondes.');
      }
      throw e;
    }
    if (!reponse) {
      journaliser(null, false);
      return refus(rapport);
    }
    journaliser(reponse.format, reponse.valide);
    return c.json(reponse);
  });

  return app;
}
