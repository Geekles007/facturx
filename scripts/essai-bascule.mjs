/**
 * Le parcours du compte de test de la bascule (spec § 13 ; docs/compte.md, 12.4), joué contre le
 * serveur avant que le site ne pointe vers lui : aucun Studio n'y parle encore, ce script fait ses
 * requêtes, avec l'en-tête `Origin` du site.
 *
 *   node scripts/essai-bascule.mjs inscrire     # crée le compte d'essai ; l'e-mail de confirmation part
 *   node scripts/essai-bascule.mjs parcourir    # confirme, se connecte, émet deux factures, lit, supprime
 *
 * Variables (les secrets se lisent par `read -rs`, jamais en argument) :
 *   ESSAI_ORIGINE  l'origine du site et du serveur, obligatoire et sans valeur par défaut :
 *                  https://facturx.ibird.dev (la production, dite explicitement), ou
 *                  http://localhost:<port> ou http://127.0.0.1:<port> (la pile locale). Toute autre
 *                  origine est refusée : le mot de passe ne part que vers l'une d'elles.
 *   ESSAI_EMAIL    l'adresse du compte d'essai, une boîte que l'éditeur lit
 *   ESSAI_MDP      son mot de passe (8 caractères au moins)
 *   ESSAI_LIEN     pour `parcourir` : le lien du bouton de l'e-mail de confirmation, copié sans être suivi
 *
 * `parcourir` : confirme l'adresse (`/serveur/auth/verifier`, le jeton du fragment), se connecte,
 * émet deux factures (le serveur attribue les numéros : le second doit suivre le premier), relit la
 * liste des factures et chacune, ouvre le PDF de la dernière par son URL signée (un PDF, pas autre
 * chose), demande la suppression du compte, puis se déconnecte. Le bilan donne `entrepriseId` : le compte est
 * ensuite purgé par une passe ciblée (`purger-cli.js --entreprise <id>`, docs/compte.md, 12.4, 4). Le premier écart arrête tout : code 1, et la
 * bascule s'arrête. La sortie ne porte ni mot de passe, ni jeton, ni cookie.
 *
 * Le SDK doit être construit (`pnpm build`) : la facture d'essai passe par `computeTotals`, comme celle
 * du Studio.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const racine = join(dirname(fileURLToPath(import.meta.url)), '..');

class Ecart extends Error {}

function exiger(condition, message) {
  if (!condition) throw new Ecart(message);
}

function variable(nom) {
  const valeur = process.env[nom];
  exiger(valeur, `${nom} manque (read -rs ${nom} && export ${nom})`);
  return valeur;
}

/** Les origines admises : la production, ou la pile locale (un port explicite). */
const ORIGINES = [/^https:\/\/facturx\.ibird\.dev$/, /^http:\/\/(localhost|127\.0\.0\.1):\d{1,5}$/];

/** L'origine demandée, refusée si elle n'est pas admise. */
function origineAdmise() {
  const brute = process.env.ESSAI_ORIGINE;
  exiger(
    brute,
    'ESSAI_ORIGINE manque : https://facturx.ibird.dev, ou http://localhost:<port> (pas de valeur par défaut)',
  );
  const origine = brute.trim().replace(/\/+$/, '');
  exiger(
    ORIGINES.some((motif) => motif.test(origine)),
    `ESSAI_ORIGINE refusée (${origine}) : https://facturx.ibird.dev, http://localhost:<port> ou http://127.0.0.1:<port> seulement`,
  );
  return origine;
}

/** La version des CGU que le Studio enregistre : celle que le compte d'essai accepte. */
function versionCgu() {
  const source = readFileSync(join(racine, 'site-src/studio/compte/index.ts'), 'utf8');
  const version = source.match(/export const CGU_VERSION = '([^']+)'/)?.[1];
  exiger(version, 'CGU_VERSION introuvable dans site-src/studio/compte/index.ts');
  return version;
}

