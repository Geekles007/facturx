/**
 * Le validateur de `POST /v1/validations`, isolé dans un travailleur (`validateur-travailleur.ts`) :
 * Saxon-JS juge en mode synchrone, et un gros CII (1,2 Mo : 25 s ; 2,4 Mo : 89 s) bloquerait sinon la
 * boucle d'événements, donc le Studio, `/v1` et le contrôle de santé.
 *
 * Un seul travailleur, qui charge les jeux de règles dès son démarrage ; une analyse à la fois. Les
 * analyses suivantes attendent dans une file bornée (`fileMax`, 3) : au-delà, `analyser` rejette
 * aussitôt par `AnalyseRefusee('FILE_PLEINE')`. Chaque analyse a une échéance (`echeanceMs`, 20 s)
 * comptée à son envoi au travailleur : dépassée, le travailleur est arrêté (`terminate`, seul moyen
 * d'interrompre un calcul synchrone), un neuf démarre et recharge les règles, et l'analyse rejette
 * par `AnalyseRefusee('DELAI')`. Un travailleur qui s'arrête de lui-même (mémoire, plantage) fait
 * rejeter l'analyse en cours par une erreur ordinaire (un 500), et est remplacé de même.
 *
 * Le travailleur ne démarre qu'à la première demande (`prechauffer` ou `analyser`) : un processus qui
 * ne valide rien (les tests des autres routes) ne le paie pas. Au repos, il ne retient pas le
 * processus (`unref`).
 */
import { Worker } from 'node:worker_threads';
import type { RapportDeValidation, ValidateurDeFichiers } from './validateur.js';
import { AnalyseRefusee } from './validateur-commun.js';
import type {
  DemandeAnalyse,
  ErreurTransmise,
  MessageTravailleur,
} from './validateur-travailleur.js';

/** L'échéance d'une analyse en production. */
export const ECHEANCE_MS = 20_000;

/** Les analyses qui peuvent attendre leur tour, en production (celle en cours non comptée). */
export const FILE_MAX = 3;

export interface OptionsIsole {
  /** L'échéance d'une analyse, en millisecondes : `ECHEANCE_MS` par défaut. */
  echeanceMs?: number;
  /** Les analyses en attente au plus : `FILE_MAX` par défaut. */
  fileMax?: number;
  /** Le script du travailleur : `scriptDuTravailleur()` par défaut (le bundle de `dist/`). */
  script?: URL;
}

/**
 * Le script du travailleur, à côté du module qui le lance : `dist/validateur-travailleur.js`, que tsup
 * construit comme point d'entrée (`tsup.config.ts`). Le code de ce module peut finir dans un morceau
 * partagé (`dist/chunk-….js`) : c'est le même dossier. Sous Vitest (sources TypeScript), les tests
 * passent le script qu'ils ont fait construire (`test/construire-travailleur.ts`).
 */
export function scriptDuTravailleur(base: string = import.meta.url): URL {
  return new URL('./validateur-travailleur.js', base);
}

interface Tache {
  fichier: { filename: string; bytes: Uint8Array };
  resoudre: (rapport: RapportDeValidation) => void;
  rejeter: (e: unknown) => void;
}

interface Travailleur {
  worker: Worker;
  /** Résolue quand les règles sont chargées ; rejetée si elles manquent. */
  pret: Promise<void>;
  /** Vrai une fois `pret` réglée, dans un sens ou dans l'autre. */
  regle: boolean;
}

/** Une erreur du travailleur, refaite d'un côté du fil à l'autre. */
function refaire(e: ErreurTransmise): Error {
  const erreur = new Error(e.message);
  erreur.name = e.nom;
  if (e.code !== undefined) (erreur as { code?: unknown }).code = e.code;
  if (e.pile !== undefined) erreur.stack = e.pile;
  return erreur;
}

