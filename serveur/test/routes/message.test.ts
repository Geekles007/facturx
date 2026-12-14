/**
 * Le message de relance (`relancer/message.ts`, spec § 9, étape 3), sans la pile : ce qu'un texte saisi
 * par l'utilisateur peut faire dans l'e-mail qui part sous le nom de l'entreprise. Le corps est échappé
 * avant le gabarit HTML, l'objet et le nom de l'expéditeur ne portent ni retour à la ligne ni guillemet,
 * le destinataire est une seule adresse.
 */
import { expect, it, vi } from 'vitest';
import { destinataireValide } from '../../../site-src/shared/destinataire.ts';
import { fromBase64 } from '../../../site-src/shared/portable.ts';
import {
  composer,
  echapper,
  type MessageBrevo,
  nettoyerObjet,
  uneLigne,
} from '../../src/routes/message.ts';

// Les rendus PDF (pdf-lib, polices embarquées) prennent quelques secondes sur une machine chargée
// (la CI, deux cœurs, les fichiers en parallèle) : 5 s y ont déjà manqué. Ce fichier seulement.
vi.setConfig({ testTimeout: 30_000 });

const EXPEDITEUR = 'relances@facturx.test';

const base = {
  objet: 'Relance de la facture F-2026-0001',
  corps: 'Bonjour,\n\nLa facture F-2026-0001 est échue.\nMerci.',
  entreprise: 'Atelier Exemple SAS',
  destinataire: 'compta@client-demo.fr',
  replyTo: 'facturation@exemple.fr',
  numero: 'F-2026-0001',
  pdf: new TextEncoder().encode('%PDF-1.7\n'),
};

/** `composer`, l'adresse d'expédition étant celle de la config (`RELANCES_EXPEDITEUR`). */
function compose(m: Partial<typeof base> = {}): Promise<MessageBrevo> {
  return Promise.resolve(composer({ ...base, expediteur: EXPEDITEUR, ...m }));
}

it('le corps est échappé', async () => {
  const m = await compose({ corps: '<script>x</script>\n\nMerci' });
  expect(!m.htmlContent.includes('<script>')).toBeTruthy();
  expect(m.htmlContent.includes('&lt;script&gt;')).toBeTruthy();
  expect(m.textContent).toEqual('<script>x</script>\n\nMerci');
});

it('l’objet ne peut pas injecter d’en-tête', () => {
  expect(nettoyerObjet('Relance\r\nBcc: x@y')).toEqual('Relance Bcc: x@y');
});

it('expéditeur et réponse', async () => {
  const m = await compose({ entreprise: 'Atelier "Exemple"\nSAS' });
  expect(m.sender.name).toEqual('Atelier Exemple SAS via facturx');
  expect(m.replyTo.email).toEqual(base.replyTo);
});

it('echapper : les cinq caractères du HTML, & en premier', () => {
  expect(echapper(`<a href="x" onclick='y'>&</a>`)).toEqual(
    '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
  );
  // Un texte déjà échappé l'est encore une fois : il s'affiche tel que saisi.
  expect(echapper('&lt;')).toEqual('&amp;lt;');
  expect(echapper('Bonjour é 40 €')).toEqual('Bonjour é 40 €');
});

it('nettoyerObjet : retours à la ligne, tabulations et caractères de contrôle', () => {
  expect(nettoyerObjet('a\nBcc: x@y')).toEqual('a Bcc: x@y');
  expect(nettoyerObjet('a\rBcc: x@y')).toEqual('a Bcc: x@y');
  expect(nettoyerObjet('a\r\n\r\n\tb')).toEqual('a b');
  expect(nettoyerObjet('a\u0000b\u001bc\u007fd\u0085e')).toEqual('a b c d e');
  // Les séparateurs de ligne d'Unicode font aussi finir une ligne.
  expect(nettoyerObjet('a b c')).toEqual('a b c');
  expect(nettoyerObjet('  \r\nRelance\r\n  ')).toEqual('Relance');
  expect(nettoyerObjet('\r\n')).toEqual('');
  for (const hostile of ['x\r\nBcc: a@b.fr', 'x\nTo: a@b.fr', 'x\u0000\r\n\r\n<html>']) {
    expect(![...nettoyerObjet(hostile)].some((c) => c.charCodeAt(0) < 0x20)).toBeTruthy();
  }
});

