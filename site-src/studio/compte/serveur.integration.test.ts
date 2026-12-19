/**
 * Le client du serveur contre le vrai serveur (`serveur/`) : `siteDeTest` le démarre sur un port libre,
 * devant une base neuve et MinIO, et le navigateur de test garde les cookies. Piles requises :
 * `docker compose up -d` (Postgres :54329, MinIO, Mailpit) ; sautés sans `FACTURX_SERVEUR_TESTS=1`
 * (`pnpm site:check` tourne sans pile) :
 *
 *   FACTURX_SERVEUR_TESTS=1 pnpm exec vitest run --config vitest.site.config.mts \
 *     site-src/studio/compte/serveur.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErreurServeur } from './serveur.js';
import { imageDeTest, type SiteDeTest, siteDeTest } from './test-aide.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

async function refus(promesse: Promise<unknown>): Promise<ErreurServeur> {
  try {
    await promesse;
  } catch (e) {
    expect(e).toBeInstanceOf(ErreurServeur);
    return e as ErreurServeur;
  }
  throw new Error('aucun refus');
}

describe.skipIf(process.env.FACTURX_SERVEUR_TESTS !== '1')(
  'Le client du serveur, contre le serveur',
  () => {
    let site: SiteDeTest;

    beforeAll(async () => {
      site = await siteDeTest();
    });
    afterAll(async () => {
      await site?.arreter();
    });

    describe('session', () => {
      it('sans session : 401 SESSION ; inscription, confirmation, connexion, cookies, déconnexion', async () => {
        const nav = site.navigateur();
        expect((await refus(nav.serveur.lireCompte())).code).toBe('SESSION');
        expect((await refus(nav.serveur.listerClients())).status).toBe(401);

        const { email, motDePasse } = await site.compte();
        // Le compte que `compte()` a ouvert est dans son propre navigateur : celui-ci n'en a rien.
        expect((await refus(nav.serveur.lireCompte())).code).toBe('SESSION');

        // Connexion refusée avec un mauvais mot de passe : le refus a le format de Better Auth.
        const faux = await refus(nav.serveur.connecter({ email, motDePasse: 'pas-le-bon' }));
        expect(faux.status).toBe(401);
        expect(nav.cookies.size).toBe(0);

        await nav.serveur.connecter({ email, motDePasse });
        expect(nav.cookies.get('facturx_connecte')).toBe('1');
        expect([...nav.cookies.keys()].some((n) => n.endsWith('.session_token'))).toBe(true);
        const compte = await nav.serveur.lireCompte();
        expect(compte).toMatchObject({ email, confirme: true, suppressionDemandeeLe: null });
        expect(typeof compte.entrepriseId).toBe('string');

        await nav.serveur.deconnecter();
        expect(nav.cookies.has('facturx_connecte')).toBe(false);
        expect((await refus(nav.serveur.lireCompte())).code).toBe('SESSION');
      });

      it('une adresse non confirmée ne se connecte pas', async () => {
        const nav = site.navigateur();
        const email = `nonconf-${crypto.randomUUID().slice(0, 8)}@facturx.test`;
        // Un mot de passe aléatoire : `motdepasse-1` figure dans les fuites connues, et le serveur
        // de l'intégration interroge vraiment Have I Been Pwned.
        const motDePasse = `mdp-${crypto.randomUUID()}`;
        await nav.serveur.inscrire({ email, motDePasse, cguVersion: '2026-11', siteWeb: '' }, 'fr');
        const e = await refus(nav.serveur.connecter({ email, motDePasse }));
        expect(e.status).toBe(403);
        expect(nav.cookies.size).toBe(0);
      });
    });

    describe('données', () => {
      it('brouillons : créer, lire, enregistrer, version périmée, supprimer deux fois', async () => {
        const { serveur } = await site.compte();
        const id = crypto.randomUUID();
        const cree = await serveur.creerBrouillon(id, { form: { a: 1 }, appearance: null });
        expect(cree).toMatchObject({ id, version: 1, form: { a: 1 } });
        expect(
          await serveur.enregistrerBrouillon(id, { form: { a: 2 }, appearance: null, version: 1 }),
        ).toEqual({ version: 2 });
        const perime = await refus(
          serveur.enregistrerBrouillon(id, { form: { a: 3 }, appearance: null, version: 1 }),
        );
        expect(perime.code).toBe('BROUILLON_MODIFIE');
        expect(perime.details).toEqual({ version: 2 });
        expect((await serveur.lireBrouillon(id))?.form).toEqual({ a: 2 });
        expect((await serveur.listerBrouillons.tout()).map((b) => b.id)).toEqual([id]);
        expect(await serveur.supprimerBrouillon(id)).toBe(true);
        expect(await serveur.supprimerBrouillon(id)).toBe(false);
        expect(await serveur.lireBrouillon(id)).toBeUndefined();
      });

      it('clients : upsert, liste complète par pages, isolation entre comptes', async () => {
        const a = await site.compte();
        const b = await site.compte();
        for (const n of ['c1', 'c2', 'c3']) {
          await a.serveur.enregistrerClient(n, { party: { name: n }, nom: n, email: `${n}@x.fr` });
        }
        const tous = await a.serveur.listerClients.tout();
        expect(tous.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
        expect(await b.serveur.listerClients.tout()).toEqual([]);
        // Un identifiant d'une autre entreprise : comme un identifiant inexistant.
        expect(await b.serveur.supprimerClient('c1')).toBe(false);
        expect(await a.serveur.listerClients.tout()).toHaveLength(3);
      });

      it('numérotation : un recul est refusé en REGLE, dont le texte est dans details.message', async () => {
        const { serveur } = await site.compte();
        await serveur.modifierNumerotation({ prochain: 10 });
        const e = await refus(serveur.modifierNumerotation({ prochain: 5 }));
        expect(e.code).toBe('REGLE');
        expect(e.details).toMatchObject({ message: 'NUMEROTATION_RECUL' });
      });

      it('fichiers : aller-retour des octets, absent, chemin refusé par le serveur', async () => {
        const { serveur, entrepriseId } = await site.compte();
        const png = imageDeTest('png', 10, 10);
        const info = await serveur.deposerFichier('logo.png', png);
        expect(info).toMatchObject({ chemin: 'logo.png', taille: png.length });
        expect(await serveur.lireFichier('logo.png')).toEqual(png);
        expect((await serveur.listerFichiers.tout()).map((f) => f.chemin)).toEqual(['logo.png']);
        expect(await serveur.lireFichier('autre.png')).toBeUndefined();
        const sale = await refus(
          serveur.deposerFichier('x.png', new TextEncoder().encode('pas une image')),
        );
        expect(sale.code).toBe('FICHIER');
        expect(await serveur.supprimerFichier('logo.png')).toBe(true);
        expect(await serveur.supprimerFichier('logo.png')).toBe(false);
        expect(entrepriseId).toBeTruthy();
      });

      it('suppression du compte : la demande, puis l’annulation', async () => {
        const { serveur } = await site.compte();
        const demande = await serveur.suppressionDuCompte('demander');
        expect(typeof demande.suppressionDemandeeLe).toBe('string');
        expect((await serveur.lireCompte()).suppressionDemandeeLe).toBe(
          demande.suppressionDemandeeLe,
        );
        expect(await serveur.suppressionDuCompte('annuler')).toEqual({
          suppressionDemandeeLe: null,
        });
      });

      it('clés d’API : créer (la clé une fois), lister, révoquer, et l’usage de l’offre', async () => {
        const { serveur } = await site.compte();
        expect(await serveur.clesApi()).toEqual([]);
        const creee = await serveur.creerCleApi('Essais', 'test');
        expect(creee).toMatchObject({ nom: 'Essais', mode: 'test', revoquee_le: null });
        expect(creee.cle.startsWith('fx_test_')).toBe(true);
        expect(creee.cle.startsWith(creee.prefixe)).toBe(true);
        // La liste ne rend jamais la clé complète.
        const liste = await serveur.clesApi();
        expect(liste.map((c) => c.id)).toEqual([creee.id]);
        expect(JSON.stringify(liste)).not.toContain(creee.cle);
        // Offre Découverte : une seule clé live, la seconde est refusée en 402 ABONNEMENT.
        await serveur.creerCleApi('Prod', 'live');
        const refusee = await refus(serveur.creerCleApi('Prod bis', 'live'));
        expect([refusee.status, refusee.code]).toEqual([402, 'ABONNEMENT']);
        const usage = await serveur.usageApi();
        expect(usage).toMatchObject({
          offre: 'decouverte',
          factures: { quota: 1000, consommees: 0 },
          validations: { quota: null, consommees: 0 },
          cles_live: { quota: 1, actives: 1 },
        });
        // Révoquer : la clé reste listée, datée ; une seconde fois ne change rien.
        const revoquee = await serveur.revoquerCleApi(creee.id);
        expect(revoquee.revoquee_le).not.toBeNull();
        expect((await serveur.revoquerCleApi(creee.id)).revoquee_le).toBe(revoquee.revoquee_le);
        expect((await serveur.clesApi()).find((c) => c.id === creee.id)?.revoquee_le).toBe(
          revoquee.revoquee_le,
        );
        // Une clé inconnue : 404.
        expect((await refus(serveur.revoquerCleApi(crypto.randomUUID()))).status).toBe(404);
      });

      it('une réponse hors du format du serveur n’est jamais une exception d’une autre sorte', async () => {
        const nav = site.navigateur();
        const e = await refus(nav.serveur.urlPdf(crypto.randomUUID()));
        expect(e.code).toBe('SESSION');
      });
    });
  },
);
