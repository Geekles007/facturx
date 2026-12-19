import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Have I Been Pwned répond sans fuite par défaut (voir le fichier).
    setupFiles: ['test/sans-hibp.ts'],
    include: ['test/**/*.test.ts'],
    // Le travailleur des validations, construit par tsup comme dans dist/ (voir le fichier).
    globalSetup: ['test/construire-travailleur.ts'],
  },
});