it('nettoyerObjet : 200 caractères au plus, sans couper un caractère en deux', () => {
  expect(nettoyerObjet('a'.repeat(250))).toEqual('a'.repeat(200));
  expect(nettoyerObjet('a'.repeat(200))).toEqual('a'.repeat(200));
  // Un émoji compte pour un caractère : le couper au milieu laisserait une moitié de paire.
  const coupe = nettoyerObjet('😀'.repeat(250));
  expect(Array.from(coupe).length).toEqual(200);
  expect(coupe).toEqual('😀'.repeat(200));
  // La coupe se fait après le nettoyage, et ne laisse pas d'espace en bout.
  expect(nettoyerObjet(`${'a'.repeat(199)}\n${'b'.repeat(50)}`)).toEqual(`${'a'.repeat(199)}`);
});

it('le gabarit : paragraphes sur les lignes vides, <br> sur les retours simples', async () => {
  const m = await compose({
    corps: 'Bonjour,\n\nLa facture est échue.\nMerci.\r\n\r\n  \r\nCordialement',
  });
  expect(m.htmlContent.includes('<p style="margin:0 0 16px">Bonjour,</p>')).toBeTruthy();
  expect(
    m.htmlContent.includes('<p style="margin:0 0 16px">La facture est échue.<br>Merci.</p>'),
  ).toBeTruthy();
  expect(m.htmlContent.includes('<p style="margin:0 0 16px">Cordialement</p>')).toBeTruthy();
  expect(m.htmlContent.match(/<p /g)?.length).toEqual(3);
  expect(m.htmlContent.startsWith('<!doctype html>')).toBeTruthy();
});

it('le gabarit : rien de ce qui est saisi n’échappe à l’échappement', async () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    '"><script>alert(1)</script>',
    "'><svg/onload=alert(1)>",
    '<a href="javascript:alert(1)">cliquez</a>',
    '</p><iframe src="https://exemple.fr"></iframe>',
    '<u>sur\n<i>deux lignes</i></u>',
  ].join('\n\n');
  const { htmlContent } = await compose({ corps: hostile });
  // Le gabarit est fixe : il ne contient que ses propres balises.
  const balises = new Set(
    [...htmlContent.matchAll(/<\/?([a-z0-9]+)/gi)].map((trouvee) =>
      (trouvee[1] ?? '').toLowerCase(),
    ),
  );
  expect([...balises].sort()).toEqual(['body', 'br', 'head', 'html', 'meta', 'p']);
  for (const motif of ['<img', '<script', '<svg', '<iframe', '<a ', '<u>', '<i>']) {
    expect(!htmlContent.includes(motif), motif).toBeTruthy();
  }
  // Les guillemets sont neutralisés aussi : ce qui était saisi ne ferme aucun attribut.
  expect(htmlContent.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')).toBeTruthy();
  expect((await compose({ corps: hostile })).textContent).toEqual(hostile);
});

it('le message : destinataire, objet nettoyé, expéditeur de l’environnement', async () => {
  const m = await compose({ objet: 'Relance\r\nBcc: x@y' });
  expect(m.to).toEqual([{ email: 'compta@client-demo.fr' }]);
  expect(m.subject).toEqual('Relance Bcc: x@y');
  expect(m.sender).toEqual({ name: 'Atelier Exemple SAS via facturx', email: EXPEDITEUR });
  expect(m.replyTo).toEqual({ email: 'facturation@exemple.fr' });
  expect(Object.keys(m).sort()).toEqual([
    'attachment',
    'htmlContent',
    'replyTo',
    'sender',
    'subject',
    'textContent',
    'to',
  ]);
});

it('le nom de l’expéditeur : ni guillemet, ni retour à la ligne, ni chevron', async () => {
  for (const [nom, attendu] of [
    ['Atelier "Exemple"', 'Atelier Exemple via facturx'],
    ['Atelier\r\nBcc: x@y', 'Atelier Bcc: x@y via facturx'],
    ['Atelier\\ <evil@x.fr>', 'Atelier evil@x.fr via facturx'],
    ['  Atelier   Exemple  ', 'Atelier Exemple via facturx'],
    // Sans nom d'entreprise, l'expéditeur n'est plus que le service.
    ['', 'facturx'],
    ['"\n"', 'facturx'],
    // Un caractère de sens d'écriture ne retourne pas ce qui suit le nom (« … via facturx »).
    ['Atelier‮', 'Atelier via facturx'],
    ['At​elier⁦ Exemple⁩', 'Atelier Exemple via facturx'],
    ['﻿‮', 'facturx'],
  ] as [string, string][]) {
    expect((await compose({ entreprise: nom })).sender.name).toEqual(attendu);
  }
});

