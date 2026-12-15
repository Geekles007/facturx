/** `GET /v1/compte` : l'entreprise de la clé, son offre et ce qui en est consommé. */
import { Hono } from 'hono';
import type { Dependances } from '../app.js';
import { aujourdhui } from '../commun/contexte.js';
import { systeme } from '../db.js';
import type { EnvApi } from './authentification.js';
import { facturesConsommees, OFFRES, offreActive } from './offres.js';

export function compte(deps: Dependances): Hono<EnvApi> {
  const app = new Hono<EnvApi>();

  app.get('/compte', async (c) => {
    const { entrepriseId, mode } = c.get('appelant');
    const jour = aujourdhui(c.req.raw, deps.config);
    const active = await offreActive(deps.sql, entrepriseId, jour);
    const plafonds = OFFRES[active.offre];
    const [entreprise, consommees, validations] = await systeme(deps.sql, async (q) => [
      (
        await q<{ nom: string | null; siren: string | null }[]>`
          select profil #>> '{seller,name}' as nom, profil #>> '{seller,siren}' as siren
            from public.entreprises where id = ${entrepriseId}`
      )[0],
      await facturesConsommees(q, entrepriseId, active),
      (
        await q<{ nombre: number }[]>`
          select nombre from public.compteurs_validations
           where entreprise_id = ${entrepriseId} and periode_debut = ${active.periodeDebut}::date`
      )[0]?.nombre ?? 0,
    ]);
    return c.json({
      entreprise: { nom: entreprise?.nom || null, siren: entreprise?.siren || null },
      offre: active.offre,
      mode,
      periode: { debut: active.periodeDebut, fin: active.periodeFin },
      factures: { quota: plafonds.factures, consommees },
      validations: { quota: plafonds.validations, consommees: validations },
    });
  });

  return app;
}
