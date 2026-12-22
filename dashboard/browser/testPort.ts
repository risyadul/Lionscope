export const DEFAULT_UI_TEST_PORT = 4178;

/**
 * Resolves the loopback fixture port used by Playwright and its Vite fixture server.
 * Set `LIONSCOPE_UI_TEST_PORT` to run `npm run test:ui` concurrently across multiple worktrees.
 */
export function resolveUiTestPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LIONSCOPE_UI_TEST_PORT?.trim();
  if (!raw) return DEFAULT_UI_TEST_PORT;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid LIONSCOPE_UI_TEST_PORT="${raw}": expected an integer port (1024-65535).`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid LIONSCOPE_UI_TEST_PORT="${raw}": expected an integer port (1024-65535).`);
  }
  return parsed;
}
