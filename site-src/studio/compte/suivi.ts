/**
 * Le suivi des factures du compte : la liste avec leur statut de paiement, les paiements et les
 * relances d'une facture, l'enregistrement et l'annulation d'un paiement, le PDF, et le tableau de
 * bord (ses chiffres par devise, les factures en retard, les échéances proches).
 *
 * La base calcule : statut, encaissé, avoirs et reste dû viennent de la vue `suivi_factures`
 * (migration 000300, `GET /serveur/donnees/suivi`), les chiffres du tableau de bord de
 * `tableau_de_bord` (migration 000800, une ligne par devise, `GET /serveur/donnees/tableau`), jamais
 * d'une addition faite ici. Les écritures passent par les règles de la base (déclencheurs de la
 * migration 000200, refus `REGLE` du serveur) : un paiement ne dépasse pas le reste dû, ne vise pas
 * un avoir ni une date future, et ne vise jamais la facture d'une autre entreprise (404, sans rien
 * en révéler) ; une annulation pose `annule_le` à l'heure du serveur, une seule fois. Leurs refus
 * deviennent des phrases de l'interface (`t.compte.suivi.erreurs`), jamais des exceptions : les
 * écritures rendent un `Resultat`. Les lectures lèvent une `ErreurSuivi`, dont le message est déjà
 * une phrase de l'interface.
 *
 * Montants en centimes, comme en base. Chargé par `import()` avec le reste du compte.
 */

import { t } from '../i18n.js';
import { type InputError, parseScaled } from '../model.js';
import { store, ui } from '../store.js';
import { echecDe } from './erreurs.js';
import { ajouterJours } from './periode.js';
import { ErreurServeur, type FiltresDeSuivi, type Serveur, serveurHttp } from './serveur.js';

export type Statut = 'payee' | 'a_rembourser' | 'en_retard' | 'payee_en_partie' | 'a_payer';

/** Les statuts, dans l'ordre où le filtre les propose : du plus courant au plus rare. */
export const STATUTS: readonly Statut[] = [
  'a_payer',
  'payee_en_partie',
  'en_retard',
  'payee',
  'a_rembourser',
];

export type Moyen = 'virement' | 'cheque' | 'especes' | 'carte' | 'prelevement' | 'autre';
export const MOYENS: readonly Moyen[] = [
  'virement',
  'cheque',
  'especes',
  'carte',
  'prelevement',
  'autre',
];

/** Une ligne de `suivi_factures`, en camelCase : une facture qui n'est pas un avoir. */
export interface LigneSuivi {
  factureId: string;
  entrepriseId: string;
  numero: string;
  typeCode: string;
  dateEmission: string;
  dateEcheance: string | null;
  clientId: string | null;
  clientNom: string;
  clientEmail: string | null;
  devise: string;
  ht: number;
  ttc: number;
  netAPayer: number;
  /** Les paiements non annulés. */
  encaisse: number;
  /** Le TTC des avoirs qui citent la facture. */
  avoirs: number;
  /** `netAPayer − encaisse − avoirs` ; négatif quand on a trop reçu. */
  resteDu: number;
  statut: Statut;
  /** L'âge de l'échéance, pour une facture `en_retard` seulement. */
  joursRetard: number | null;
}

export interface Paiement {
  id: string;
  factureId: string;
  date: string;
  montant: number;
  moyen: Moyen;
  note: string | null;
  creeLe: string;
  /** L'heure de l'annulation, posée par le serveur ; rien pour un paiement actif. */
  annuleLe: string | null;
}

export interface Relance {
  id: string;
  factureId: string;
  niveau: number;
  envoyeeLe: string;
  destinataire: string;
  objet: string;
  /** `envoyee` : le service d'envoi l'a acceptée (rien ne dit qu'elle a été lue). */
  etat: 'envoyee' | 'refusee';
  /**
   * Consignée `envoyee` sans identifiant de message : le service d'envoi n'a pas répondu à temps.
   * Elle est peut-être partie, et elle compte dans les limites comme une relance envoyée.
   */
  incertaine: boolean;
}

export interface FiltresSuivi {
  statut?: Statut | undefined;
  clientId?: string | undefined;
  /** Bornes de la date d'émission, incluses (`AAAA-MM-JJ`). */
  debut?: string | undefined;
  fin?: string | undefined;
}

