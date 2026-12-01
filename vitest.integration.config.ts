import { defineConfig } from 'vitest/config';

// The repositories' SQL against a real MariaDB (docker compose locally, a service container in CI).
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['tests/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30000,
  },
});
