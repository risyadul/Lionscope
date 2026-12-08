import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Ensures the production dashboard bundle (`dashboard/dist`) is freshly built once before
 * Playwright workers start so `reportCsp.spec.ts` always tests the current build under
 * `createLionscopeServer` + strict `applySecurityHeaders` CSP.
 */
export default function globalSetup() {
  execFileSync('npm', ['run', 'build', '-w', '@lionscope/dashboard'], {
    cwd: root,
    stdio: 'inherit',
  });
}
