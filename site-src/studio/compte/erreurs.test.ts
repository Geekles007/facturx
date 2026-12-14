import { describe, expect, test } from 'vitest';
import { formatDate, t } from '../i18n.js';
import {
  codeDeConservation,
  echecDe,
  estReseau,
  finDAttente,
  panneAnonyme,
  reaction,
  reactionDe,
  regleDe,
} from './erreurs.js';
import { ErreurServeur } from './serveur.js';

/** Le tableau du § 13 de la spec : chaque statut et chaque code donne sa réaction. */
describe('reaction', () => {
  test.each([
    [401, 'SESSION', 'connexion'],
    [403, 'NON_CONFIRME', 'message'],
    [409, 'BROUILLON_MODIFIE', 'recharger'],
    [409, 'DATE', 'date'],
    [422, 'ANOMALIES', 'controle'],
    [429, 'LIMITE', 'message'],
    [502, 'ENVOI', 'message'],
    [500, 'INTERNE', 'message'],
  ])('%i %s → %s', (statut, code, kind) =>
    expect(
      reaction(statut, {
        code,
        message: '',
        details: code === 'ANOMALIES' ? [] : code === 'DATE' ? { max: '2026-11-05' } : undefined,
      }).kind,
    ).toBe(kind),
  );

  test.each([
    [413, 'ANOMALIES', 'message'],
    [409, 'DOUBLON', 'message'],
    [403, 'SUPPRESSION', 'message'],
    [403, 'DROITS', 'message'],
    [409, 'PDF_DEJA_DEPOSE', 'message'],
    [418, 'THEIERE', 'message'],
    [500, 'WORKER_LIMIT', 'message'],
    [404, '', 'message'],
  ])('%i %s → %s', (statut, code, kind) =>
    expect(reaction(statut, { code, message: '' }).kind).toBe(kind),
  );

  test('NON_CONFIRME : le message propose de renvoyer la confirmation (§ 13)', () => {
    expect(reaction(403, { code: 'NON_CONFIRME', message: '' })).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.nonConfirme,
      action: 'renvoyerConfirmation',
    });
  });

  test('401, quel que soit le code : la connexion', () => {
    expect(reaction(401, { code: 'AUTRE', message: '' })).toEqual({ kind: 'connexion' });
  });

  test('413 : le message dit quoi réduire (les pièces jointes), pas la liste des anomalies', () => {
    const r = reaction(413, {
      code: 'ANOMALIES',
      message: 'La requête dépasse 10 Mo.',
      details: [{ code: 'CORPS', path: '', message: 'Le corps de la requête dépasse 10 Mo.' }],
    });
    expect(r).toEqual({ kind: 'message', texte: t.compte.erreurs.tropGros });
  });

  test('DATE : les bornes du serveur, la basse quand elle existe', () => {
    expect(
      reaction(409, {
        code: 'DATE',
        message: '',
        details: { min: '2026-01-01', max: '2026-11-05' },
      }),
    ).toEqual({ kind: 'date', min: '2026-01-01', max: '2026-11-05' });
    expect(
      reaction(409, { code: 'DATE', message: '', details: { min: null, max: '2026-11-05' } }),
    ).toEqual({ kind: 'date', max: '2026-11-05' });
  });

  test('DATE sans borne haute lisible : un message, jamais une exception', () => {
    for (const details of [undefined, null, 'x', {}, { max: 12 }, { max: '05/11/2026' }]) {
      expect(reaction(409, { code: 'DATE', message: '', details })).toEqual({
        kind: 'message',
        texte: t.compte.erreurs.date,
      });
    }
  });

  test('ANOMALIES : les anomalies lisibles, au format des Issue ; le reste est écarté', () => {
    const r = reaction(422, {
      code: 'ANOMALIES',
      message: '',
      details: [
        { code: 'ORIGINE', path: 'references.precedingInvoices[0].id', message: 'Inconnue.' },
        { code: 'GLYPH_MISSING', path: 'appearance.font', message: 'ŋ absent.', extra: 1 },
        { code: 3, path: 'id', message: 'x' },
        null,
        'texte',
      ],
    });
    expect(r).toEqual({
      kind: 'controle',
      issues: [
        { code: 'ORIGINE', path: 'references.precedingInvoices[0].id', message: 'Inconnue.' },
        { code: 'GLYPH_MISSING', path: 'appearance.font', message: 'ŋ absent.' },
      ],
    });
    expect(reaction(422, { code: 'ANOMALIES', message: '', details: 'x' })).toEqual({
      kind: 'controle',
      issues: [],
    });
  });

  test('AVOIR_DEVISE : la devise en cause, avec la phrase de l’interface (Ruling 49)', () => {
    const r = reaction(422, {
      code: 'ANOMALIES',
      message: '',
      details: [
        {
          code: 'AVOIR_DEVISE',
          path: 'currency',
          message: 'L’avoir est en USD ; la facture F-1 qu’il cite est en EUR.',
        },
      ],
    });
    // La phrase du serveur n'est qu'en français : l'interface dit la sienne, dans sa langue.
    expect(r).toEqual({
      kind: 'devise',
      issues: [{ code: 'AVOIR_DEVISE', path: 'currency', message: t.compte.erreurs.avoirDevise }],
    });
    expect(t.compte.erreurs.avoirDevise).toMatch(/devise/);
  });

  test('FICHIER d’un logo trop grand en pixels : la phrase de l’interface, avec le plafond (Ruling 62)', () => {
    const issue = {
      code: 'FICHIER',
      path: 'appearance.logo',
      message: 'Le logo logo-1 mesure 4000 × 4000 pixels : 2000 × 2000 au plus.',
      details: { largeur: 4000, hauteur: 4000, plafond: { largeur: 2000, hauteur: 2000 } },
    };
    expect(reaction(422, { code: 'ANOMALIES', message: '', details: [issue] })).toEqual({
      kind: 'controle',
      issues: [
        {
          code: 'FICHIER',
          path: 'appearance.logo',
          message: t.compte.erreurs.logoDimensions(4000, 4000, 2000, 2000),
        },
      ],
    });
    // Des détails mal formés : la phrase du serveur reste, sans exception.
    const abime = { ...issue, details: { largeur: 'x' } };
    expect(reaction(422, { code: 'ANOMALIES', message: '', details: [abime] })).toEqual({
      kind: 'controle',
      issues: [{ code: 'FICHIER', path: 'appearance.logo', message: issue.message }],
    });
  });

  test('les détails du serveur passent dans le message : numéro, identifiant, heure', () => {
    const doublon = reaction(409, {
      code: 'DOUBLON',
      message: '',
      details: { numero: 'F-2026-0007' },
    });
    expect(doublon).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.doublon('F-2026-0007', true),
    });
    // Un gabarit sans compteur (`details.compteur: false`) : aucun numéro suivant à attendre, l'issue
    // est d'en ajouter un.
    const sansCompteur = reaction(409, {
      code: 'DOUBLON',
      message: '',
      details: { numero: 'FACTURE', compteur: false },
    });
    expect(sansCompteur).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.doublon('FACTURE', false),
    });
    expect(t.compte.erreurs.doublon('FACTURE', false)).not.toBe(
      t.compte.erreurs.doublon('FACTURE', true),
    );
    expect(t.compte.erreurs.doublon('FACTURE', false)).toMatch(/compteur/);
    expect(t.compte.erreurs.doublon('F-1', true)).toMatch(/suivent/);
    const interne = reaction(500, {
      code: 'INTERNE',
      message: '',
      details: { requete: 'r-123' },
    });
    expect(interne).toEqual({ kind: 'message', texte: t.compte.erreurs.interne('r-123') });
    const limite = reaction(429, {
      code: 'LIMITE',
      message: '',
      details: { reessayerApres: '2026-11-05T14:07:00.000Z' },
    });
    expect(limite.kind).toBe('message');
    expect(limite).not.toEqual({ kind: 'message', texte: t.compte.erreurs.limite(undefined) });
    expect(
      reaction(429, { code: 'LIMITE', message: '', details: { reessayerApres: 'x' } }),
    ).toEqual({ kind: 'message', texte: t.compte.erreurs.limite(undefined) });
  });

  test('la fin d’attente : l’heure seule aujourd’hui, la date en plus un autre jour', () => {
    const maintenant = new Date(2026, 10, 7, 10, 0);
    const heure = (d: Date) =>
      d.toLocaleTimeString(t.lang === 'fr' ? 'fr-FR' : 'en-GB', {
        hour: '2-digit',
        minute: '2-digit',
      });
    const plusTard = new Date(2026, 10, 7, 14, 7);
    expect(finDAttente({ reessayerApres: plusTard.toISOString() }, maintenant)).toBe(
      heure(plusTard),
    );
    // Une relance attend jusqu'à trois jours : l'heure seule se lirait comme celle d'aujourd'hui.
    const dansTroisJours = new Date(2026, 10, 10, 9, 30);
    expect(finDAttente({ reessayerApres: dansTroisJours.toISOString() }, maintenant)).toBe(
      t.compte.erreurs.dateEtHeure(formatDate('2026-11-10'), heure(dansTroisJours)),
    );
    for (const details of [undefined, {}, { reessayerApres: 'x' }, { reessayerApres: 3 }]) {
      expect(finDAttente(details, maintenant)).toBeUndefined();
    }
    // L'émission a la même phrase, avec la date quand l'attente passe minuit.
    expect(
      reaction(429, {
        code: 'LIMITE',
        message: '',
        details: { reessayerApres: dansTroisJours.toISOString() },
      }),
    ).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.limite(finDAttente({ reessayerApres: dansTroisJours.toISOString() })),
    });
  });

  test('un code inconnu : le message générique, pas le texte du serveur', () => {
    expect(reaction(400, { code: 'NOUVEAU', message: 'Texte du serveur' })).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.inconnue,
    });
  });
});

