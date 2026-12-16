/**
 * L'acheteur d'une facture de l'API, rangé dans les `clients` du compte pour que le Studio le montre
 * (spec API § 6) : retrouvé par son SIREN s'il en a un, sinon par nom et adresse identiques (sans
 * casse ni espaces de bord), sinon créé. Ses coordonnées deviennent celles de la dernière facture.
 */
import type { Sql } from 'postgres';
import type { FormParty } from '../../../site-src/studio/model.ts';

/**
 * L'`id` du client de l'entreprise qui est `acheteur`, mis à jour ou créé. Le SIREN du carnet se
 * compare sans ses blancs : le Studio garde « 732 829 320 » tel que saisi. À appeler dans la
 * transaction de l'émission, sous le verrou de la numérotation : deux émissions simultanées de la
 * même entreprise ne créent pas deux fois le même client. Plusieurs clients répondent-ils (le carnet
 * du Studio en admet) : le dernier modifié.
 */
export async function rapprocherClient(
  tx: Sql,
  entrepriseId: string,
  acheteur: FormParty,
): Promise<string> {
  const siren = acheteur.siren.trim();
  const a = acheteur.address;
  const [trouve] = siren
    ? await tx<{ id: string }[]>`
        select id from public.clients
         where entreprise_id = ${entrepriseId}
           and regexp_replace(party ->> 'siren', '[[:space:]]', '', 'g') = ${siren}
         order by modifie_le desc limit 1`
    : await tx<{ id: string }[]>`
        select id from public.clients
         where entreprise_id = ${entrepriseId}
           and lower(btrim(party ->> 'name')) = lower(btrim(${acheteur.name}))
           and lower(btrim(party #>> '{address,line1}')) = lower(btrim(${a.line1}))
           and lower(btrim(party #>> '{address,postCode}')) = lower(btrim(${a.postCode}))
           and lower(btrim(party #>> '{address,city}')) = lower(btrim(${a.city}))
           and lower(btrim(party #>> '{address,countryCode}')) = lower(btrim(${a.countryCode}))
         order by modifie_le desc limit 1`;

  const party = JSON.stringify(acheteur);
  const email = acheteur.contact.email || null;
  if (trouve) {
    await tx`
      update public.clients
         set party = ${party}::text::jsonb, nom = ${acheteur.name}, email = ${email},
             modifie_le = now()
       where entreprise_id = ${entrepriseId} and id = ${trouve.id}`;
    return trouve.id;
  }
  const id = crypto.randomUUID();
  await tx`
    insert into public.clients (id, entreprise_id, party, nom, email)
    values (${id}, ${entrepriseId}, ${party}::text::jsonb, ${acheteur.name}, ${email})`;
  return id;
}
