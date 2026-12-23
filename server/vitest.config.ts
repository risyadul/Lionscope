import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'server',
    environment: 'node',
    include: ['test/**/*.test.ts'],
    env: { LIONSCOPE_LOG: 'silent', LIONSCOPE_ANDROID_CLI: '/nonexistent/android' },
  },
});
