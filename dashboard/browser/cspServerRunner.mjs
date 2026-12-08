import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { createLionscopeServer } from '../../server/src/server.ts';
import { FakeAdb } from '../../server/test/helpers/fakes.ts';
import { buildSyntheticAfterReportSnapshot, buildSyntheticReportSnapshot } from './fixture/reportData.ts';

const dashboardDist = fileURLToPath(new URL('../dist', import.meta.url));
const reportId = process.argv[2] || 'rpt_m1770000_a1b2c3d4';
const afterReportId = process.argv[3] || 'rpt_m1770001_e5f6a7b8';

const tempDir = await mkdtemp(path.join(tmpdir(), 'lionscope-csp-report-'));
const reportsDir = path.join(tempDir, 'reports');
const server = createLionscopeServer({
  port: 0,
  devicePort: 0,
  adb: new FakeAdb(() => 'List of devices attached\n'),
  dashboardDir: dashboardDist,
  reportsDir,
});

await server.reports.save(
  buildSyntheticReportSnapshot({
    id: reportId,
    title: 'ShopApp v4.18.0-debug — Checkout & Feed Profiling',
  }),
);
await server.reports.save(
  buildSyntheticAfterReportSnapshot({
    id: afterReportId,
    title: 'ShopApp v4.18.1-debug — Post-Optimization',
  }),
);

const addr = await server.listen();
process.stdout.write(`READY http://127.0.0.1:${addr.port}\n`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await server.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    process.exit(0);
  }
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.stdin.resume();
process.stdin.on('end', () => void shutdown());