/** L'issue d'une écriture : faite, ou refusée avec la phrase à afficher. */
export type Resultat = { ok: true } | { ok: false; message: string };

/** Une lecture qui n'a pas abouti ; le message est une phrase de l'interface. */
export class ErreurSuivi extends Error {
  override name = 'ErreurSuivi';
  /**
   * Ce que l'appelant peut en faire sans lire la phrase : `PDF_INDISPONIBLE`, un fichier absent du
   * stockage, qu’un nouvel essai ne fera pas revenir.
   */
  readonly code: 'PDF_INDISPONIBLE' | undefined;
  constructor(message: string, code?: 'PDF_INDISPONIBLE') {
    super(message);
    this.code = code;
  }
}

// ---------- erreurs ----------

/** Un échec, dans la forme que rendait PostgREST : la règle de la base, l'état SQL (`echecDe`). */
interface Echec {
  code?: string | undefined;
  message?: string | undefined;
}

/**
 * La phrase de l'interface pour un échec de statut `statut` (0 : pas de réponse). Les règles que
 * lèvent les déclencheurs des paiements (`PAIEMENT_…`) ont chacune la leur ; 42501 est le refus de
 * droits (une facture introuvable : d'une autre entreprise, ou plus du tout de droits). Ne lève
 * jamais.
 */
export function messageDErreur(echec: Echec | null | undefined, statut: number): string {
  const phrases = t.compte.suivi.erreurs;
  const message = echec?.message ?? '';
  if (statut === 401) return phrases.session;
  switch (message) {
    case 'PAIEMENT_EXCESSIF':
      return phrases.excessif;
    case 'PAIEMENT_DATE':
      return phrases.date;
    case 'PAIEMENT_AVOIR':
      return phrases.avoir;
    case 'PAIEMENT_ANNULATION':
      return phrases.annulation;
  }
  if (echec?.code === '42501' || statut === 403) return phrases.droits;
  if (statut === 0) return phrases.reseau;
  if (statut >= 500) return phrases.serveur;
  // Contraintes de la table (montant positif, moyen connu) ou valeur illisible (date, identifiant).
  if (echec?.code === '23514' || echec?.code === '22P02' || echec?.code === '22007')
    return phrases.invalide;
  return phrases.autre;
}

/**
 * La session est refusée (401) : comme pour l'émission, le Studio la dit expirée et ouvre la
 * connexion ; la saisie en cours reste où elle est. Sert aussi à la relance.
 */
export function sessionRefusee(statut: number): void {
  if (statut !== 401) return;
  const compte = store.get().ui.compte;
  if (compte) ui({ compte: { ...compte, session: 'expiree' }, connexion: 'connexion' });
}

/** Le refus d'une écriture, dit ; une exception qui n'est pas un refus du serveur : `messageDe`. */
function refus(erreur: unknown): Resultat {
  if (!(erreur instanceof ErreurServeur)) return { ok: false, message: messageDe(erreur) };
  sessionRefusee(erreur.status);
  return { ok: false, message: messageDErreur(echecDe(erreur), erreur.status) };
}

/** L'échec d'une lecture, levé. */
function echecDeLecture(echec: Echec | null | undefined, statut: number): ErreurSuivi {
  sessionRefusee(statut);
  return new ErreurSuivi(messageDErreur(echec, statut));
}

/**
 * Les lignes d'une facture (paiements, relances) : aucune pour une facture introuvable (404, une
 * autre entreprise), comme la RLS les filtrait.
 */
async function lignesDeFacture<T>(lire: () => Promise<T[]>): Promise<T[]> {
  return lecture(() =>
    lire().catch((e: unknown) => {
      if (e instanceof ErreurServeur && e.status === 404) return [];
      throw e;
    }),
  );
}

/** `lire`, dont un refus du serveur devient une `ErreurSuivi`. */
async function lecture<T>(lire: () => Promise<T>): Promise<T> {
  try {
    return await lire();
  } catch (e) {
    if (e instanceof ErreurServeur) throw echecDeLecture(echecDe(e), e.status);
    throw e;
  }
}

// ---------- contexte ----------

/**
 * Le client du serveur, pour le compte connecté ; sans compte, rien ne part. Le serveur ne lit que
 * l'entreprise de la session.
 */
