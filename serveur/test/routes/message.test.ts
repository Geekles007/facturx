/**
 * Le message de relance (`routes/message.ts`, spec § 9, étape 3), sans la pile : ce qu'un texte saisi
 * par l'utilisateur peut faire dans l'e-mail qui part sous le nom de l'entreprise. Le corps est échappé
 * avant le gabarit HTML, l'objet et le nom de l'expéditeur ne portent ni retour à la ligne ni guillemet,
 * le destinataire est une seule adresse. L'habillage (D76, spec e-mails, § 6) : le nom de l'entreprise
 * en tête, un encadré de la facture, la mention du PDF et le pied, dans la langue du texte.
 */
import { expect, it, vi } from 'vitest';
import {
  date,
  echapper,
  type Langue,
  montant,
  paragraphes,
} from '../../../site-src/shared/courriel.ts';
import { destinataireValide } from '../../../site-src/shared/destinataire.ts';
import { fromBase64 } from '../../../site-src/shared/portable.ts';
import { composer, type MessageBrevo, nettoyerObjet, uneLigne } from '../../src/routes/message.ts';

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
  langue: 'fr' as Langue,
  resteDu: 125000,
  devise: 'EUR',
  echeance: '2026-11-08',
  expediteur: EXPEDITEUR,
};

/** `composer`, l'adresse d'expédition étant celle de la config (`RELANCES_EXPEDITEUR`). */
function compose(m: Partial<typeof base> = {}): Promise<MessageBrevo> {
  return Promise.resolve(composer({ ...base, ...m }));
}

/** Le pied que `composer` met au bas du message, pour l'entreprise de la base. */
const PIED_FR =
  'Envoyé par Atelier Exemple SAS avec facturx. Pour lui écrire, répondez à cet e-mail.';

it('le corps est échappé', async () => {
  const m = await compose({ corps: '<script>x</script>\n\nMerci' });
  expect(!m.htmlContent.includes('<script>')).toBeTruthy();
  expect(m.htmlContent.includes('&lt;script&gt;')).toBeTruthy();
  // Le texte reste celui que l'utilisateur a relu, tel quel, au milieu de l'habillage.
  expect(m.textContent.includes('\n\n<script>x</script>\n\nMerci\n\n')).toBeTruthy();
});

it('l’habillage en français : en-tête, encadré, mention du PDF et pied', async () => {
  const { htmlContent: html } = await compose();
  expect(html.startsWith('<!doctype html>')).toBeTruthy();
  expect(html.includes('<html lang="fr">')).toBeTruthy();
  // Le nom de l'entreprise en tête, dans la cellule d'en-tête du cadre.
  expect(html.includes('font-weight:600;color:#0a0a0a">Atelier Exemple SAS</td>')).toBeTruthy();
  for (const libelle of ['Facture', 'Reste dû', 'Échéance']) {
    expect(html.includes(`>${libelle}</td>`), libelle).toBeTruthy();
  }
  // L'encadré dit ce que le texte du Studio dit : même montant, même date.
  expect(html.includes(`>${montant(125000, 'EUR', 'fr')}</td>`)).toBeTruthy();
  expect(html.includes('>08/11/2026</td>')).toBeTruthy();
  expect(html.includes('>F-2026-0001</td>')).toBeTruthy();
  expect(html.includes('F-2026-0001.pdf est joint à cet e-mail.')).toBeTruthy();
  expect(html.includes(PIED_FR)).toBeTruthy();
  // Le préheader, caché, reprend l'encadré.
  expect(
    html.includes(
      `Facture F-2026-0001 · Reste dû ${montant(125000, 'EUR', 'fr')} · Échéance 08/11/2026</div>`,
    ),
  ).toBeTruthy();
  // Aucune ressource distante : rien ne se charge à l'ouverture.
  for (const motif of ['src=', 'href=', 'url(', '@import', '<link', '<img']) {
    expect(!html.includes(motif), motif).toBeTruthy();
  }
});