/** Un client du serveur : l'origine du site sur chaque requête, les cookies de la session gardés. */
function client(origine) {
  const cookies = new Map();
  return async function appeler(methode, chemin, corps) {
    const reponse = await fetch(new URL(chemin, origine), {
      method: methode,
      redirect: 'manual',
      headers: {
        origin: origine,
        ...(corps === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookies.size > 0
          ? { cookie: [...cookies].map(([nom, valeur]) => `${nom}=${valeur}`).join('; ') }
          : {}),
      },
      ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
    });
    for (const ligne of reponse.headers.getSetCookie()) {
      const [paire] = ligne.split(';');
      const egal = paire.indexOf('=');
      const nom = paire.slice(0, egal).trim();
      const valeur = paire.slice(egal + 1);
      if (valeur === '') cookies.delete(nom);
      else cookies.set(nom, valeur);
    }
    const texte = await reponse.text();
    let json;
    try {
      json = texte ? JSON.parse(texte) : undefined;
    } catch {
      json = undefined;
    }
    return { statut: reponse.status, json };
  };
}

/** Une facture d'essai valide, datée du jour, au vendeur et à l'acheteur fictifs. */
async function factureDEssai() {
  const sdk = await import(join(racine, 'packages/facturx/dist/index.js'));
  const jour = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
  const echeance = new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('sv-SE', {
    timeZone: 'Europe/Paris',
  });
  const brouillon = {
    id: 'F-0000-0000',
    remittanceInformation: 'F-0000-0000',
    issueDate: jour,
    typeCode: '380',
    currency: 'EUR',
    operationCategory: 'services',
    seller: {
      name: 'Essai de bascule',
      siren: '443061841',
      siret: '44306184110004',
      vatId: 'FR64443061841',
      address: {
        line1: '12 rue de la Facture',
        postCode: '75011',
        city: 'Paris',
        countryCode: 'FR',
      },
      contact: { email: 'essai@exemple.fr' },
      electronicAddress: { value: '443061841', scheme: '0225' },
    },
    buyer: {
      name: 'Client Démo SARL',
      siren: '732829320',
      vatId: 'FR44732829320',
      address: { line1: '5 avenue du Client', postCode: '69002', city: 'Lyon', countryCode: 'FR' },
      electronicAddress: { value: '732829320', scheme: '0225' },
    },
    delivery: { date: jour },
    lines: [
      {
        id: '1',
        name: 'Essai de bascule',
        quantity: sdk.quantity(10000),
        unitCode: 'C62',
        unitPrice: sdk.unitPrice(100000),
        netAmount: sdk.cents(1000),
        tax: { category: 'S', rate: sdk.percent('20') },
      },
    ],
    paymentTerms: {
      dueDate: echeance,
      latePenaltyRate: sdk.percent('10'),
      recoveryIndemnity: sdk.cents(4000),
      earlyPaymentDiscount: 'none',
    },
    paymentMeans: [
      { typeCode: '58', creditTransfer: { iban: 'FR7630006000011234567890189', bic: 'BNPAFRPP' } },
    ],
  };
  return sdk.assertValidInvoice({ ...brouillon, ...sdk.computeTotals(brouillon) });
}

const APPARENCE = {
  template: 'classic',
  accent: '#111111',
  style: {},
  font: 'geist',
  language: 'fr',
  labels: {},
  footer: '',
  display: { facturxNotice: true },
  pageSize: 'A4',
};

/** Le rang d'un numéro : son dernier groupe de chiffres. */
const rang = (numero) => Number(/(\d+)\D*$/.exec(numero)?.[1] ?? Number.NaN);

async function inscrire(origine, appeler) {
  const email = variable('ESSAI_EMAIL');
  const { statut, json } = await appeler('POST', '/serveur/auth/sign-up/email', {
    email,
    password: variable('ESSAI_MDP'),
    name: '',
    cgu_version: versionCgu(),
    langue: 'fr',
  });
  exiger(statut === 200, `inscription : ${statut} ${json?.code ?? ''}`);
  return { etape: 'inscrire', origine, inscription: statut };
}

