import { request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  serializeRecordedSessionJsonl,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { createLionscopeServer, type LionscopeServer } from '../../src/server.ts';
import { noEmulatorHost } from './emulators.ts';
import { FakeAdb, FakeDevice, fixture } from './fakes.ts';
import type { Client, RawResponse } from './net.ts';

export const PKG = 'com.example.shop';
export const SCREEN_KEY = `activity:${PKG}.CatalogActivity:Catalog`;

export function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  return {
    type: 'header',
    id: 'ses_http_01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt: 1_765_620_000_000,
    endedAt: 1_765_620_060_000,
    status: 'complete',
    title: 'Catalog release check: v2/beta',
    kept: false,
    app: {
      packageName: PKG,
      versionName: '2.4.0',
      versionCode: 20_400,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel 9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: { type: 'wifi', mocksActive: false },
    privacy: { storageRead: true, networkBodies: false },
    ...overrides,
  };
}

export function makeSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
  return {
    header: makeHeader(),
    visits: [
      {
        type: 'visit',
        visitId: 1,
        screenKey: SCREEN_KEY,
        label: 'Catalog',
        enterMs: 200,
        exitMs: 1_450,
        timeToReadyMs: 1_250,
        timeToReadyConfidence: 'measured',
        durationMs: 1_250,
        ongoing: false,
        frames: { total: 60, late: 3, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {
          api: { waitingMs: 820, parallelMs: 0, confidence: 'measured' },
        },
      },
      {
        type: 'visit',
        visitId: 2,
        screenKey: SCREEN_KEY,
        label: 'Catalog',
        enterMs: 2_000,
        exitMs: 2_900,
        timeToReadyMs: 650,
        timeToReadyConfidence: 'measured',
        durationMs: 900,
        ongoing: false,
        frames: { total: 50, late: 0, frozen: 0 },
        stalls: { count: 0, blockedMs: 0 },
        breakdown: {
          api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
        },
      },
    ],
    startups: [
      {
        type: 'startup',
        atMs: 0,
        launchType: 'cold',
        ttidMs: 540,
        ttfdMs: 920,
        source: 'sdk',
        phases: [{ kind: 'process_init', startMs: 0, durationMs: 120 }],
      },
    ],
    buckets: [
      {
        type: 'bucket',
        atMs: 0,
        frames: { total: 400, late: 3, frozen: 0 },
        cpuPercent: { mean: 22, max: 48 },
        memoryPssKbMax: 162_000,
        stallCount: 0,
        screen: SCREEN_KEY,
      },
    ],
    details: [
      {
        type: 'detail',
        visitId: 1,
        screenKey: SCREEN_KEY,
        slot: 'slowest',
        labels: ['GET api.example.com/v1/catalog/{id}'],
        libraries: ['com.squareup.okhttp3:okhttp'],
        spans: [
          {
            id: 1,
            parent: null,
            kind: 'api',
            nameIdx: 0,
            libIdx: 0,
            thread: 'main',
            startOffsetMs: 15,
            durationMs: 820,
            selfMs: 820,
            attribution: 'causal',
            confidence: 'measured',
          },
        ],
        spansTruncated: false,
        methodStats: null,
      },
    ],
    crashes: [],
    anrs: [],
    truncations: [],
    ...overrides,
  };
}

export function writeSession(dir: string, session: RecordedSessionV1): void {
  writeFileSync(path.join(dir, `${session.header.id}.jsonl`), serializeRecordedSessionJsonl(session), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${session.header.id}.meta.json`), `${JSON.stringify(session.header)}\n`, {
    mode: 0o600,
  });
}

export type ChunkedOversizeResult =
  { kind: 'response'; response: RawResponse } | { kind: 'reset'; code: 'ECONNRESET' | 'EPIPE' };

type ResetCode = 'ECONNRESET' | 'EPIPE';

function resetCodeOf(error: NodeJS.ErrnoException): ResetCode | null {
  return error.code === 'ECONNRESET' || error.code === 'EPIPE' ? error.code : null;
}

function closedBeforeResponse(reset: ResetCode | null): Error {
  return new Error(`Connection closed before a response${reset ? ` (${reset})` : ''}`);
}

/**
 * Sends one request and resolves with its response. With `ignoreWriteReset`, a reset while the body is still being
 * written is tolerated (the server may answer and close early), but a connection that closes without any response
 * rejects at once instead of leaving the test to time out.
 */
export function sendBodyRequest(
  port: number,
  rawPath: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  ignoreWriteReset = false,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let receivedResponse = false;
    let lastReset: ResetCode | null = null;
    const finish = (response: RawResponse) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      receivedResponse = true;
      let chunks = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (chunks += chunk));
      res.on('end', () => finish({ status: res.statusCode ?? 0, headers: res.headers, body: chunks }));
      // A response cut short still settles here, with the body read so far.
      res.on('close', () => finish({ status: res.statusCode ?? 0, headers: res.headers, body: chunks }));
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      const reset = resetCodeOf(error);
      if (ignoreWriteReset && reset !== null) {
        lastReset = reset;
        return;
      }
      fail(error);
    });
    req.on('close', () => {
      if (!receivedResponse) fail(closedBeforeResponse(lastReset));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function sendChunkedOversize(
  port: number,
  rawPath: string,
  headers: Record<string, string>,
): Promise<ChunkedOversizeResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let receivedResponse = false;
    let stopWriting = false;
    let lastResetCode: 'ECONNRESET' | 'EPIPE' | null = null;

    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method: 'POST',
        headers: { ...headers, 'Transfer-Encoding': 'chunked' },
      },
      (res) => {
        receivedResponse = true;
        stopWriting = true;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => {
          finish({ kind: 'response', response: { status: res.statusCode ?? 0, headers: res.headers, body } });
        });
        res.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ECONNRESET' || error.code === 'EPIPE') {
            if (res.statusCode !== undefined) {
              finish({ kind: 'response', response: { status: res.statusCode, headers: res.headers, body } });
            } else {
              finish({ kind: 'reset', code: error.code });
            }
            return;
          }
          fail(error);
        });
        res.on('close', () => {
          if (settled) return;
          if (res.statusCode !== undefined) {
            finish({ kind: 'response', response: { status: res.statusCode, headers: res.headers, body } });
          } else if (lastResetCode !== null) {
            finish({ kind: 'reset', code: lastResetCode });
          } else {
            fail(new Error('Response closed before completion'));
          }
        });
      },
    );

    const finish = (result: ChunkedOversizeResult) => {
      if (settled) return;
      settled = true;
      stopWriting = true;
      if (!req.destroyed) req.destroy();
      resolve(result);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      stopWriting = true;
      if (!req.destroyed) req.destroy();
      reject(error);
    };

    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') {
        stopWriting = true;
        lastResetCode = error.code;
        if (!receivedResponse) {
          finish({ kind: 'reset', code: error.code });
        }
        return;
      }
      fail(error);
    });

    const chunk = Buffer.alloc(512 * 1024, 0x61);
    let sent = 0;
    const writeNext = () => {
      while (sent < 18 && !stopWriting && !req.destroyed) {
        sent += 1;
        if (!req.write(chunk)) {
          req.once('drain', writeNext);
          return;
        }
      }
      if (!stopWriting && !req.destroyed) {
        req.end();
      }
    };
    writeNext();
  });
}

/**
 * Starts a body and never finishes it, so the server's body timeout answers. Settles on the response, or rejects
 * as soon as the connection closes without one.
 */
export function sendSlowTimedOutBody(
  port: number,
  rawPath: string,
  headers: Record<string, string>,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let receivedResponse = false;
    let lastReset: ResetCode | null = null;
    const req = request({ host: '127.0.0.1', port, path: rawPath, method: 'POST', headers }, (res) => {
      receivedResponse = true;
      let body = '';
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      };
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', finish);
      res.on('close', finish);
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      lastReset = resetCodeOf(error) ?? lastReset;
    });
    req.on('close', () => {
      if (receivedResponse || settled) return;
      settled = true;
      reject(closedBeforeResponse(lastReset));
    });
    req.write('{"partial":');
    // Never call req.end() — let the server trigger its body timeout cleanly.
  });
}

export interface ReportsHttpServerHandle {
  port: number;
  reportsDir: string;
  tmpDir: string;
  server: LionscopeServer;
}

export function createReportsHttpHarness() {
  let tmpDir: string | null = null;
  let server: LionscopeServer | null = null;
  const clients: Client[] = [];

  function trackClient(client: Client): Client {
    clients.push(client);
    return client;
  }

  async function startServer(
    opts: {
      maxStoredSessions?: number;
      maxStoreBytes?: number;
      reportsBodyTimeoutMs?: number;
    } = {},
  ): Promise<ReportsHttpServerHandle> {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'lionscope-reports-http-'));
    const dist = path.join(tmpDir, 'dist');
    const reportsDir = path.join(tmpDir, 'reports', 'sessions');
    mkdirSync(dist, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Lionscope</title>');

    const device = new FakeDevice();
    const adb = new FakeAdb(
      (args) => {
        if (args[0] === 'devices') return fixture('adb-devices.txt');
        if (args[2] === 'shell') {
          const cmd = args[3] ?? '';
          if (cmd === 'pm list packages') return `package:${PKG}\n`;
          if (cmd === `dumpsys package ${PKG}`) return fixture('dumpsys-package-debuggable-api35.txt');
          if (cmd === 'dumpsys connectivity') return fixture('dumpsys-connectivity-wifi-api35.txt');
        }
        return '';
      },
      (command) => device.handle(command),
    );

    server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb,
      emulatorHost: noEmulatorHost(),
      dashboardDir: dist,
      reportsDir,
      devicePollMs: 50,
      sessionIntervals: { cpuMs: 50, framesMs: 50, memoryMs: 50, logFlushMs: 20 },
      ...opts,
    });
    const { port } = await server.listen();
    return { port, reportsDir, tmpDir, server };
  }

  async function cleanup(): Promise<void> {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = null;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  }

  return { startServer, trackClient, cleanup };
}
