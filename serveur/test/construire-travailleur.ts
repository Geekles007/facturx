/**
 * `globalSetup` de Vitest : construit le travailleur des validations (`src/validateur-travailleur.ts`)
 * avec la config de tsup de `dist/` (mêmes options, même dépendances externes), dans le dossier que
 * lisent les tests (`travailleur.ts`). Une fois par passage, avant tout fichier de test.
 */
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';
import config from '../tsup.config.ts';
import { DOSSIER_TRAVAILLEUR } from './travailleur.ts';

export default async function construire(): Promise<void> {
  const options = Array.isArray(config) ? config[0] : config;
  if (typeof options !== 'object' || options === null) throw new Error('tsup.config.ts illisible');
  const entree = (options.entry as Record<string, string>)['validateur-travailleur'];
  if (!entree) throw new Error('tsup.config.ts : point d’entrée validateur-travailleur absent');
  const racine = new URL('../', import.meta.url);
  await build({
    ...options,
    config: false,
    silent: true,
    entry: { 'validateur-travailleur': fileURLToPath(new URL(entree, racine)) },
    outDir: fileURLToPath(DOSSIER_TRAVAILLEUR),
    clean: true,
  });
}