describe('refus du client du serveur (ErreurServeur)', () => {
  const refus = (status: number, code: string, details?: unknown) =>
    new ErreurServeur(status, code, 'Un message du serveur.', details);

  test('reactionDe donne celle de reaction pour le même statut, code et détails', () => {
    const cas: [number, string, unknown][] = [
      [401, 'SESSION', undefined],
      [403, 'NON_CONFIRME', undefined],
      [409, 'BROUILLON_MODIFIE', { version: 4 }],
      [409, 'DATE', { max: '2026-11-05' }],
      [422, 'ANOMALIES', [{ code: 'X', path: 'a', message: 'm' }]],
      [429, 'LIMITE', { reessayerApres: '2026-11-05T10:00:00Z' }],
      [500, 'INTERNE', { requete: 'r-1' }],
      [409, 'DOUBLON', { numero: 'F-1' }],
      [413, 'CORPS', undefined],
    ];
    for (const [statut, code, details] of cas) {
      expect(reactionDe(refus(statut, code, details))).toEqual(
        reaction(statut, { code, message: 'Un message du serveur.', details }),
      );
    }
  });

  test('un refus sans réponse ou inconnu dit la phrase générique, sans lever', () => {
    expect(reactionDe(refus(0, 'RESEAU'))).toEqual({
      kind: 'message',
      texte: t.compte.erreurs.inconnue,
    });
    expect(reactionDe(refus(502, 'INCONNU')).kind).toBe('message');
  });

  test('estReseau : seulement sans réponse', () => {
    expect(estReseau(refus(0, 'RESEAU'))).toBe(true);
    expect(estReseau(refus(500, 'INTERNE'))).toBe(false);
    expect(estReseau(new TypeError('Failed to fetch'))).toBe(false);
  });

  test('panneAnonyme : un 5xx que le serveur du compte ne nomme pas', () => {
    expect(panneAnonyme(refus(502, 'INCONNU'))).toBe(true);
    expect(panneAnonyme(refus(500, 'INTERNE'))).toBe(false);
    expect(panneAnonyme(refus(502, 'ENVOI'))).toBe(true);
    expect(panneAnonyme(refus(502, 'ENVOI'), ['ENVOI', 'INTERNE'])).toBe(false);
    expect(panneAnonyme(refus(409, 'DOUBLON'))).toBe(false);
  });

  test('REGLE : le message de l’erreur de la base est details.message', () => {
    const e = refus(409, 'REGLE', { message: 'PAIEMENT_EXCESSIF', sqlstate: 'P0001' });
    expect(regleDe(e)).toBe('PAIEMENT_EXCESSIF');
    expect(echecDe(e)).toEqual({ code: 'P0001', message: 'PAIEMENT_EXCESSIF' });
    expect(regleDe(refus(409, 'DOUBLON', { message: 'x' }))).toBeUndefined();
    expect(regleDe(refus(409, 'REGLE', 'mal formé'))).toBeUndefined();
  });

  test('echecDe : un 404 se dit « droits » (42501), un état SQL de CORPS reste lisible', () => {
    expect(echecDe(refus(404, 'INTROUVABLE'))).toEqual({ code: '42501' });
    expect(echecDe(refus(400, 'CORPS', { sqlstate: '23514' }))).toEqual({ code: '23514' });
    expect(echecDe(refus(500, 'INTERNE', { requete: 'r' }))).toEqual({});
  });

  test('codeDeConservation : mêmes codes que persistence.ts pour PostgREST', () => {
    expect(codeDeConservation(refus(0, 'RESEAU'))).toBe('RESEAU');
    expect(codeDeConservation(refus(500, 'INTERNE'))).toBe('RESEAU');
    expect(codeDeConservation(refus(502, 'INCONNU'))).toBe('RESEAU');
    expect(codeDeConservation(refus(401, 'SESSION'))).toBe('SESSION');
    expect(codeDeConservation(refus(409, 'REGLE'))).toBe('REFUS');
    expect(codeDeConservation(refus(404, 'INTROUVABLE'))).toBe('REFUS');
  });
});