function contexte(): Serveur {
  if (!store.get().ui.compte?.entrepriseId)
    throw new ErreurSuivi(t.compte.suivi.erreurs.sansCompte);
  return serveurHttp();
}

/** Aujourd'hui à Paris (`AAAA-MM-JJ`), comme la base le compte pour les dates des paiements. */
export function aujourdhuiParis(maintenant = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(maintenant);
}

// ---------- montants ----------

/**
 * Le montant saisi, en centimes, lu par l'analyseur de l'éditeur (`parseScaled`, deux décimales) :
 * un montant vide, illisible, nul ou négatif est refusé ici, avec sa phrase, sans appel au serveur.
 */
export function lireMontant(
  texte: string,
): { ok: true; montant: number } | { ok: false; message: string } {
  const phrases = t.compte.suivi.montant;
  const erreurs: InputError[] = [];
  const montant = parseScaled(texte, 2, 'montant', erreurs);
  const erreur = erreurs[0];
  if (erreur?.kind === 'decimals') return { ok: false, message: phrases.decimales };
  if (erreur?.kind === 'negative') return { ok: false, message: phrases.positif };
  if (erreur) return { ok: false, message: phrases.illisible };
  if (montant === undefined) return { ok: false, message: phrases.vide };
  if (montant <= 0) return { ok: false, message: phrases.positif };
  return { ok: true, montant };
}

/** Un montant en centimes, tel qu'on le saisit dans la langue de l'interface (`1234,56`). */
export function montantSaisi(centimes: number): string {
  const abs = Math.abs(centimes);
  const signe = centimes < 0 ? '-' : '';
  const decimales = String(abs % 100).padStart(2, '0');
  return `${signe}${Math.trunc(abs / 100)}${t.lang === 'fr' ? ',' : '.'}${decimales}`;
}

// ---------- lectures ----------

interface LigneVue {
  facture_id: string;
  entreprise_id: string;
  numero: string;
  type_code: string;
  date_emission: string;
  date_echeance: string | null;
  client_id: string | null;
  client_nom: string;
  client_email: string | null;
  devise: string;
  ht: number | string;
  ttc: number | string;
  net_a_payer: number | string;
  encaisse: number | string;
  avoirs: number | string;
  reste_du: number | string;
  statut: Statut;
  jours_retard: number | null;
}

const versLigne = (l: LigneVue): LigneSuivi => ({
  factureId: l.facture_id,
  entrepriseId: l.entreprise_id,
  numero: l.numero,
  typeCode: l.type_code,
  dateEmission: l.date_emission,
  dateEcheance: l.date_echeance,
  clientId: l.client_id,
  clientNom: l.client_nom,
  clientEmail: l.client_email,
  devise: l.devise,
  // `bigint` : un nombre JSON, ou un texte selon le réglage du serveur.
  ht: Number(l.ht),
  ttc: Number(l.ttc),
  netAPayer: Number(l.net_a_payer),
  encaisse: Number(l.encaisse),
  avoirs: Number(l.avoirs),
  resteDu: Number(l.reste_du),
  statut: l.statut,
  joursRetard: l.jours_retard === null ? null : Number(l.jours_retard),
});

/** Les filtres de la liste, dans la requête du serveur : seuls ceux qui sont renseignés. */
export function filtrer(f: FiltresSuivi): FiltresDeSuivi {
  return {
    ...(f.statut ? { statut: [f.statut] } : {}),
    ...(f.clientId ? { client_id: f.clientId } : {}),
    ...(f.debut ? { debut: f.debut } : {}),
    ...(f.fin ? { fin: f.fin } : {}),
  };
}

/** Toutes les lignes de la vue que `filtres` retiennent, dans leur ordre, page par page. */
async function lignesDeLaVue(filtres: FiltresDeSuivi): Promise<LigneSuivi[]> {
  const serveur = contexte();
  const lignes = await lecture(() => serveur.listerSuivi.tout(filtres));
  return (lignes as unknown as LigneVue[]).map(versLigne);
}

/**
 * Les factures de l'entreprise (avoirs exceptés : ils n'ont pas de statut de paiement), filtrées,
 * la plus récemment émise d'abord (puis par numéro décroissant).
 */
