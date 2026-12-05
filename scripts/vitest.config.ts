import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'scripts',
    environment: 'node',
    include: ['overhead/test/**/*.test.mjs'],
    testTimeout: 60_000,
  },
});
