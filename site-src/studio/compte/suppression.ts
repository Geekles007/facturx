/**
 * Supprimer le compte en deux temps (spec § 12) : l'export d'abord, imposé, puis la demande, que
 * la route `POST /serveur/compte/suppression` enregistre. Pendant les 30 jours de grâce, le compte ne sert
 * plus qu'à exporter et à annuler (`emettre`, `importer` et `relancer` répondent 403 `SUPPRESSION`,
 * et le Studio n'ouvre que l'écran d'annulation) ; au-delà, la purge de la nuit efface tout, et
 * l'annulation est refusée (409 `SUPPRESSION`).
 *
 * L'export qui ouvre la demande est celui de cette page, réussi : son téléchargement a été lancé
 * sans erreur (`telechargerExport` le retient ici). Un rechargement repart sans export.
 *
 * Chargé par `import()` avec le reste du compte ; `export.ts`, son propre fragment, y retient
 * l'export réussi.
 */

import { formatDate, t } from '../i18n.js';
import { store, ui } from '../store.js';
import { estReseau, panneAnonyme, reactionDe } from './erreurs.js';
import { ErreurServeur, serveurHttp } from './serveur.js';
import { aujourdhuiParis, sessionRefusee } from './suivi.js';

/** Le délai de grâce d'une suppression (spec § 12), en jours : celui du serveur et de la purge. */
export const DELAI_GRACE_JOURS = 30;

const JOUR_MS = 86_400_000;

/** Ce que l'archive d'un export contient de factures, et ce qui lui manque de leurs PDF. */
export interface ContenuExport {
  factures: number;
  pdfManquants: number;
}

/** L'export réussi pendant cette session, s'il y en a eu un : sa date (ISO) et son contenu. */
let exportFait: (ContenuExport & { exportFaitLe: string }) | undefined;

/**
 * Retient qu'un export vient d'aboutir, avec ce que l'archive contient : la suppression peut se
 * demander, et sa confirmation dira ce qui manque à l'archive.
 */
export function retenirExport(contenu: ContenuExport = { factures: 0, pdfManquants: 0 }): void {
  exportFait = { exportFaitLe: new Date().toISOString(), ...contenu };
}

/** Ce que cette session sait de l'export, s'il a abouti : sa date, ses factures, ses PDF manquants. */
export function exportDeLaSession(): Partial<ContenuExport> & { exportFaitLe?: string } {
  return exportFait ? { ...exportFait } : {};
}

/**
 * Les factures du compte qui ne sont pas dans une archive qui en contenait `exportees` : celles
 * émises (ou importées) depuis l'export, ici ou ailleurs. Compté sur le serveur, sans dépendre de
 * l'horloge de ce navigateur. Lève si le serveur ne répond pas.
 */
export async function facturesHorsDeLArchive(exportees: number): Promise<number> {
  const entrepriseId = store.get().ui.compte?.entrepriseId;
  if (!entrepriseId) return 0;
  let ids: unknown[];
  try {
    ids = await serveurHttp().listerFactures.tout({ colonnes: ['id'] });
  } catch {
    throw new Error(t.compte.suppression.reseau);
  }
  return Math.max(0, ids.length - exportees);
}

/** Vrai seulement si un export a abouti pendant cette session : sans lui, pas de demande. */
export function peutSupprimer(etat: { exportFaitLe?: string | undefined }): boolean {
  return typeof etat.exportFaitLe === 'string' && etat.exportFaitLe !== '';
}

/** Le jour (à Paris, `AAAA-MM-JJ`) où la purge peut effacer le compte : 30 jours après la demande. */
export function datePurge(demandeeLe: string): string {
  return aujourdhuiParis(new Date(Date.parse(demandeeLe) + DELAI_GRACE_JOURS * JOUR_MS));
}

/** Le jour d'une date ISO, à Paris, dans la langue de l'interface. */
const jourDe = (iso: string): string => formatDate(aujourdhuiParis(new Date(iso)));

/** Le refus du serveur, en une phrase de l'interface. */
function refus(erreur: unknown): Error {
  const phrases = t.compte.suppression;
  if (!(erreur instanceof ErreurServeur) || estReseau(erreur)) return new Error(phrases.reseau);
  if (erreur.status === 401) {
    sessionRefusee(401);
    return new Error(phrases.session);
  }
  // Une annulation trop tardive : la purge a pu commencer.
  if (erreur.status === 409 && erreur.code === 'SUPPRESSION') {
    const details = erreur.details as { suppressionDemandeeLe?: unknown } | undefined;
    const le = details?.suppressionDemandeeLe;
    return new Error(
      typeof le === 'string' && !Number.isNaN(Date.parse(le))
        ? phrases.tropTard(jourDe(le))
        : phrases.tropTardSansDate,
    );
  }
  // Une panne hors du serveur du compte (passerelle, processus arrêté) ne dit rien de plus qu'une
  // absence.
  if (panneAnonyme(erreur, ['INTERNE'])) return new Error(phrases.reseau);
  const r = reactionDe(erreur);
  return new Error(r.kind === 'message' ? r.texte : t.compte.erreurs.inconnue);
}

/**
 * Demande ou annule la suppression ; rend la date de la demande en vigueur après l'appel, ou rien.
 * Lève une erreur dont le message est la phrase de l'interface.
 */
async function supprimerCompte(action: 'demander' | 'annuler'): Promise<string | undefined> {
  let reponse: { suppressionDemandeeLe?: unknown };
  try {
    reponse = await serveurHttp().suppressionDuCompte(action);
  } catch (e) {
    throw refus(e);
  }
  const le = reponse?.suppressionDemandeeLe;
  const date = typeof le === 'string' ? le : undefined;
  const compte = store.get().ui.compte;
  if (compte) ui({ compte: { ...compte, suppressionDemandeeLe: date } });
  return date;
}

/**
 * Demande la suppression du compte : rend sa date (une seconde demande ne la repousse pas). À
 * n'appeler qu'après un export réussi (`peutSupprimer`), et la confirmation de l'utilisateur.
 */
export async function demanderSuppression(): Promise<string> {
  const date = await supprimerCompte('demander');
  if (!date) throw new Error(t.compte.erreurs.inconnue);
  return date;
}

/** Annule la suppression demandée ; passé 30 jours, le serveur refuse, et l'erreur le dit. */
export async function annulerSuppression(): Promise<void> {
  await supprimerCompte('annuler');
}