export function creerValidateurIsole(
  dossier: string,
  options: OptionsIsole = {},
): ValidateurDeFichiers & { fermer(): Promise<void> } {
  const echeanceMs = options.echeanceMs ?? ECHEANCE_MS;
  const fileMax = options.fileMax ?? FILE_MAX;
  const script = options.script ?? scriptDuTravailleur();

  const file: Tache[] = [];
  let travailleur: Travailleur | undefined;
  let enCours: { tache: Tache; id: number; minuterie: NodeJS.Timeout } | undefined;
  let prochainId = 0;
  let ferme = false;

  /** Retire le travailleur `t` (arrêté, ou à arrêter) ; l'analyse en cours rejette par `motif`. */
  const abandonner = (t: Travailleur, motif: unknown) => {
    if (travailleur !== t) return;
    travailleur = undefined;
    void t.worker.terminate();
    const courante = enCours;
    enCours = undefined;
    if (courante) {
      clearTimeout(courante.minuterie);
      courante.tache.rejeter(motif);
    }
    // Un neuf, qui recharge les règles, pour la suite de la file (ou la prochaine demande).
    if (!ferme) {
      demarrer();
      void pomper();
    }
  };

  /**
   * Un travailleur retient le processus tant qu'il a à faire (règles à charger, analyse en cours ou en
   * attente), plus ensuite : au repos, il ne l'empêche pas de s'arrêter.
   */
  const ajuster = (t: Travailleur) => {
    if (t.regle && !enCours && file.length === 0) t.worker.unref();
    else t.worker.ref();
  };

  function demarrer(): Travailleur {
    const worker = new Worker(script, { workerData: { dossier } });
    let signaler: { resoudre: () => void; rejeter: (e: Error) => void } | undefined;
    const pret = new Promise<void>((resoudre, rejeter) => {
      signaler = { resoudre, rejeter };
    });
    // Personne n'attend forcément `pret` (un travailleur relancé) : son rejet ne doit rien lever.
    pret.catch(() => {});
    const t: Travailleur = { worker, pret, regle: false };
    worker.on('message', (m: MessageTravailleur) => {
      if (m.type === 'pret' || m.type === 'echec') {
        t.regle = true;
        if (m.type === 'pret') signaler?.resoudre();
        else signaler?.rejeter(refaire(m.erreur));
        ajuster(t);
        return;
      }
      if (travailleur !== t || !enCours || enCours.id !== m.id) return;
      const { tache, minuterie } = enCours;
      clearTimeout(minuterie);
      enCours = undefined;
      if (m.type === 'rapport') tache.resoudre(m.rapport as RapportDeValidation);
      else tache.rejeter(refaire(m.erreur));
      ajuster(t);
      void pomper();
    });
    worker.on('error', (e) => {
      if (!t.regle) {
        t.regle = true;
        signaler?.rejeter(e);
      }
      abandonner(t, e);
    });
    worker.on('exit', (code) => {
      const e = new Error(`travailleur de validation arrêté (code ${code})`);
      if (!t.regle) {
        t.regle = true;
        signaler?.rejeter(e);
      }
      abandonner(t, e);
    });
    travailleur = t;
    return t;
  }

  /** Envoie la première analyse de la file au travailleur, s'il est libre. */
  async function pomper(): Promise<void> {
    if (enCours || ferme) return;
    const t = travailleur ?? demarrer();
    // Les règles d'abord ; manquantes, l'analyse part quand même et ses juges seront « non exécutés ».
    if (!t.regle) {
      await t.pret.catch(() => {});
      return void pomper();
    }
    if (travailleur !== t || enCours) return void pomper();
    const tache = file.shift();
    if (!tache) return;
    const id = ++prochainId;
    const minuterie = setTimeout(() => abandonner(t, new AnalyseRefusee('DELAI')), echeanceMs);
    enCours = { tache, id, minuterie };
    ajuster(t);
    const demande: DemandeAnalyse = { id, ...tache.fichier };
    t.worker.postMessage(demande);
  }

  return {
    analyser(fichier) {
      if (ferme) return Promise.reject(new Error('validateur fermé'));
      if (file.length >= fileMax) return Promise.reject(new AnalyseRefusee('FILE_PLEINE'));
      return new Promise<RapportDeValidation>((resoudre, rejeter) => {
        file.push({ fichier, resoudre, rejeter });
        void pomper();
      });
    },
    async prechauffer() {
      await (travailleur ?? demarrer()).pret;
    },
    async fermer() {
      ferme = true;
      const t = travailleur;
      travailleur = undefined;
      const courante = enCours;
      enCours = undefined;
      if (courante) {
        clearTimeout(courante.minuterie);
        courante.tache.rejeter(new Error('validateur fermé'));
      }
      for (const tache of file.splice(0)) tache.rejeter(new Error('validateur fermé'));
      if (t) await t.worker.terminate();
    },
  };
}
