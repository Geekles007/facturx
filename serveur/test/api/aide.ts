/** Les aides des tests de l'API par clé (`/v1`), au-dessus du harnais des routes. */
import { type CompanyProfile, defaultCompany } from '../../../site-src/studio/library.ts';
import { creerCle, type ModeCle } from '../../src/api/cles.ts';
import { aujourdhuiParis } from '../../src/commun/dates.ts';
import { systeme } from '../../src/db.ts';
import { app, base, type Compte, sql } from '../routes/harnais.ts';

/** Une clé neuve du compte (créée comme le Studio la crée) : le texte complet, montré une fois. */
export async function cleDe(compte: Compte, mode: ModeCle = 'live'): Promise<string> {
  const { cle } = await creerCle(
    sql(),
    compte.entrepriseId,
    compte.userId,
    `clé ${mode}`,
    mode,
    aujourdhuiParis(new Date()),
  );
  return cle;
}

/** Un appel de l'API : sans `Origin`, la clé en `Authorization: Bearer` (ou aucune), le corps en JSON. */
export function appelerApi(
  methode: string,
  chemin: string,
  cle: string | null,
  corps?: unknown,
  enTetes: Record<string, string> = {},
): Promise<Response> {
  const headers = new Headers(enTetes);
  if (cle !== null) headers.set('authorization', `Bearer ${cle}`);
  if (corps !== undefined) headers.set('content-type', 'application/json');
  return Promise.resolve(
    app().request(chemin, {
      method: methode,
      headers,
      ...(corps === undefined ? {} : { body: JSON.stringify(corps) }),
    }),
  );
}

/**
 * Le profil de l'entreprise rempli de quoi émettre une facture valide : vendeur (SIREN, TVA, adresse),
 * un IBAN, échéance à 30 jours, comme le Studio l'enregistre.
 */
export async function profilComplet(entrepriseId: string): Promise<void> {
  const p = defaultCompany();
  p.seller = {
    ...p.seller,
    name: 'Atelier Exemple SAS',
    siren: '443061841',
    vatId: 'FR64443061841',
    address: {
      ...p.seller.address,
      line1: '1 rue de la Paix',
      postCode: '75002',
      city: 'Paris',
      countryCode: 'FR',
    },
  };
  p.paymentMeans = [
    {
      ...(p.paymentMeans[0] as CompanyProfile['paymentMeans'][number]),
      typeCode: '58',
      iban: 'FR7630006000011234567890189',
      bic: 'AGRIFRPP',
    },
  ];
  await base(
    (q) => q`
      update entreprises set profil = ${JSON.stringify(p)}::text::jsonb where id = ${entrepriseId}`,
  );
}

/** Pose ou lève la demande de suppression du compte. */
export async function demanderSuppression(entrepriseId: string): Promise<void> {
  await systeme(
    sql(),
    (q) =>
      q`update public.entreprises set suppression_demandee_le = now() where id = ${entrepriseId}`,
  );
}