it('l’habillage en anglais : libellés, mention et pied', async () => {
  const m = await compose({ langue: 'en' });
  const html = m.htmlContent;
  expect(html.includes('<html lang="en">')).toBeTruthy();
  for (const libelle of ['Invoice', 'Amount due', 'Due date']) {
    expect(html.includes(`>${libelle}</td>`), libelle).toBeTruthy();
  }
  for (const libelle of ['Reste dû', 'Échéance'])
    expect(!html.includes(libelle), libelle).toBeTruthy();
  expect(html.includes(`>${montant(125000, 'EUR', 'en')}</td>`)).toBeTruthy();
  expect(html.includes('>08/11/2026</td>')).toBeTruthy();
  expect(html.includes('F-2026-0001.pdf is attached to this email.')).toBeTruthy();
  expect(html.includes('Sent by Atelier Exemple SAS with facturx.')).toBeTruthy();
  expect(html.includes('To reach them, reply to this email.')).toBeTruthy();
  expect(
    html.includes(
      `Invoice F-2026-0001 · Amount due ${montant(125000, 'EUR', 'en')} · Due date 08/11/2026</div>`,
    ),
  ).toBeTruthy();
});

it('l’encadré suit la devise et la langue : 1 250,00 USD en anglais', async () => {
  const m = await compose({ devise: 'USD', langue: 'en' });
  expect(m.htmlContent.includes('>US$1,250.00</td>')).toBeTruthy();
  expect(m.textContent.includes('Amount due: US$1,250.00\n')).toBeTruthy();
});

it('sans nom d’entreprise : pas d’en-tête, le pied ne nomme personne', async () => {
  for (const entreprise of ['', '   ', '"\n"']) {
    const m = await compose({ entreprise });
    // L'en-tête est la seule cellule de ce style au-dessus de la carte.
    expect(!m.htmlContent.includes('padding:0 4px 16px'), JSON.stringify(entreprise)).toBeTruthy();
    expect(m.htmlContent.includes('>Envoyé avec facturx.</td>')).toBeTruthy();
    expect(!m.htmlContent.includes('Envoyé par')).toBeTruthy();
    expect(m.textContent.endsWith('\n--\nEnvoyé avec facturx.')).toBeTruthy();
  }
  const en = await compose({ entreprise: '', langue: 'en' });
  expect(en.htmlContent.includes('>Sent with facturx.</td>')).toBeTruthy();
  expect(en.textContent.endsWith('\n--\nSent with facturx.')).toBeTruthy();
});

it('le nom de l’entreprise dans l’habillage : nettoyé, échappé', async () => {
  const m = await compose({ entreprise: 'A <b>&</b> "B"' });
  // Chevrons et guillemets sont retirés, comme pour l'expéditeur ; l'esperluette est échappée.
  expect(!m.htmlContent.includes('<b>')).toBeTruthy();
  expect(!m.htmlContent.includes('"B"')).toBeTruthy();
  expect(!m.htmlContent.includes('&</b>')).toBeTruthy();
  expect(m.htmlContent.includes('>A b&amp;/b B</td>')).toBeTruthy();
  expect(m.htmlContent.includes('Envoyé par A b&amp;/b B avec facturx.')).toBeTruthy();
  expect(m.textContent.includes('Envoyé par A b&/b B avec facturx.')).toBeTruthy();
  expect(m.sender.name).toEqual('A b&/b B via facturx');
});