export function listerSuivi(f: FiltresSuivi): Promise<LigneSuivi[]> {
  return lignesDeLaVue({ ...filtrer(f), ordre: 'emission' });
}

/** La ligne de suivi d'une facture, relue ; rien si elle n'en a pas (un avoir, une autre entreprise). */
export async function ligneSuivi(factureId: string): Promise<LigneSuivi | undefined> {
  const serveur = contexte();
  const { lignes } = await lecture(() => serveur.listerSuivi({ facture_id: factureId }));
  const [l] = lignes as unknown as LigneVue[];
  return l ? versLigne(l) : undefined;
}

/** Les paiements actifs d'abord, du plus ancien au plus récent, puis les annulés, dans le même ordre. */
export function ordonnerPaiements(paiements: readonly Paiement[]): Paiement[] {
  const chrono = (a: Paiement, b: Paiement) =>
    a.date.localeCompare(b.date) || a.creeLe.localeCompare(b.creeLe);
  return [
    ...paiements.filter((p) => p.annuleLe === null).sort(chrono),
    ...paiements.filter((p) => p.annuleLe !== null).sort(chrono),
  ];
}

interface LignePaiement {
  id: string;
  facture_id: string;
  date: string;
  montant: number | string;
  moyen: Moyen;
  note: string | null;
  cree_le: string;
  annule_le: string | null;
}

/** Les paiements de la facture, annulés compris (ils restent visibles, barrés). */
export async function paiementsDe(factureId: string): Promise<Paiement[]> {
  const serveur = contexte();
  const lignes = await lignesDeFacture(() => serveur.listerPaiements(factureId));
  return ordonnerPaiements(
    (lignes as unknown as LignePaiement[]).map((l) => ({
      id: l.id,
      factureId: l.facture_id,
      date: l.date,
      montant: Number(l.montant),
      moyen: l.moyen,
      note: l.note,
      creeLe: l.cree_le,
      annuleLe: l.annule_le,
    })),
  );
}

interface LigneRelance {
  id: string;
  facture_id: string;
  niveau: number;
  envoyee_le: string;
  destinataire: string;
  objet: string;
  message_id: string | null;
  etat: 'envoyee' | 'refusee';
}

/** Les relances de la facture, la plus récente d'abord. */
export async function relancesDe(factureId: string): Promise<Relance[]> {
  const serveur = contexte();
  const lignes = await lignesDeFacture(() => serveur.listerRelances(factureId));
  return (lignes as unknown as LigneRelance[]).map((l) => ({
    id: l.id,
    factureId: l.facture_id,
    niveau: l.niveau,
    envoyeeLe: l.envoyee_le,
    destinataire: l.destinataire,
    objet: l.objet,
    etat: l.etat,
    incertaine: l.etat === 'envoyee' && l.message_id === null,
  }));
}

// ---------- tableau de bord ----------

/**
 * Les cinq chiffres du tableau de bord pour une devise (spec § 8), en centimes de cette devise :
 * jamais additionnés à ceux d'une autre.
 */
export interface ChiffresDevise {
  devise: string;
  /** Le HT des factures émises dans la période, moins celui des avoirs émis dans la période. */
  factureHt: number;
  /** Les paiements non annulés datés de la période. */
  encaisse: number;
  /** À date, quelle que soit la période : la somme des restes dus positifs. */
  resteAEncaisser: number;
  /** À date : le reste dû des factures en retard, et leur nombre. */
  retardMontant: number;
  retardNombre: number;
}

interface LigneTableau {
  devise: string;
  facture_ht: number | string;
  encaisse: number | string;
  reste_a_encaisser: number | string;
  retard_montant: number | string;
  retard_nombre: number | string;
}

/** Les échéances que le tableau de bord montre : celles des 15 prochains jours, aujourd'hui compris. */
export const ECHEANCES_JOURS = 15;

/**
 * Les chiffres du tableau de bord sur la période `[debut, fin]` (`AAAA-MM-JJ`, bornes incluses) :
 * une ligne par devise présente, telle que `tableau_de_bord` la calcule, rangée par code de devise.
 * Aucune ligne quand rien n'est à montrer.
 */
