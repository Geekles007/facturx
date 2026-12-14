/**
 * Les deux chemins du serveur vers la base. La connexion est celle de `facturx_serveur`, qui ne lit
 * rien seule (`noinherit`) : chaque transaction choisit son rôle par `set local role`, qui retombe à
 * la fin de la transaction.
 *   - `enTantQue` : les routes de données, sous la RLS, pour l'utilisateur de la session ;
 *   - `systeme` : les chemins système (émission, import, relances, purge), sans RLS.
 */
import postgres, { type Sql } from 'postgres';

export function connecter(url: string): Sql {
  return postgres(url, {
    // Une émission ne tient qu'une connexion (sa transaction) ; dix suffisent au serveur.
    max: 10,
    // Secondes : une connexion inactive est rendue.
    idle_timeout: 20,
    onnotice: () => {},
  });
}

/** Une transaction sous `facturx_systeme` : `BYPASSRLS`, aucun droit sur le schéma. */
export function systeme<T>(sql: Sql, fn: (q: Sql) => Promise<T>): Promise<T> {
  return sql.begin(async (q) => {
    await q`set local role facturx_systeme`;
    return fn(q as unknown as Sql);
  }) as Promise<T>;
}

/** Une transaction sous `facturx_utilisateur` pour `userId` : la RLS ne montre que ses entreprises. */
export function enTantQue<T>(sql: Sql, userId: string, fn: (q: Sql) => Promise<T>): Promise<T> {
  return sql.begin(async (q) => {
    // Le réglage d'abord, local à la transaction, puis le rôle : `mes_entreprises()` le lit.
    await q`select set_config('facturx.utilisateur', ${userId}, true)`;
    await q`set local role facturx_utilisateur`;
    return fn(q as unknown as Sql);
  }) as Promise<T>;
}
