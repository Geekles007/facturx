/**
 * `POST /v1/validations` : l'analyse dans un travailleur (`validateur-isole.ts`), son échéance, sa
 * file bornée et le plafond du XML. L'échéance et la file sont raccourcies ici (2 s, une place) : un
 * fichier lent (des milliers de lignes, que Saxon juge en dizaines de secondes) la dépasse sans
 * attendre les 20 s de la production.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import {
  creerValidateurIsole,
  ECHEANCE_MS,
  FILE_MAX,
  scriptDuTravailleur,
} from '../../src/validateur-isole.ts';
import { REGLES_DE_TEST, TRAVAILLEUR_DE_TEST } from '../aide.ts';
import { app, arreter, base, creerCompte, demarrer } from '../routes/harnais.ts';
import { cleDe, profilComplet } from './aide.ts';

// biome-ignore lint/suspicious/noExplicitAny: le JSON des réponses se lit champ par champ
type Corps = Record<string, any>;

const ECHEANCE_COURTE = 2_000;

const validateur = creerValidateurIsole(REGLES_DE_TEST, {
  script: TRAVAILLEUR_DE_TEST,
  echeanceMs: ECHEANCE_COURTE,
  fileMax: 1,
});

beforeAll(async () => {
  await demarrer({}, { validateur });
  await validateur.prechauffer();
});
afterAll(async () => {
  await validateur.fermer();
  await arreter();
});

const golden = readFileSync(
  new URL('../../../packages/facturx/test/golden/simple.xml', import.meta.url),
  'utf8',
);

/** Une facture CII de `n` lignes, bien formée : Saxon la juge en bien plus que l'échéance courte. */
function factureLente(n: number): string {
  const debut = golden.indexOf('<ram:IncludedSupplyChainTradeLineItem>');
  const fin =
    golden.indexOf('</ram:IncludedSupplyChainTradeLineItem>') +
    '</ram:IncludedSupplyChainTradeLineItem>'.length;
  const ligne = golden.slice(debut, fin);
  const lignes = Array.from({ length: n }, (_, i) =>
    ligne.replace('<ram:LineID>1</ram:LineID>', `<ram:LineID>${i + 1}</ram:LineID>`),
  ).join('\n');
  return golden.slice(0, debut) + lignes + golden.slice(fin);
}

const LENTE = factureLente(1200);

async function valider(cle: string, corps: string | Uint8Array): Promise<Response> {
  return await app().request('/v1/validations', {
    method: 'POST',
    headers: { authorization: `Bearer ${cle}`, 'content-type': 'application/xml' },
    body: corps,
  });
}

async function compteEtCle() {
  const compte = await creerCompte();
  await profilComplet(compte.entrepriseId);
  return { compte, cle: await cleDe(compte) };
}

async function consommees(entrepriseId: string): Promise<number> {
  const mois = `${aujourdhuiParis(new Date()).slice(0, 7)}-01`;
  const [ligne] = await base(
    (q) => q`
      select nombre from compteurs_validations
       where entreprise_id = ${entrepriseId} and periode_debut = ${mois}`,
  );
  return (ligne?.nombre as number | undefined) ?? 0;
}

describe('le travailleur de validation', () => {
  it('valeurs de production : 20 s d’échéance, 3 analyses en attente au plus', () => {
    expect(ECHEANCE_MS).toBe(20_000);
    expect(FILE_MAX).toBe(3);
  });

  it('le script se résout à côté du module : dist/validateur-travailleur.js une fois construit', () => {
    const script = scriptDuTravailleur('file:///app/dist/chunk-ABC.js');
    expect(script.href).toBe('file:///app/dist/validateur-travailleur.js');
    // Celui des tests est construit par tsup (test/construire-travailleur.ts), comme dist/.
    expect(fileURLToPath(TRAVAILLEUR_DE_TEST)).toMatch(/validateur-travailleur\.js$/);
  });

  it('échéance dépassée : 422 DELAI, validation rendue, et la suivante passe (travailleur neuf)', async () => {
    const { compte, cle } = await compteEtCle();
    expect(LENTE.length).toBeLessThan(2 * 1024 * 1024);
    const debut = Date.now();
    const r = await valider(cle, LENTE);
    expect(Date.now() - debut).toBeLessThan(ECHEANCE_COURTE + 3_000);
    expect(r.status).toBe(422);
    const corps = (await r.json()) as Corps;
    expect(corps.code).toBe('DELAI');
    expect(corps.message).toMatch(/dépassé/);
    expect(await consommees(compte.entrepriseId)).toBe(0);

    const suivante = await valider(cle, golden);
    expect(suivante.status).toBe(200);
    expect(((await suivante.json()) as Corps).valide).toBe(true);
    expect(await consommees(compte.entrepriseId)).toBe(1);
  });

  it('pendant une analyse longue, GET /serveur/sante répond en moins de 500 ms', async () => {
    const { cle } = await compteEtCle();
    await validateur.prechauffer();
    const longue = valider(cle, LENTE);
    // Le temps que l'analyse parte dans le travailleur.
    await new Promise((r) => setTimeout(r, 300));
    const debut = Date.now();
    const sante = await app().request('/serveur/sante');
    expect(Date.now() - debut).toBeLessThan(500);
    expect(sante.status).toBe(200);
    expect((await longue).status).toBe(422);
  });

  it('file pleine : 429 LIMITE avec Retry-After, sans décompte', async () => {
    const { compte, cle } = await compteEtCle();
    // Le travailleur relancé par le test précédent a rechargé ses règles : la file est vide.
    await validateur.prechauffer();
    // La première s'analyse, la deuxième attend (une place), la troisième est refusée.
    const premiere = valider(cle, LENTE);
    await new Promise((r) => setTimeout(r, 300));
    const deuxieme = valider(cle, LENTE);
    await new Promise((r) => setTimeout(r, 300));
    const troisieme = await valider(cle, golden);
    expect(troisieme.status).toBe(429);
    expect(troisieme.headers.get('retry-after')).toBe('15');
    expect((await troisieme.json()) as Corps).toMatchObject({
      code: 'LIMITE',
      details: { retry_apres: 15 },
    });
    expect((await premiere).status).toBe(422);
    expect((await deuxieme).status).toBe(422);
    expect(await consommees(compte.entrepriseId)).toBe(0);
  });

  it('XML de plus de 2 Mio : 413 TAILLE, sans décompte', async () => {
    const { compte, cle } = await compteEtCle();
    const gros = golden.replace(
      '</rsm:CrossIndustryInvoice>',
      `<!--${' '.repeat(2 * 1024 * 1024)}--></rsm:CrossIndustryInvoice>`,
    );
    const r = await valider(cle, gros);
    expect(r.status).toBe(413);
    expect(((await r.json()) as Corps).code).toBe('TAILLE');
    expect(await consommees(compte.entrepriseId)).toBe(0);
  });

  // En dernier : l'application du fichier est remplacée par une qui n'a pas de règles.
  it('une panne de l’analyse (500) ne consomme pas de validation', async () => {
    const panne = creerValidateurIsole('/dossier/sans/regles', {
      script: TRAVAILLEUR_DE_TEST,
      echeanceMs: ECHEANCE_COURTE,
    });
    await expect(panne.prechauffer()).rejects.toThrow();
    await arreter();
    await demarrer({}, { validateur: panne });
    try {
      const nouveau = await compteEtCle();
      const r = await valider(nouveau.cle, golden);
      expect(r.status).toBe(500);
      expect(await consommees(nouveau.compte.entrepriseId)).toBe(0);
    } finally {
      await panne.fermer();
    }
  });
});
