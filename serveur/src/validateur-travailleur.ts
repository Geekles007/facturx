/**
 * Le travailleur (`worker_threads`) de `POST /v1/validations` : toute l'analyse d'un fichier (lecture
 * du PDF, SDK, schematrons Saxon en mode synchrone) tourne ici, hors de la boucle d'événements du
 * serveur. Le fil principal (`validateur-isole.ts`) lui envoie un fichier à la fois.
 *
 * Au démarrage, il charge les jeux de règles du dossier reçu (`workerData.dossier`) et dit au fil
 * principal s'il est prêt (`pret`) ou si les règles manquent (`echec`) ; dans les deux cas il répond
 * ensuite aux analyses (sans règles, les juges schematron sont « non exécutés », ce que la route
 * traite en panne). Ses messages ne portent jamais le contenu d'un fichier, seulement le rapport.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { creerValidateur } from './validateur.js';

/** Ce que le fil principal envoie : une analyse, identifiée. */
export interface DemandeAnalyse {
  id: number;
  filename: string;
  bytes: Uint8Array;
}

/** Ce que le travailleur répond. */
export type MessageTravailleur =
  | { type: 'pret' }
  | { type: 'echec'; erreur: ErreurTransmise }
  | { type: 'rapport'; id: number; rapport: unknown }
  | { type: 'erreur'; id: number; erreur: ErreurTransmise };

/** Une erreur, réduite à ce qui passe d'un fil à l'autre (nom, code, message, pile). */
export interface ErreurTransmise {
  nom: string;
  code?: unknown;
  message: string;
  pile?: string | undefined;
}

const transmettre = (e: unknown): ErreurTransmise =>
  e instanceof Error
    ? { nom: e.name, code: (e as { code?: unknown }).code, message: e.message, pile: e.stack }
    : { nom: typeof e, message: String(e) };

const port = parentPort;
if (!port) throw new Error('validateur-travailleur : à lancer dans un worker_threads');

const { dossier } = workerData as { dossier: string };
const validateur = creerValidateur(dossier);
const envoyer = (m: MessageTravailleur) => port.postMessage(m);

port.on('message', (demande: DemandeAnalyse) => {
  validateur
    .analyser({ filename: demande.filename, bytes: demande.bytes })
    // Un rapport que le clonage refuserait lève dans `postMessage` : il devient une erreur.
    .then((rapport) => envoyer({ type: 'rapport', id: demande.id, rapport }))
    .catch((e: unknown) => envoyer({ type: 'erreur', id: demande.id, erreur: transmettre(e) }));
});

try {
  await validateur.prechauffer();
  envoyer({ type: 'pret' });
} catch (e) {
  envoyer({ type: 'echec', erreur: transmettre(e) });
}