export async function tableauDeBord(debut: string, fin: string): Promise<ChiffresDevise[]> {
  const serveur = contexte();
  // La fonction ne lit que l'entreprise du compte : la RLS s'y applique (`security invoker`).
  const { lignes } = await lecture(() => serveur.lireTableau({ debut, fin }));
  return (lignes as LigneTableau[]).map((l) => ({
    devise: l.devise,
    // `bigint` : un nombre JSON, ou un texte selon le réglage du serveur.
    factureHt: Number(l.facture_ht),
    encaisse: Number(l.encaisse),
    resteAEncaisser: Number(l.reste_a_encaisser),
    retardMontant: Number(l.retard_montant),
    retardNombre: Number(l.retard_nombre),
  }));
}

/** La devise du compte : celle du profil de l'entreprise (`devise`), ou l'EUR. */
export function deviseDuCompte(devise = store.get().company.defaults.currency): string {
  // Un profil enregistré avant que la devise n'y soit n'en a pas : l'EUR, là aussi.
  return devise?.trim() || 'EUR';
}

/**
 * Les chiffres dans l'ordre de l'affichage : la devise du compte d'abord, puis les autres par code.
 * La devise du compte est toujours là : sans ligne pour elle (rien à montrer, ou aucune ligne du
 * tout), elle vaut zéro partout. Les lignes de la base passent telles quelles : rien n'est
 * additionné, converti ni recalculé.
 */
export function chiffresParDevise(
  lignes: readonly ChiffresDevise[],
  devise: string,
): ChiffresDevise[] {
  const duCompte = lignes.find((l) => l.devise === devise) ?? {
    devise,
    factureHt: 0,
    encaisse: 0,
    resteAEncaisser: 0,
    retardMontant: 0,
    retardNombre: 0,
  };
  const autres = lignes
    .filter((l) => l.devise !== devise)
    .sort((a, b) => a.devise.localeCompare(b.devise));
  return [duCompte, ...autres];
}

/** Les factures en retard, la plus en retard d'abord (la vue en donne les jours, à la date de Paris). */
export function facturesEnRetard(): Promise<LigneSuivi[]> {
  return lignesDeLaVue({ statut: ['en_retard'], ordre: 'retard' });
}

/**
 * Les échéances des 15 prochains jours : les factures à payer ou payées en partie dont l'échéance
 * tombe dans `[aujourdhui, aujourdhui + 15]` (`aujourdhui` : la date de Paris), la plus proche
 * d'abord. Une échéance passée est un retard, pas une échéance.
 */
export function echeancesProches(aujourdhui: string): Promise<LigneSuivi[]> {
  return lignesDeLaVue({
    statut: ['a_payer', 'payee_en_partie'],
    echeance_debut: aujourdhui,
    echeance_fin: ajouterJours(aujourdhui, ECHEANCES_JOURS),
    ordre: 'echeance',
  });
}

// ---------- écritures ----------

/**
 * Enregistre un paiement. Un montant qui n'est pas un nombre entier positif de centimes est refusé
 * ici, sans appel ; le reste (reste dû, date, avoir, entreprise) est jugé par la base. Ne lève pas.
 */
export async function enregistrerPaiement(p: {
  factureId: string;
  date: string;
  montant: number;
  moyen: Moyen;
  note?: string | undefined;
}): Promise<Resultat> {
  if (!Number.isSafeInteger(p.montant) || p.montant <= 0)
    return { ok: false, message: t.compte.suivi.montant.positif };
  try {
    await contexte().enregistrerPaiement(p.factureId, {
      date: p.date,
      montant: p.montant,
      moyen: p.moyen,
      note: p.note?.trim() || null,
    });
    return { ok: true };
  } catch (erreur) {
    return refus(erreur);
  }
}

/**
 * « Marquer comme payée » : enregistre `attendu`, le reste dû que l'utilisateur a vu et confirmé, à
 * la date `aujourdhui`. Le reste dû est d'abord relu dans la base : s'il n'est plus `attendu` (un
 * paiement ou un avoir enregistré ailleurs entre-temps), rien ne part, et le Studio le dit — jamais
 * un autre montant que celui confirmé. Une facture qui n'a plus rien à payer n'appelle rien non plus.
 * Le moyen n'est pas demandé : `autre`. Ne lève pas.
 */