async function parcourir(origine, appeler) {
  const email = variable('ESSAI_EMAIL');
  const lien = variable('ESSAI_LIEN');
  exiger(
    lien.startsWith(`${origine}/studio/#`),
    `le lien ne commence pas par ${origine}/studio/# (jeton hors du fragment, ou lien réécrit)`,
  );
  const jeton = new URLSearchParams(new URL(lien).hash.slice(1)).get('jeton');
  exiger(jeton, 'aucun jeton dans le fragment du lien');
  const bilan = { etape: 'parcourir', origine };

  const confirmation = await appeler('POST', '/serveur/auth/verifier', { jeton });
  exiger(confirmation.statut === 200, `confirmation : ${confirmation.statut}`);
  bilan.confirmation = confirmation.statut;

  const connexion = await appeler('POST', '/serveur/auth/sign-in/email', {
    email,
    password: variable('ESSAI_MDP'),
  });
  exiger(connexion.statut === 200, `connexion : ${connexion.statut} ${connexion.json?.code ?? ''}`);
  bilan.connexion = connexion.statut;

  const compte = await appeler('GET', '/serveur/compte');
  exiger(compte.statut === 200 && compte.json?.entrepriseId, `compte : ${compte.statut}`);
  bilan.entrepriseId = compte.json.entrepriseId;

  const facture = await factureDEssai();
  const numeros = [];
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const brouillonId = crypto.randomUUID();
    const brouillon = await appeler('POST', `/serveur/donnees/brouillons/${brouillonId}`, {
      form: { id: 'F-0000-0000' },
      appearance: APPARENCE,
    });
    exiger(
      brouillon.statut === 201,
      `brouillon : ${brouillon.statut} ${brouillon.json?.code ?? ''}`,
    );
    const emission = await appeler('POST', '/serveur/emettre', {
      brouillonId,
      version: brouillon.json.version,
      invoice: facture,
      appearance: APPARENCE,
    });
    exiger(
      emission.statut === 201,
      `émission : ${emission.statut} ${emission.json?.code ?? ''} ${emission.json?.message ?? ''}`,
    );
    numeros.push(emission.json.numero);
    ids.push(emission.json.id);
  }
  exiger(
    rang(numeros[1]) === rang(numeros[0]) + 1,
    `numéros : ${numeros.join(', ')}, le second ne suit pas le premier`,
  );
  bilan.numeros = numeros;

  const liste = await appeler('GET', '/serveur/donnees/factures');
  exiger(liste.statut === 200, `liste des factures : ${liste.statut}`);
  const lues = (liste.json?.lignes ?? []).map((f) => f.numero).sort();
  exiger(
    lues.length === 2 && lues.join() === [...numeros].sort().join(),
    `liste des factures : ${lues.join(', ')}, attendu ${numeros.join(', ')}`,
  );
  for (const id of ids) {
    const une = await appeler('GET', `/serveur/donnees/factures/${id}`);
    exiger(
      une.statut === 200 && numeros.includes(une.json?.numero),
      `facture ${id} : ${une.statut}`,
    );
  }
  bilan.factures = lues.length;

  const pdf = await appeler('GET', `/serveur/donnees/factures/${ids[1]}/pdf`);
  exiger(pdf.statut === 200 && typeof pdf.json?.url === 'string', `URL du PDF : ${pdf.statut}`);
  const fichier = await fetch(pdf.json.url, { headers: { origin: origine } });
  const octets = new Uint8Array(await fichier.arrayBuffer());
  exiger(
    fichier.status === 200 && new TextDecoder().decode(octets.slice(0, 5)) === '%PDF-',
    `PDF : ${fichier.status}, ${octets.length} octets, pas un PDF`,
  );
  exiger(
    fichier.headers.get('access-control-allow-origin') === origine,
    `PDF : Access-Control-Allow-Origin ${fichier.headers.get('access-control-allow-origin')}, attendu ${origine} (CORS du bucket, 4, 3)`,
  );
  bilan.pdf = { hote: new URL(pdf.json.url).host, octets: octets.length };

  const suppression = await appeler('POST', '/serveur/compte/suppression', { action: 'demander' });
  exiger(suppression.statut === 200, `suppression : ${suppression.statut}`);
  bilan.suppressionDemandee = true;

  const deconnexion = await appeler('POST', '/serveur/auth/sign-out', {});
  exiger(deconnexion.statut === 200, `déconnexion : ${deconnexion.statut}`);
  bilan.deconnexion = deconnexion.statut;
  return bilan;
}

async function main() {
  const etape = process.argv[2];
  try {
    const origine = origineAdmise();
    const appeler = client(origine);
    if (etape === 'inscrire') {
      console.log(JSON.stringify(await inscrire(origine, appeler)));
    } else if (etape === 'parcourir') {
      console.log(JSON.stringify(await parcourir(origine, appeler)));
    } else {
      console.error('usage : node scripts/essai-bascule.mjs inscrire|parcourir');
      return 2;
    }
    return 0;
  } catch (e) {
    const message = e instanceof Ecart ? e.message : `${e?.name ?? 'Erreur'} : ${e?.message ?? e}`;
    console.error(JSON.stringify({ etape, ecart: message }));
    return 1;
  }
}

process.exit(await main());
