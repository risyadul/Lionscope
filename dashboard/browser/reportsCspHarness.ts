/**
 * Shared production-CSP server and tracker helpers for Reports shell and per-page CSP specs.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  serializeRecordedSessionJsonl,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { handleReportsHttp, handlesReportsPath } from '../../server/src/http/reports.ts';
import { CONTENT_SECURITY_POLICY, applySecurityHeaders } from '../../server/src/http/securityHeaders.ts';
import { createStaticHandler } from '../../server/src/http/staticFiles.ts';
import type { RecorderStatus } from '../../server/src/reports/recorderTypes.ts';
import { RecordedSessionStore } from '../../server/src/reports/sessionStore.ts';
import { attachLiveFixture, serveStatus, closeHttpServer } from './closeHttpServer.ts';

const dashboardDir = fileURLToPath(new URL('..', import.meta.url));
export const STALE_DASHBOARD_DIST = fileURLToPath(new URL('../dist', import.meta.url));

export interface CspServerHandle {
  sockets: ReturnType<typeof attachLiveFixture>;
  baseUrl: string;
  distDir: string;
  close: () => Promise<void>;
}

function writeSessionFile(dir: string, recorded: RecordedSessionV1) {
  writeFileSync(path.join(dir, `${recorded.header.id}.jsonl`), serializeRecordedSessionJsonl(recorded), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${recorded.header.id}.meta.json`), `${JSON.stringify(recorded.header)}\n`, {
    mode: 0o600,
  });
}

/** Builds a clean production dashboard bundle and serves `/reports*` + `/api/reports/*` with real CSP headers. */
export async function startCspServer(
  sessions: RecordedSessionV1[],
  options: { recorder?: RecorderStatus } = {},
): Promise<CspServerHandle> {
  const workDir = mkdtempSync(path.join(tmpdir(), 'lionscope-reports-csp-'));
  const distDir = path.join(workDir, 'dist');
  const sessionsDir = path.join(workDir, 'sessions');
  mkdirSync(distDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  execFileSync(process.execPath, [path.join(dashboardDir, 'scripts/build.mjs'), '--out-dir', distDir], {
    cwd: dashboardDir,
    stdio: 'pipe',
  });

  for (const session of sessions) writeSessionFile(sessionsDir, session);

  const store = new RecordedSessionStore({ dir: sessionsDir, activeSessionId: () => null });
  const staticHandler = createStaticHandler(distDir, false);
  const recorder: RecorderStatus = options.recorder ?? {
    enabled: false,
    recording: false,
    activeSessionId: null,
    notice: null,
  };

  let port = 0;
  let baseUrl = '';
  const server: Server = createServer((req, res) => {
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

  const sockets = attachLiveFixture(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    sockets,
    baseUrl,
    distDir,
    close: async () => {
      await closeHttpServer(server);
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Reads all CSS asset files from the freshly built production bundle. */
export function readBuiltCssAssets(distDir: string): string {
  const assetsDir = path.join(distDir, 'assets');
  return readdirSync(assetsDir)
    .filter((file) => file.endsWith('.css'))
    .map((file) => readFileSync(path.join(assetsDir, file), 'utf8'))
    .join('\n');
}

export async function attachCspViolationTracker(page: Page): Promise<{
  cspViolations: string[];
  pageErrors: string[];
  consoleErrors: string[];
}> {
  const cspViolations: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.exposeBinding('__reportCspViolation', (_source, detail: string) => {
    cspViolations.push(detail);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __reportCspViolation?: (detail: string) => void })
        .__reportCspViolation;
      report?.(`${event.violatedDirective}: ${event.blockedURI || event.sample || 'inline'}`);
    });
  });

  return { cspViolations, pageErrors, consoleErrors };
}

export async function assertCleanCspState(page: Page, cspViolations: string[], phase: string): Promise<void> {
  const inlineStyleElements = await page.evaluate(() => document.querySelectorAll('style').length);
  expect(cspViolations, `CSP violations during ${phase}`).toEqual([]);
  expect(inlineStyleElements, `<style> elements during ${phase}`).toBe(0);
}

/** Moves keyboard focus via Tab so `:focus-visible`-gated tooltips open reliably on mouse and touch projects. */
export async function focusViaKeyboardTab(page: Page, target: Locator, maxTabs = 40): Promise<void> {
  for (let i = 0; i < maxTabs; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => document.activeElement === el)) return;
  }
  throw new Error(`Did not reach ${target} via Tab within ${maxTabs} presses`);
}

export function makeShellCspSession(
  id: string,
  title: string,
  overrides: Partial<RecordedSessionHeader> = {},
): RecordedSessionV1 {
  const { app, device, network, privacy, ...rest } = overrides;
  return {
    header: {
      type: 'header',
      id,
      schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
      startedAt: 1_760_100_000_000,
      endedAt: 1_760_100_480_000,
      status: 'complete',
      title,
      kept: false,
      ...rest,
      app: {
        packageName: 'com.example.notes',
        versionName: '1.4.0',
        versionCode: 140,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: null,
        ...app,
      },
      device: {
        model: 'Pixel 8',
        apiLevel: 35,
        emulator: true,
        renderer: null,
        refreshRateHz: 60,
        cores: 8,
        ...device,
      },
      network: {
        type: 'wifi',
        mocksActive: false,
        ...network,
      },
      privacy: {
        storageRead: true,
        networkBodies: true,
        ...privacy,
      },
    },
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
  };
}

export { CONTENT_SECURITY_POLICY };

export async function assertFocusedContrast(page: Page, selector: string, name: string) {
  const contrast = await page
    .locator(selector)
    .first()
    .evaluate((node) => {
      function luminance(rgb: string) {
        const [r, g, b] = rgb
          .match(/[\d.]+/g)!
          .map(Number)
          .map((channel) => channel / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      }
      const style = getComputedStyle(node);
      let background = node;
      while (background.parentElement && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)')
        background = background.parentElement;
      const panel = luminance(getComputedStyle(background).backgroundColor);
      const ratio = (value: string) => {
        const l = luminance(value);
        return (Math.max(l, panel) + 0.05) / (Math.min(l, panel) + 0.05);
      };
      return {
        text: ratio(style.color),
        focus: ratio(style.outlineColor),
        visible: style.outlineStyle !== 'none' && node.matches(':focus-visible'),
      };
    });
  expect(contrast.text, name).toBeGreaterThanOrEqual(4.5);
  expect(contrast.focus, name).toBeGreaterThanOrEqual(3);
  expect(contrast.visible, name).toBe(true);
}
