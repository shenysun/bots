import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['selfcheck/**/*.test.ts'],
  },
});