it('la version texte : la facture, le texte relu, le PDF et le pied', async () => {
  const m = await compose();
  const nbsp = '\u00a0';
  expect(m.textContent).toEqual(
    [
      'Facture F-2026-0001',
      `Reste dû${nbsp}: ${montant(125000, 'EUR', 'fr')}`,
      `Échéance${nbsp}: ${date('2026-11-08', 'fr')}`,
      '',
      base.corps,
      '',
      'F-2026-0001.pdf est joint à cet e-mail.',
      '--',
      PIED_FR,
    ].join('\n'),
  );
  expect(date('2026-11-08', 'fr')).toEqual('08/11/2026');
  // Les lignes vides autour du texte relu ne s'ajoutent pas à celles du gabarit.
  const marge = await compose({ corps: '\n  Merci\n\n' });
  expect(marge.textContent.includes('\n\nMerci\n\nF-2026-0001.pdf')).toBeTruthy();

  const en = await compose({ langue: 'en' });
  expect(en.textContent).toEqual(
    [
      'Invoice F-2026-0001',
      `Amount due: ${montant(125000, 'EUR', 'en')}`,
      'Due date: 08/11/2026',
      '',
      base.corps,
      '',
      'F-2026-0001.pdf is attached to this email.',
      '--',
      'Sent by Atelier Exemple SAS with facturx. To reach them, reply to this email.',
    ].join('\n'),
  );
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
  const corps = 'Bonjour,\n\nLa facture est échue.\nMerci.\r\n\r\n  \r\nCordialement';
  const m = await compose({ corps });
  // Les paragraphes sont ceux du module partagé, ceux que les e-mails du compte emploient aussi.
  expect(m.htmlContent.includes(paragraphes(corps))).toBeTruthy();
  expect(m.htmlContent.includes('Bonjour,</p>')).toBeTruthy();
  expect(m.htmlContent.includes('La facture est échue.<br>Merci.</p>')).toBeTruthy();
  expect(m.htmlContent.includes('Cordialement</p>')).toBeTruthy();
  expect(m.htmlContent.match(/<p class="texte"/g)?.length).toEqual(3);
  // Le texte relu est entre l'encadré et la mention du PDF.
  const html = m.htmlContent;
  expect(html.indexOf('>Échéance</td>') < html.indexOf('Bonjour,')).toBeTruthy();
  expect(html.indexOf('Cordialement') < html.indexOf('est joint à cet e-mail.')).toBeTruthy();
  expect(html.startsWith('<!doctype html>')).toBeTruthy();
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
  const balisesDe = (html: string) =>
    [
      ...new Set(
        [...html.matchAll(/<\/?([a-z0-9]+)/gi)].map((trouvee) => (trouvee[1] ?? '').toLowerCase()),
      ),
    ]
      .sort()
      .join(' ');
  const { htmlContent } = await compose({ corps: hostile });
  // Le gabarit est fixe : avec un texte hostile, il ne contient que les balises qu'un texte ordinaire
  // (deux paragraphes, un retour à la ligne) lui fait porter.
  const ordinaire = await compose({ corps: 'Bonjour\nMerci\n\nCordialement' });
  expect(balisesDe(htmlContent)).toEqual(balisesDe(ordinaire.htmlContent));
  for (const motif of ['<img', '<script', '<svg', '<iframe', '<a ', '<u>', '<i>']) {
    expect(!htmlContent.includes(motif), motif).toBeTruthy();
  }
  // Les guillemets sont neutralisés aussi : ce qui était saisi ne ferme aucun attribut.
  expect(htmlContent.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;')).toBeTruthy();
  expect(
    (await compose({ corps: hostile })).textContent.includes(`\n\n${hostile}\n\n`),
  ).toBeTruthy();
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
    const m = await compose({ entreprise: nom });
    expect(m.sender.name).toEqual(attendu);
    // Le pied et l'en-tête emploient le même nom, sans le « via facturx ».
    const sansSuffixe = attendu === 'facturx' ? '' : attendu.replace(/ via facturx$/, '');
    expect(
      sansSuffixe === ''
        ? m.textContent.endsWith('\n--\nEnvoyé avec facturx.')
        : m.textContent.includes(`Envoyé par ${sansSuffixe} avec facturx.`),
      JSON.stringify(nom),
    ).toBeTruthy();
  }
  // Cent caractères au plus, comme le nom de l'expéditeur.
  const long = await compose({ entreprise: 'x'.repeat(150) });
  expect(long.sender.name).toEqual(`${'x'.repeat(100)} via facturx`);
  expect(long.textContent.includes(`Envoyé par ${'x'.repeat(100)} avec facturx.`)).toBeTruthy();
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