export async function marquerPayee(
  factureId: string,
  aujourdhui: string,
  attendu: number,
): Promise<Resultat> {
  let ligne: LigneSuivi | undefined;
  try {
    ligne = await ligneSuivi(factureId);
  } catch (erreur) {
    return { ok: false, message: messageDe(erreur) };
  }
  const erreurs = t.compte.suivi.erreurs;
  if (!ligne) return { ok: false, message: erreurs.introuvable };
  if (ligne.resteDu <= 0) return { ok: false, message: erreurs.rienAPayer };
  if (ligne.resteDu !== attendu) return { ok: false, message: erreurs.resteChange };
  return enregistrerPaiement({ factureId, date: aujourdhui, montant: attendu, moyen: 'autre' });
}

/**
 * Annule le paiement `id`, et lui seul : `annule_le` passe de rien à l'heure du serveur (que le
 * déclencheur impose). Un paiement déjà annulé (409 `REGLE`, `DEJA_ANNULE`), ou introuvable (404), ne
 * bouge pas : c'est un message, pas une erreur. Ne lève pas.
 */
export async function annulerPaiement(id: string): Promise<Resultat> {
  try {
    await contexte().annulerPaiement(id);
    return { ok: true };
  } catch (erreur) {
    const deja =
      erreur instanceof ErreurServeur &&
      (erreur.status === 404 || echecDe(erreur).message === 'DEJA_ANNULE');
    return deja ? { ok: false, message: t.compte.suivi.erreurs.dejaAnnule } : refus(erreur);
  }
}

/**
 * Ce que lève `fetch` quand la requête n'a pas pu partir ou revenir, selon le navigateur : Chrome
 * (« Failed to fetch »), Firefox (« NetworkError… »), Safari (« Load failed »), Node (« fetch
 * failed »). Toujours un `TypeError`, mais toute `TypeError` n'en est pas une.
 */
const ERREUR_RESEAU =
  /failed to fetch|networkerror|load failed|fetch failed|network request failed/i;

/**
 * La phrase d'une exception attrapée : la sienne si c'est une `ErreurSuivi`, celle du réseau pour
 * un `fetch` qui n'a pas abouti ; toute autre (une erreur du Studio) n'est pas dite « réseau » : un
 * message générique, et le détail dans la console.
 */
export function messageDe(erreur: unknown): string {
  if (erreur instanceof ErreurSuivi) return erreur.message;
  if (erreur instanceof TypeError && ERREUR_RESEAU.test(erreur.message))
    return t.compte.suivi.erreurs.reseau;
  console.error(erreur);
  return t.compte.suivi.erreurs.inattendue;
}

// ---------- PDF ----------

/** Les URL signées des PDF valent 60 secondes : le temps de les lire, pas de les partager. */
export const DUREE_URL_PDF_S = 60;

/**
 * L'URL signée (60 secondes) du PDF de la facture, que le serveur donne pour le chemin enregistré
 * avec elle. Une facture sans fichier déposé : « PDF indisponible ».
 */
export async function urlPdf(factureId: string): Promise<string> {
  const serveur = contexte();
  try {
    return (await serveur.urlPdf(factureId)).url;
  } catch (e) {
    if (e instanceof ErreurServeur && e.status === 404) {
      const raison = (e.details as { raison?: unknown } | undefined)?.raison;
      if (raison === 'PDF_INDISPONIBLE')
        throw new ErreurSuivi(t.compte.suivi.erreurs.pdfIndisponible, 'PDF_INDISPONIBLE');
      throw new ErreurSuivi(t.compte.suivi.erreurs.introuvable);
    }
    if (e instanceof ErreurServeur) throw echecDeLecture(echecDe(e), e.status);
    throw e;
  }
}

/** Le PDF de la facture, lu par son URL signée. */
export async function pdfDe(factureId: string): Promise<Blob> {
  const url = await urlPdf(factureId);
  let reponse: Response;
  try {
    reponse = await fetch(url);
  } catch {
    throw new ErreurSuivi(t.compte.suivi.erreurs.reseau);
  }
  if (!reponse.ok) {
    // Effacé entre la signature et la lecture : le stockage répond 404.
    if (reponse.status === 404)
      throw new ErreurSuivi(t.compte.suivi.erreurs.pdfIndisponible, 'PDF_INDISPONIBLE');
    throw echecDeLecture(undefined, reponse.status);
  }
  const octets = await reponse.arrayBuffer();
  return new Blob([octets], { type: 'application/pdf' });
}
