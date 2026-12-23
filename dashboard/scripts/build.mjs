import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(scriptDir, '..');
const configFile = path.join(dashboardDir, 'vite.config.ts');
function parseOutDir(argv) {
  let outDir = path.join(dashboardDir, 'dist');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out-dir requires a path');
      outDir = path.resolve(dashboardDir, value);
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return outDir;
}

await build({ root: dashboardDir, configFile, build: { outDir: parseOutDir(process.argv.slice(2)) } });
