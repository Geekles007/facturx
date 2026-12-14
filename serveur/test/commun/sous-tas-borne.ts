/**
 * Lance un script de ce dossier dans un processus Node au tas plafonné à 256 Mo
 * (`--max-old-space-size=256`) et rend le JSON qu'il affiche : un script qui dépasse le tas meurt là,
 * de mémoire, et non avec les tests. Le script est d'abord empaqueté par tsup (ses imports sont du
 * TypeScript, que Node ne résout pas seul), tout embarqué, dans un dossier temporaire.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'tsup';

const executer = promisify(execFile);

export async function sousTasBorne<T>(script: string, optionsNode: string[] = []): Promise<T> {
  const sortie = await mkdtemp(join(tmpdir(), 'facturx-tas-'));
  try {
    await build({
      entry: { script: fileURLToPath(new URL(script, import.meta.url)) },
      outDir: sortie,
      format: ['esm'],
      platform: 'node',
      target: 'node22',
      noExternal: [/.*/],
      silent: true,
      config: false,
      dts: false,
      clean: false,
      // `import.meta.url`, `require` et la résolution des modules de Node sont ceux du processus fils.
      banner: {
        js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      },
    });
    const { stdout } = await executer(
      process.execPath,
      ['--max-old-space-size=256', ...optionsNode, join(sortie, 'script.js')],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as T;
  } finally {
    await rm(sortie, { recursive: true, force: true });
  }
}
