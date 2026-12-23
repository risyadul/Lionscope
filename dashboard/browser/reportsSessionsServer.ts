/**
 * Shared harness for the Reports Sessions and Compare browser specs: builds the dashboard, serves it with the real
 * R4 `/api/reports/*` routes over a temporary session store, and checks overflow, contrast and page problems.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { serializeRecordedSessionJsonl, type RecordedSessionV1 } from '@lionscope/protocol/reports';
import { handleReportsHttp, handlesReportsPath } from '../../server/src/http/reports.ts';
import { applySecurityHeaders } from '../../server/src/http/securityHeaders.ts';
import { createStaticHandler } from '../../server/src/http/staticFiles.ts';
import type { RecorderStatus } from '../../server/src/reports/recorderTypes.ts';
import { RecordedSessionStore } from '../../server/src/reports/sessionStore.ts';
import { attachLiveFixture, serveStatus, closeHttpServer } from './closeHttpServer.ts';

const dashboardDir = fileURLToPath(new URL('..', import.meta.url));
export const shotsDir = process.env.LIONSCOPE_SESSIONS_SHOTS_DIR?.trim() || null;

export interface RunningServer {
  baseUrl: string;
  sessionsDir: string;
  close: () => Promise<void>;
}

/** Temporary directories created by this worker, removed by `cleanupTempDirs`. */
const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Builds the production dashboard into a temporary directory. */
export function buildDashboardDist(): string {
  const distDir = makeTempDir('lionscope-sessions-dist-');
  execFileSync(process.execPath, [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', distDir], {
    cwd: dashboardDir,
    stdio: 'pipe',
  });
  return distDir;
}

function writeSession(dir: string, recorded: RecordedSessionV1) {
  writeFileSync(path.join(dir, `${recorded.header.id}.jsonl`), serializeRecordedSessionJsonl(recorded), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${recorded.header.id}.meta.json`), `${JSON.stringify(recorded.header)}\n`, {
    mode: 0o600,
  });
}

export interface ReportsServerOptions {
  recorder?: RecorderStatus;
  rawFiles?: readonly { name: string; content: Buffer | string }[];
}

/** Serves the built dashboard and the real R4 `/api/reports/*` routes over its own session store. */
export async function startReportsServer(
  distDir: string,
  sessions: RecordedSessionV1[],
  options: ReportsServerOptions = {},
): Promise<RunningServer> {
  const sessionsDir = path.join(makeTempDir('lionscope-sessions-store-'), 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  for (const session of sessions) writeSession(sessionsDir, session);
  for (const raw of options.rawFiles ?? []) {
    writeFileSync(path.join(sessionsDir, raw.name), raw.content, { mode: 0o600 });
  }
  const store = new RecordedSessionStore({ dir: sessionsDir, activeSessionId: () => null });
  const staticHandler = createStaticHandler(distDir, false);
  const recorder: RecorderStatus = options.recorder ?? {
    enabled: true,
    recording: false,
    activeSessionId: null,
    notice: null,
  };
  let port = 0;
  let baseUrl = '';
  const server = createServer((req, res) => {
    applySecurityHeaders(res);
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (serveStatus(pathname, res)) return;
    if (handlesReportsPath(pathname)) {
      void handleReportsHttp(req, res, pathname, {
        port,
        allowedOrigins: () => new Set([baseUrl]),
        store,
        recorderStatus: () => recorder,
      });
      return;
    }
    void staticHandler(req, res, pathname);
  });
  attachLiveFixture(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    sessionsDir,
    close: () => closeHttpServer(server),
  };
}

export function url(server: RunningServer, search: string): string {
  return `${server.baseUrl}/reports?${search}`;
}

export async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

export async function box(locator: Locator) {
  const result = await locator.boundingBox();
  if (!result) throw new Error(`Expected a visible box for ${String(locator)}`);
  return result;
}

export async function isTouchLayout(page: Page): Promise<boolean> {
  return page.evaluate(() => window.innerWidth <= 640 || window.matchMedia('(any-pointer: coarse)').matches);
}

export async function trackPageProblems(page: Page) {
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  await page.exposeBinding('__sessionsCspViolation', (_source, detail: string) => {
    problems.push(`csp: ${detail}`);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __sessionsCspViolation?: (detail: string) => void })
        .__sessionsCspViolation;
      report?.(`${event.violatedDirective}: ${event.blockedURI || 'inline'}`);
    });
  });
  return problems;
}

/** WCAG contrast between an element's text colour and the first opaque background behind it. */
export async function textContrast(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const parse = (value: string) => {
      const match = /rgba?\(([^)]+)\)/.exec(value);
      const parts = match ? match[1]!.split(',').map((part) => Number.parseFloat(part)) : [0, 0, 0, 0];
      return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
    };
    const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
      const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const fg = parse(getComputedStyle(element).color);
    let node: Element | null = element;
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    while (node) {
      const candidate = parse(getComputedStyle(node).backgroundColor);
      if (candidate.a >= 0.99) {
        bg = candidate;
        break;
      }
      node = node.parentElement;
    }
    const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
    return (hi! + 0.05) / (lo! + 0.05);
  });
}

export async function shoot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, name), fullPage: true });
}

export function shouldShoot(width: number, projectName: string): boolean {
  return (width === 1440 || width === 430) && !projectName.startsWith('wide');
}

export async function reportsLink(page: Page, name: string) {
  if (page.viewportSize()!.width < 1024) {
    await page.getByRole('button', { name: /Workspaces/ }).click();
    await page.locator('.mode-drawer').getByRole('button', { name: 'Reports', exact: true }).click();
  }
  return page.getByRole('link', { name, exact: true });
}
