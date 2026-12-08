import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const runnerPath = fileURLToPath(new URL('./cspServerRunner.mjs', import.meta.url));
const tsxBin = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));
const SAVED_REPORT_ID = 'rpt_m1770000_a1b2c3d4';
const AFTER_REPORT_ID = 'rpt_m1770001_e5f6a7b8';

let child: ChildProcess | null = null;
let baseUrl = '';

function startCspServer(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(tsxBin, [runnerPath, SAVED_REPORT_ID, AFTER_REPORT_ID], {
      cwd: rootDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error(`CSP server startup timed out.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 15_000);

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /^READY (http:\/\/127\.0\.0\.1:\d+)$/m.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve({ proc, url: match[1] });
      }
    });
    proc.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`CSP server exited early (${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
    });
  });
}

test.beforeAll(async () => {
  const started = await startCspServer();
  child = started.proc;
  baseUrl = started.url;
});

test.afterAll(async () => {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child!.once('exit', () => resolve());
  });
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
});

test('production dashboard/dist served with strict CSP emits zero securitypolicyviolation events on ?view=report', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(() => {
    const violations: Array<{
      violatedDirective: string;
      effectiveDirective: string;
      blockedURI: string;
      sourceFile: string;
    }> = [];
    (window as unknown as Record<string, unknown>).__cspViolations = violations;
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push({
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
        sourceFile: event.sourceFile,
      });
    });
  });

  const response = await page.goto(`${baseUrl}/?view=report&reportId=${SAVED_REPORT_ID}`);
  expect(response).not.toBeNull();
  const cspHeader = response!.headers()['content-security-policy'] ?? '';
  expect(cspHeader).toContain("default-src 'self'");
  expect(cspHeader).toContain("style-src 'self'");
  expect(cspHeader).toContain("font-src 'self'");

  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByTestId('report-workspace')).toBeVisible();
  await expect(page.getByRole('heading', { name: /ShopApp v4\.18\.0-debug/ })).toBeVisible();

  // Exercise Base UI Select
  await page.getByRole('combobox', { name: 'Select report source' }).click();
  await expect(page.getByRole('option', { name: /ShopApp v4\.18\.0-debug/ })).toBeVisible();
  await page.getByRole('option', { name: /ShopApp v4\.18\.0-debug/ }).click();

  // Exercise Base UI Popover (Details)
  await page.getByRole('button', { name: 'Session details and privacy' }).click();
  await expect(page.getByText('Snapshot Metadata & Privacy')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  // Exercise Base UI Dialog (Edit)
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByRole('heading', { name: 'Edit Report Details' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Exercise Base UI Tabs (Supporting Evidence)
  await page.getByRole('tab', { name: /Slow HTTP & DB/ }).click();
  await expect(
    page.getByRole('region', { name: 'Slow HTTP and DB table' }).getByText('POST /v1/risk/score'),
  ).toBeVisible();

  // Exercise Base UI Tooltip (KPI info button)
  const kpiInfo = page.getByRole('button', { name: 'About Startup TTID' });
  await kpiInfo.hover();
  await kpiInfo.focus();

  // Exercise Before vs After Compare mode under strict CSP
  await page.getByRole('button', { name: 'Compare (Before vs After)' }).click();
  await expect(page.getByTestId('report-compare-view')).toBeVisible();
  await expect(page.getByTestId('condition-matched-banner')).toBeVisible();

  // Exercise Compare Base UI Select, Swap, Tooltip, and sortable delta tables
  await page.getByRole('combobox', { name: 'Select after candidate snapshot' }).click();
  await expect(page.getByRole('option', { name: /ShopApp v4\.18\.1-debug/ })).toBeVisible();
  await page.getByRole('option', { name: /ShopApp v4\.18\.1-debug/ }).click();

  await page.getByRole('button', { name: 'Swap Before and After snapshots' }).click();
  const compareKpiInfo = page.getByRole('button', { name: 'About Jank Rate delta' });
  await compareKpiInfo.hover();
  await compareKpiInfo.focus();
  await page
    .getByRole('region', { name: 'Paired screen deltas' })
    .getByRole('button', { name: 'Screen' })
    .click();

  const violations = await page.evaluate(
    () => (window as unknown as { __cspViolations?: unknown[] }).__cspViolations ?? [],
  );
  expect(violations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
