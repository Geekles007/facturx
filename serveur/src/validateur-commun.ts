/**
 * Ce que la route `POST /v1/validations` partage avec les validateurs, sans rien charger d'eux : ni
 * Saxon-JS ni les jeux de règles (la route est empaquetée avec tout le serveur, et des scripts de test
 * l'embarquent entière).
 */

/**
 * Une analyse que le validateur isolé n'a pas menée à terme : `FILE_PLEINE`, trop d'analyses
 * attendent déjà ; `DELAI`, l'analyse a dépassé son échéance et le travailleur a été arrêté.
 */
export class AnalyseRefusee extends Error {
  constructor(readonly motif: 'FILE_PLEINE' | 'DELAI') {
    super(`analyse refusée : ${motif}`);
    this.name = 'AnalyseRefusee';
  }
}

/**
 * 2 Mio : le XML jugé au plus, envoyé seul ou embarqué dans un PDF. Saxon juge un CII de 1,2 Mo en
 * quelque 25 s, de 2,4 Mo en 89 s (la durée croît plus vite que la taille) : au-delà, l'échéance de
 * 20 s serait dépassée à coup sûr.
 */
export const PLAFOND_XML = 2 * 1024 * 1024;
