import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['packages/*/test/**/*.test.ts', 'deploy/*/test/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 240_000 },
});
