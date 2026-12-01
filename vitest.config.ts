import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests: no FXServer, no database.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: [...configDefaults.exclude, 'tests/integration/**'],
    environment: 'node',
  },
});
