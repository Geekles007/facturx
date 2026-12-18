/**
 * La page d'activité de l'éditeur : l'accès (404 pour tout autre visiteur), les en-têtes, l'échappement
 * des noms et l'absence d'adresse électronique ; puis `pageActivite` seule.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Activite, Chiffres } from '../../src/operateur/activite.ts';
import { pageActivite } from '../../src/operateur/page.ts';
import { app, arreter, base, config, creerCompte, demarrer } from '../routes/harnais.ts';

let operateur: Awaited<ReturnType<typeof creerCompte>>;
let autre: Awaited<ReturnType<typeof creerCompte>>;

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function lire(chemin: string, cookie?: string): Promise<Response> {
  return app().request(chemin, {
    headers: { ...(cookie ? { cookie } : {}), origin: config().facturxOrigine },
  });
}

async function factureDe(entrepriseId: string, userId: string): Promise<void> {
  const id = randomUUID();
  await base(
    (q) => q`
    insert into factures (id, entreprise_id, numero, type_code, date_emission, client_nom, devise,
                          ht, ttc, net_a_payer, invoice, form, appearance, pdf_chemin, sdk_version,
                          origine, emise_le, emise_par)
    values (${id}, ${entrepriseId}, ${`F-${id.slice(0, 8)}`}, '380', '2027-01-01', 'Client', 'EUR',
            100, 120, 120, '{}', '{}', '{}', ${`${entrepriseId}/${id}.pdf`}, '0',
            'emise', now(), ${userId})`,
  );
}

describe('GET /serveur/operateur', () => {
  beforeAll(async () => {
    // Le compte opérateur n'existe qu'après le démarrage : la liste est lue à chaque requête.
    const liste: string[] = [];
    await demarrer({ operateurs: liste });
    operateur = await creerCompte();
    autre = await creerCompte();
    liste.push(operateur.userId);
  });
  afterAll(arreter);

  it('sans session : 404 comme une adresse inconnue', async () => {
    const inconnue = await lire('/serveur/adresse-inconnue');
    const r = await lire('/serveur/operateur');
    expect(r.status).toBe(404);
    expect(await r.text()).toBe(await inconnue.text());
  });

  it('compte connecté hors liste : 404 identique', async () => {
    const inconnue = await lire('/serveur/adresse-inconnue', autre.cookie);
    const r = await lire('/serveur/operateur', autre.cookie);
    expect(r.status).toBe(404);
    expect(await r.text()).toBe(await inconnue.text());
  });

  it('liste vide : 404 même pour un compte connecté', async () => {
    const liste = config().operateurs as string[];
    const copie = [...liste];
    liste.length = 0;
    try {
      expect((await lire('/serveur/operateur', operateur.cookie)).status).toBe(404);
    } finally {
      liste.push(...copie);
    }
  });

  it('opérateur : 200, HTML, en-têtes', async () => {
    const r = await lire('/serveur/operateur', operateur.cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-robots-tag')).toBe('noindex');
    expect(r.headers.get('content-security-policy')).toBe(CSP);
    const corps = await r.text();
    expect(corps).toContain('facturx · activité');
    expect(corps).toContain('Aujourd’hui');
    expect(corps).toContain('Dernières activités');
    expect(corps).not.toContain('<script');
  });

  it('nom d’entreprise échappé', async () => {
    await base(
      (q) => q`
      update entreprises set profil = jsonb_set(profil, '{seller,name}', to_jsonb(${'<script>alert(1)</script>'}::text))
       where id = ${operateur.entrepriseId}`,
    );
    await factureDe(operateur.entrepriseId, operateur.userId);
    const corps = await (await lire('/serveur/operateur', operateur.cookie)).text();
    expect(corps).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(corps).not.toContain('<script>alert(1)');
  });

  it('aucune adresse électronique', async () => {
    await base(
      (q) => q`
      update entreprises
         set profil = jsonb_set(profil, '{seller,contact}', ${JSON.stringify({ name: 'Moi', email: 'contact@societe.fr' })}::text::jsonb)
       where id = ${operateur.entrepriseId}`,
    );
    await factureDe(operateur.entrepriseId, operateur.userId);
    expect(operateur.email).toContain('@');
    const corps = await (await lire('/serveur/operateur', operateur.cookie)).text();
    expect(corps).not.toContain('@');
  });
});

const chiffres = (validations: number | null): Chiffres => ({
  comptes: 1,
  factures: 2,
  facturesApi: 1,
  validations,
  cles: 0,
});

const activite = (surcharge: Partial<Activite> = {}): Activite => ({
  genereLe: '2026-12-18T13:05:00Z',
  periodes: { jour: chiffres(null), semaine: chiffres(null), mois: chiffres(12) },
  abonnements: { starter: 1, pro: 2, business: 3, enRetard: 4 },
  alertes: [],
  fil: [],
  ...surcharge,
});

describe('pageActivite', () => {
  it('affiche — pour une valeur nulle et l’heure de Paris', () => {
    const page = pageActivite(activite());
    expect(page).toContain('<td>—</td><td>—</td><td>12</td>');
    expect(page).toContain('18 déc. 14:05');
    expect(page).toContain(
      'Abonnements : Starter 1 · Pro 2 · Business 3 · en retard ou suspendus 4',
    );
  });

  it('fil vide : Rien pour l’instant.', () => {
    expect(pageActivite(activite())).toContain('Rien pour l’instant.');
  });

  it('sans alerte, pas de section Alertes', () => {
    expect(pageActivite(activite())).not.toContain('Alertes');
  });

  it('alertes et fil : dates courtes, heure, hier', () => {
    const page = pageActivite(
      activite({
        alertes: [{ type: 'en_retard', entreprise: 'Atelier', depuis: '2026-12-12T09:00:00Z' }],
        fil: [
          { le: '2026-12-18T12:30:00Z', type: 'compte', texte: 'compte créé' },
          { le: '2026-12-17T12:30:00Z', type: 'compte', texte: 'hier-texte' },
          { le: '2026-12-12T12:30:00Z', type: 'compte', texte: 'ancien-texte' },
        ],
      }),
    );
    expect(page).toContain('Paiement en retard — Atelier (depuis le 12 déc.)');
    expect(page).toContain('13:30');
    expect(page).toContain('hier</span> hier-texte');
    expect(page).toContain('12 déc.</span> ancien-texte');
  });
});
