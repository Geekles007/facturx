import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { ErreurServeur } from './serveur.js';
import { type CourrielRecu, type SiteDeTest, sansServeur, siteDeTest } from './test-aide.js';

/**
 * Les e-mails du compte, tels que le serveur à nous les envoie (D76) : chaque flux est déclenché par le
 * client du Studio (`Serveur`) et son e-mail lu dans Mailpit. L'objet, la langue (`<html lang>`), le
 * lien du Studio (`#action=…&jeton=…`, dans `/en/studio/` en anglais) et les adresses citées suivent
 * la langue du compte : l'anglais quand elle vaut `en`, le français sinon, y compris sans langue.
 *
 * Repris de la version contre la pile Supabase (D76) : le serveur n'envoie ni lien de connexion ni
 * code de réauthentification, et refuse (400 `LANGUE`) une langue qui n'est ni `fr` ni `en`, là où
 * Supabase la gardait et écrivait en français.
 *
 * Piles requises : `docker compose up -d` ; sautés sans `FACTURX_SERVEUR_TESTS=1`.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const adresseNeuve = () => `essai-${crypto.randomUUID().slice(0, 8)}@facturx.test`;

/** Le lien du Studio que le titulaire suit, dans un `href`, avec son jeton dans le fragment. */
const lienDuStudio = (lang: 'fr' | 'en') =>
  new RegExp(
    `href="http://localhost:3000/${lang === 'en' ? 'en/' : ''}studio/#action=[a-z-]+&amp;jeton=`,
  );

/** La langue de l'e-mail, telle que le cadre l'écrit dans `<html lang>`. */
const langueDuCourriel = (html: string) => /<html lang="(\w+)">/.exec(html)?.[1];

describe.skipIf(sansServeur)('Les e-mails du compte, contre le serveur (Mailpit)', () => {
  let site: SiteDeTest;

  beforeAll(async () => {
    site = await siteDeTest();
  });
  afterAll(async () => {
    await site?.arreter();
  });

  /** Inscrit `email` dans `langue` et rend l'e-mail de confirmation reçu. */
  async function inscription(langue: 'fr' | 'en' | undefined): Promise<CourrielRecu> {
    const email = adresseNeuve();
    const { serveur } = site.navigateur();
    await serveur.inscrire(
      { email, motDePasse: `mdp-${crypto.randomUUID()}`, cguVersion: '2026-11', siteWeb: '' },
      langue as 'fr' | 'en',
    );
    const [courriel] = await site.courriels(email);
    if (!courriel) throw new Error(`aucun e-mail pour ${email}`);
    expect(courriel.html).toContain(email);
    return courriel;
  }

  describe('confirmation, à l’inscription', () => {
    test('langue « en » : en anglais', async () => {
      const c = await inscription('en');
      expect(c.objet).toBe('Confirm your email address');
      expect(langueDuCourriel(c.html)).toBe('en');
      expect(c.html).toMatch(lienDuStudio('en'));
    });

    test('langue « fr » : en français', async () => {
      const c = await inscription('fr');
      expect(c.objet).toBe('Confirmez votre adresse e-mail');
      expect(langueDuCourriel(c.html)).toBe('fr');
      expect(c.html).toMatch(lienDuStudio('fr'));
    });

    test('sans langue : en français', async () => {
      const c = await inscription(undefined);
      expect(c.objet).toBe('Confirmez votre adresse e-mail');
      expect(langueDuCourriel(c.html)).toBe('fr');
    });

    test('une autre langue est refusée (400 LANGUE), et rien ne part', async () => {
      const { serveur } = site.navigateur();
      const email = adresseNeuve();
      const refus = await serveur
        .inscrire(
          { email, motDePasse: `mdp-${crypto.randomUUID()}`, cguVersion: '2026-11', siteWeb: '' },
          'de' as 'fr',
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(refus).toBeInstanceOf(ErreurServeur);
      expect(refus).toMatchObject({ status: 400, code: 'LANGUE' });
      const lignes = await site.requete('select 1 from utilisateurs where email = $1', [email]);
      expect(lignes).toEqual([]);
    });
  });

  test('mot de passe oublié : en anglais pour un compte dont la langue est « en »', async () => {
    const { serveur, email } = await site.compte();
    await serveur.changerLangue('en');
    const { serveur: anonyme } = site.navigateur();
    await anonyme.demanderReinitialisation(email);

    const recus = await site.courriels(email, 2);
    const courriel = recus[1];
    expect(courriel?.objet).toBe('Reset your password');
    expect(langueDuCourriel(courriel?.html ?? '')).toBe('en');
    expect(courriel?.html).toMatch(lienDuStudio('en'));
  });

  test('changement d’adresse : un e-mail à chaque adresse, qui les cite toutes deux', async () => {
    const { serveur, email } = await site.compte();
    const nouvelle = adresseNeuve();
    await serveur.changerLangue('en');
    await serveur.demanderChangementAdresse(nouvelle);

    // Le premier temps, à l'ancienne adresse ; sa confirmation envoie le second, à la nouvelle.
    const premier = (await site.courriels(email, 2))[1];
    const jeton = /[#&]jeton=([^&\s"<>]+)/.exec(premier?.texte ?? '')?.[1];
    if (!jeton) throw new Error('aucun lien de changement d’adresse');
    await serveur.confirmerAdresse(jeton);
    const [second] = await site.courriels(nouvelle);

    for (const courriel of [premier, second]) {
      expect(courriel?.objet).toBe('Confirm your email change');
      expect(langueDuCourriel(courriel?.html ?? '')).toBe('en');
      expect(courriel?.html).toContain(email);
      expect(courriel?.html).toContain(nouvelle);
      expect(courriel?.html).toMatch(lienDuStudio('en'));
    }

    // La langue s'ajoute au compte : les CGU acceptées y restent.
    const [compte] = await site.requete<{ cgu_version: string; langue: string }>(
      'select cgu_version, langue from utilisateurs where email = $1',
      [email],
    );
    expect(compte).toEqual({ cgu_version: '2026-11', langue: 'en' });
  });

  test('GET /compte rend la langue du compte, que le Studio compare à la sienne', async () => {
    const { serveur } = await site.compte();
    expect((await serveur.lireCompte()).langue).toBe('fr');
    await serveur.changerLangue('en');
    expect((await serveur.lireCompte()).langue).toBe('en');
  });
});
