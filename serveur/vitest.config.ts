import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Le travailleur des validations, construit par tsup comme dans dist/ (voir le fichier).
    globalSetup: ['test/construire-travailleur.ts'],
  },
});
