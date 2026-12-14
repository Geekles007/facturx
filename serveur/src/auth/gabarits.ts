/**
 * Les courriels du compte (spec § 6) : confirmation de l'adresse, réinitialisation du mot de passe et
 * les deux temps du changement d'adresse, en français et en anglais. Ce sont nos modèles : ceux de
 * Supabase disparaissent avec lui.
 */

export type Langue = 'fr' | 'en';

export type Gabarit =
  /** L'inscription : confirmer l'adresse. */
  | 'confirmation'
  | 'reinitialisation'
  /** Le changement d'adresse, premier temps : l'ancienne adresse confirme la demande. */
  | 'changement-ancienne'
  /** Second temps : la nouvelle adresse se confirme ; l'adresse change alors. */
  | 'changement-nouvelle';

export interface Message {
  objet: string;
  html: string;
  texte: string;
}

/** La langue d'une demande : son paramètre `langue`, `fr` par défaut. */
export function langueDe(requete: Request | undefined): Langue {
  if (!requete) return 'fr';
  return new URL(requete.url).searchParams.get('langue') === 'en' ? 'en' : 'fr';
}

interface Texte {
  objet: string;
  /** Les paragraphes avant le lien. */
  avant: string[];
  bouton: string;
  /** Les paragraphes après le lien. */
  apres: string[];
}

function textes(gabarit: Gabarit, langue: Langue, nouvelleAdresse: string): Texte {
  const fr = langue === 'fr';
  switch (gabarit) {
    case 'confirmation':
      return fr
        ? {
            objet: 'Confirmez votre adresse e-mail – facturx',
            avant: ['Bonjour,', 'Pour activer votre compte facturx, confirmez votre adresse :'],
            bouton: 'Confirmer mon adresse',
            apres: [
              'Le lien est valable une heure.',
              'Si vous n’avez pas créé de compte facturx, ignorez ce message.',
            ],
          }
        : {
            objet: 'Confirm your e-mail address – facturx',
            avant: ['Hello,', 'To activate your facturx account, confirm your address:'],
            bouton: 'Confirm my address',
            apres: [
              'The link is valid for one hour.',
              'If you did not create a facturx account, ignore this message.',
            ],
          };
    case 'reinitialisation':
      return fr
        ? {
            objet: 'Réinitialisez votre mot de passe – facturx',
            avant: [
              'Bonjour,',
              'Une réinitialisation du mot de passe de votre compte facturx a été demandée. Pour choisir un nouveau mot de passe :',
            ],
            bouton: 'Choisir un nouveau mot de passe',
            apres: [
              'Le lien est valable une heure et ne sert qu’une fois.',
              'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : votre mot de passe ne change pas.',
            ],
          }
        : {
            objet: 'Reset your password – facturx',
            avant: [
              'Hello,',
              'A password reset was requested for your facturx account. To choose a new password:',
            ],
            bouton: 'Choose a new password',
            apres: [
              'The link is valid for one hour and works once.',
              'If you did not request this, ignore this message: your password stays the same.',
            ],
          };
    case 'changement-ancienne':
      return fr
        ? {
            objet: 'Confirmez le changement d’adresse – facturx',
            avant: [
              'Bonjour,',
              `Il a été demandé de remplacer l’adresse de votre compte facturx par ${nouvelleAdresse}. Pour confirmer cette demande :`,
            ],
            bouton: 'Confirmer le changement',
            apres: [
              'Un second lien sera ensuite envoyé à la nouvelle adresse : l’adresse ne change qu’une fois les deux confirmées. Le lien est valable une heure.',
              'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : rien ne change.',
            ],
          }
        : {
            objet: 'Confirm the change of address – facturx',
            avant: [
              'Hello,',
              `It was requested to replace the address of your facturx account with ${nouvelleAdresse}. To confirm this request:`,
            ],
            bouton: 'Confirm the change',
            apres: [
              'A second link will then be sent to the new address: the address only changes once both are confirmed. The link is valid for one hour.',
              'If you did not request this, ignore this message: nothing changes.',
            ],
          };
    case 'changement-nouvelle':
      return fr
        ? {
            objet: 'Confirmez votre nouvelle adresse – facturx',
            avant: [
              'Bonjour,',
              'Pour terminer le changement d’adresse de votre compte facturx, confirmez cette nouvelle adresse :',
            ],
            bouton: 'Confirmer la nouvelle adresse',
            apres: [
              'Le lien est valable une heure.',
              'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : rien ne change.',
            ],
          }
        : {
            objet: 'Confirm your new address – facturx',
            avant: [
              'Hello,',
              'To finish changing the address of your facturx account, confirm this new address:',
            ],
            bouton: 'Confirm the new address',
            apres: [
              'The link is valid for one hour.',
              'If you did not request this, ignore this message: nothing changes.',
            ],
          };
  }
}

function echapper(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Le courriel `gabarit` en `langue`, avec `lien` (vers le Studio). */
export function composer(
  gabarit: Gabarit,
  langue: Langue,
  { lien, nouvelleAdresse = '' }: { lien: string; nouvelleAdresse?: string | undefined },
): Message {
  const t = textes(gabarit, langue, nouvelleAdresse);
  const p = (s: string) => `<p>${echapper(s)}</p>`;
  const html = [
    `<!doctype html><html lang="${langue}"><body style="font-family:sans-serif;line-height:1.5;color:#1a1a1a">`,
    ...t.avant.map(p),
    `<p><a href="${echapper(lien)}" style="display:inline-block;padding:10px 16px;background:#1a1a1a;color:#fff;text-decoration:none;border-radius:6px">${echapper(t.bouton)}</a></p>`,
    `<p style="font-size:13px;color:#555;word-break:break-all">${echapper(lien)}</p>`,
    ...t.apres.map(p),
    '</body></html>',
  ].join('\n');
  const texte = [...t.avant, '', lien, '', ...t.apres].join('\n\n').replace(/\n{3,}/g, '\n\n');
  return { objet: t.objet, html, texte };
}
