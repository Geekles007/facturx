/** Les aides des tests de l'API par clé (`/v1`), au-dessus du harnais des routes. */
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

/** Le profil de l'entreprise rempli de quoi émettre : SIREN, nom, adresse et IBAN. */
export async function profilComplet(entrepriseId: string): Promise<void> {
  await base(
    (q) => q`
      update entreprises
         set profil = jsonb_set(
               jsonb_set(profil, '{seller,siren}', to_jsonb(${'443061841'}::text)),
               '{seller,name}', to_jsonb(${'Atelier Exemple SAS'}::text))
       where id = ${entrepriseId}`,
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
