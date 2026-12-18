/**
 * La page d'activité de l'éditeur : l'objet `Activite` rendu en HTML complet, sans script, pensé pour un
 * téléphone. Toute valeur passe par l'échappement de `hono/html` (jamais `raw` sur une donnée).
 */
import { html } from 'hono/html';
import type { Activite, Alerte, Chiffres } from './activite.ts';

const FUSEAU = 'Europe/Paris';

const PARTS_DATE = new Intl.DateTimeFormat('fr-FR', {
  timeZone: FUSEAU,
  day: 'numeric',
  month: 'short',
});
const PARTS_HEURE = new Intl.DateTimeFormat('fr-FR', {
  timeZone: FUSEAU,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const CLE_JOUR = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSEAU,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** `12 déc.` */
const dateCourte = (iso: string): string => PARTS_DATE.format(new Date(iso));
/** `14:05` */
const heure = (iso: string): string => PARTS_HEURE.format(new Date(iso));
/** `18 déc. 14:05` */
const dateEtHeure = (iso: string): string => `${dateCourte(iso)} ${heure(iso)}`;

/** Le jour de Paris d'un instant, `AAAA-MM-JJ`. */
const jourDe = (iso: string): string => CLE_JOUR.format(new Date(iso));

/** La veille d'un jour `AAAA-MM-JJ`. */
function veilleDe(jour: string): string {
  const d = new Date(`${jour}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const nombre = (n: number | null): string => (n === null ? '—' : String(n));

const LIGNES: { libelle: string; valeur: (c: Chiffres) => number | null }[] = [
  { libelle: 'Comptes créés', valeur: (c) => c.comptes },
  { libelle: 'Factures', valeur: (c) => c.factures },
  { libelle: 'dont API', valeur: (c) => c.facturesApi },
  { libelle: 'Validations', valeur: (c) => c.validations },
  { libelle: 'Clés créées', valeur: (c) => c.cles },
];

const TEXTE_ALERTE: Record<Alerte['type'], (date: string) => string> = {
  en_retard: (d) => `Paiement en retard — %s (depuis le ${d})`,
  suspendu: (d) => `Paiement suspendu — %s (depuis le ${d})`,
  suppression: (d) => `Suppression demandée — %s (le ${d})`,
};

function texteAlerte(a: Alerte): string {
  // L'entreprise est insérée après coup : un `%s` ou `$&` de son nom ne doit rien déclencher.
  const [avant, apres] = TEXTE_ALERTE[a.type](dateCourte(a.depuis)).split('%s') as [string, string];
  return `${avant}${a.entreprise}${apres}`;
}

function quand(le: string, genereLe: string): string {
  const jour = jourDe(le);
  const aujourdhui = jourDe(genereLe);
  if (jour === aujourdhui) return heure(le);
  if (jour === veilleDe(aujourdhui)) return 'hier';
  return dateCourte(le);
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 40rem; padding: 1rem; }
  h1 { font-size: 1.25rem; margin: 0; }
  h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
  header p { margin: 0; opacity: .7; }
  table { border-collapse: collapse; width: 100%; }
  th, td { padding: .4rem .25rem; border-bottom: 1px solid #8884; }
  th:first-child, td:first-child { text-align: left; font-weight: normal; }
  thead th { font-weight: 600; }
  th:not(:first-child), td:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: .4rem 0; border-bottom: 1px solid #8884; }
  .quand { display: inline-block; min-width: 4.5rem; opacity: .7; }
  footer { margin-top: 1.5rem; display: flex; gap: 1.25rem; }
  footer a { padding: .5rem 0; }
`;

export function pageActivite(a: Activite): string {
  const { jour, semaine, mois } = a.periodes;
  const { starter, pro, business, enRetard } = a.abonnements;
  const alertes =
    a.alertes.length === 0
      ? ''
      : html`<h2>Alertes</h2><ul>${a.alertes.map((x) => html`<li>${texteAlerte(x)}</li>`)}</ul>`;
  const fil =
    a.fil.length === 0
      ? html`<p>Rien pour l’instant.</p>`
      : html`<ul>${a.fil.map(
          (e) => html`<li><span class="quand">${quand(e.le, a.genereLe)}</span> ${e.texte}</li>`,
        )}</ul>`;
  return String(html`<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>facturx · activité</title>
<style>${STYLE}</style>
</head>
<body>
<header><h1>facturx · activité</h1><p>${dateEtHeure(a.genereLe)}</p></header>
<main>
<table>
<thead><tr><th></th><th>Aujourd’hui</th><th>7 jours</th><th>Ce mois</th></tr></thead>
<tbody>${LIGNES.map(
    (l) =>
      html`<tr><th scope="row">${l.libelle}</th><td>${nombre(l.valeur(jour))}</td><td>${nombre(l.valeur(semaine))}</td><td>${nombre(l.valeur(mois))}</td></tr>`,
  )}</tbody>
</table>
<p>Abonnements : Starter ${starter} · Pro ${pro} · Business ${business} · en retard ou suspendus ${enRetard}</p>
${alertes}
<h2>Dernières activités</h2>
${fil}
</main>
<footer>
<a href="/stats/">Visites</a>
<a href="/stats/compteurs.html">Compteurs</a>
<a href="https://www.npmjs.com/package/facturx-sdk">npm</a>
</footer>
</body>
</html>`);
}