it('nettoyerObjet : les caractères de mise en forme sont retirés (sens d’écriture, largeur nulle)', () => {
  expect(nettoyerObjet('Facture‮ 1234')).toEqual('Facture 1234');
  expect(nettoyerObjet('Re​lance⁦ due⁩')).toEqual('Relance due');
  expect(nettoyerObjet('﻿Relance­')).toEqual('Relance');
  // Retirés avant les fins de ligne : ils ne séparent pas deux mots, et ne cachent pas un retour.
  expect(nettoyerObjet('a​\r\nBcc: x@y')).toEqual('a Bcc: x@y');
  expect(nettoyerObjet('‮​')).toEqual('');
  // Un caractère accentué, une lettre arabe, un émoji simple restent.
  expect(nettoyerObjet('Relance é ع 🙂')).toEqual('Relance é ع 🙂');
});

it('uneLigne : une ligne, de la longueur demandée, sans caractère de contrôle', () => {
  expect(uneLigne('<202611061200.1@smtp-relay.mailin.fr>', 200)).toEqual(
    '<202611061200.1@smtp-relay.mailin.fr>',
  );
  expect(uneLigne(`id\u0000\r\n${'x'.repeat(500)}`, 20)).toEqual(`id ${'x'.repeat(17)}`);
  expect(uneLigne('\u0000\u0001', 20)).toEqual('');
});

it('la pièce jointe : le PDF en base64, sous le nom du numéro', async () => {
  const m = await compose();
  expect(m.attachment.length).toEqual(1);
  expect(m.attachment[0]?.name).toEqual('F-2026-0001.pdf');
  expect(fromBase64(m.attachment[0]?.content ?? '')).toEqual(base.pdf);
  // Le nom vient de `fileStem` : un numéro n'emmène pas de chemin.
  expect((await compose({ numero: 'F/2026/../0001' })).attachment[0]?.name).toEqual(
    'F-2026-..-0001.pdf',
  );
  expect((await compose({ numero: '' })).attachment[0]?.name).toEqual('facture.pdf');
  // Un PDF de plusieurs centaines de Kio ne déborde pas la pile.
  const gros = Uint8Array.from({ length: 700_000 }, (_, i) => (i * 31 + 7) % 256);
  expect(fromBase64((await compose({ pdf: gros })).attachment[0]?.content ?? '')).toEqual(gros);
});

it('sans adresse d’expédition, composer lève au lieu d’envoyer sans expéditeur', async () => {
  for (const valeur of ['', '   ']) {
    expect(() => composer({ ...base, expediteur: valeur })).toThrow('RELANCES_EXPEDITEUR');
  }
});

it('destinataireValide : une seule adresse, sans rien qui en ajoute une autre', () => {
  for (const bonne of [
    'compta@client-demo.fr',
    'a@b.fr',
    'prenom.nom+facture@sous.domaine.example.com',
    "o'brien@exemple.ie",
    'a_b-c@xn--caf-dma.fr',
  ]) {
    expect(destinataireValide(bonne), bonne).toBeTruthy();
  }
  for (const mauvaise of [
    '',
    'a',
    'a@b',
    '@b.fr',
    'a@',
    'a@.fr',
    'a@b..fr',
    'a@b.fr.',
    'a@-b.fr',
    '.a@b.fr',
    'a..b@b.fr',
    'a@b.fr, c@d.fr',
    'a@b.fr,c@d.fr',
    'a@b.fr;c@d.fr',
    'a@b.fr c@d.fr',
    ' a@b.fr',
    'a@b.fr ',
    'a@b.fr\nBcc: c@d.fr',
    'a@b.fr\r\nBcc: c@d.fr',
    'a@b.fr c@d.fr',
    'a@b.fr\u0000',
    'a@b@c.fr',
    '<a@b.fr>',
    'Nom <a@b.fr>',
    '"a b"@c.fr',
    '(x)a@b.fr',
    'a@[127.0.0.1]',
    `${'a'.repeat(65)}@b.fr`,
    `a@${'b'.repeat(250)}.fr`,
  ]) {
    expect(!destinataireValide(mauvaise), JSON.stringify(mauvaise)).toBeTruthy();
  }
});
