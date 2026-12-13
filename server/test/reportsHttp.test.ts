import { request } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  parseRecordedSessionJson,
  RECORDED_SESSION_SCHEMA_VERSION,
  serializeRecordedSessionJsonl,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { CONTENT_SECURITY_POLICY } from '../src/http/securityHeaders.ts';
import { createLionscopeServer, type LionscopeServer } from '../src/server.ts';
import { noEmulatorHost } from './helpers/emulators.ts';
import { FakeAdb, FakeDevice, fixture } from './helpers/fakes.ts';
import { Client, rawRequest, type RawResponse } from './helpers/net.ts';

const PKG = 'com.example.shop';
const SCREEN_KEY = `activity:${PKG}.CatalogActivity:Catalog`;

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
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

function makeSession(overrides: Partial<RecordedSessionV1> = {}): RecordedSessionV1 {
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

function writeSession(dir: string, session: RecordedSessionV1): void {
  writeFileSync(path.join(dir, `${session.header.id}.jsonl`), serializeRecordedSessionJsonl(session), {
    mode: 0o600,
  });
  writeFileSync(path.join(dir, `${session.header.id}.meta.json`), `${JSON.stringify(session.header)}\n`, {
    mode: 0o600,
  });
}

function sendBodyRequest(
  port: number,
  rawPath: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  ignoreWriteReset = false,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      let chunks = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (chunks += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: chunks }));
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (ignoreWriteReset && (error.code === 'ECONNRESET' || error.code === 'EPIPE')) return;
      reject(error);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sendChunkedOversize(
  port: number,
  rawPath: string,
  headers: Record<string, string>,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method: 'POST',
        headers: { ...headers, 'Transfer-Encoding': 'chunked' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') return;
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    const chunk = 'a'.repeat(512 * 1024);
    for (let i = 0; i < 18; i += 1) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    req.end();
  });
}

function sendSlowTimedOutBody(
  port: number,
  rawPath: string,
  headers: Record<string, string>,
): Promise<RawResponse> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: rawPath, method: 'POST', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', () => undefined);
    req.write('{"partial":');
    // Never call req.end() — let the server trigger its body timeout cleanly.
  });
}

describe('Lionscope /api/reports HTTP API', () => {
  let tmpDir: string | null = null;
  let server: LionscopeServer | null = null;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = null;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  async function startServer(
    opts: {
      maxStoredSessions?: number;
      maxStoreBytes?: number;
      reportsBodyTimeoutMs?: number;
    } = {},
  ) {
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
    return { port, reportsDir, server };
  }

  it('serves list, session read + R2 analysis, visit detail, PATCH keep/rename, DELETE, and export -> import round-trip', async () => {
    const { port, reportsDir } = await startServer();

    // 1. Empty list.
    const emptyList = await rawRequest(port, '/api/reports/sessions');
    expect(emptyList.status).toBe(200);
    expect(emptyList.headers['cache-control']).toBe('no-store');
    expect(emptyList.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(emptyList.headers['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
    expect(JSON.parse(emptyList.body)).toMatchObject({
      sessions: [],
      totalBytes: 0,
      limits: { maxStoredSessions: 30 },
      recorder: { enabled: true, recording: false, activeSessionId: null },
    });

    // Seed two sessions.
    const older = makeSession({
      header: makeHeader({ id: 'ses_older_01', startedAt: 1_765_620_000_000, title: 'Baseline v1' }),
    });
    const newer = makeSession({
      header: makeHeader({
        id: 'ses_newer_02',
        startedAt: 1_765_620_050_000,
        endedAt: 1_765_620_110_000,
        title: 'Catalog release check: v2/beta',
      }),
    });
    writeSession(reportsDir, older);
    writeSession(reportsDir, newer);

    // 2. List returns newest-first + HEAD works without body.
    const listRes = await rawRequest(port, '/api/reports/sessions');
    expect(listRes.status).toBe(200);
    const listBody = JSON.parse(listRes.body) as { sessions: Array<{ id: string }> };
    expect(listBody.sessions.map((s) => s.id)).toEqual(['ses_newer_02', 'ses_older_01']);

    const listHead = await rawRequest(port, '/api/reports/sessions', 'HEAD');
    expect(listHead.status).toBe(200);
    expect(listHead.body).toBe('');

    // 3. GET /api/reports/sessions/:id returns R2 analysis + raw records + detailRefs.
    const readRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02');
    expect(readRes.status).toBe(200);
    const readBody = JSON.parse(readRes.body) as {
      session: RecordedSessionV1;
      detailRefs: Array<{ visitId: number; slot: string; spanCount: number }>;
      analysis: { screens: Array<{ medianTimeToReadyMs: number; status: string }>; headline: string };
      active: boolean;
      droppedTrailingLine: boolean;
    };
    expect(readBody.session.header.id).toBe('ses_newer_02');
    expect(readBody.session.visits).toHaveLength(2);
    expect(readBody.session.buckets).toHaveLength(1);
    expect(readBody.detailRefs).toEqual([
      {
        visitId: 1,
        screenKey: SCREEN_KEY,
        slot: 'slowest',
        spanCount: 1,
        spansTruncated: false,
        hasMethodStats: false,
      },
    ]);
    expect(readBody.analysis.screens[0]?.medianTimeToReadyMs).toBe(950);
    expect(readBody.analysis.screens[0]?.status).toBe('ok');
    expect(readBody.active).toBe(false);
    expect(readBody.droppedTrailingLine).toBe(false);

    expect((await rawRequest(port, '/api/reports/sessions/ses_missing')).status).toBe(404);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_missing/export', 'POST', {
          Host: `127.0.0.1:${port}`,
          'X-Lionscope-Report': '1',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/sessions/ses_missing',
          'PATCH',
          {
            Host: `127.0.0.1:${port}`,
            'Content-Type': 'application/json',
            'X-Lionscope-Report': '1',
          },
          JSON.stringify({ kept: true }),
        )
      ).status,
    ).toBe(404);

    const readHead = await rawRequest(port, '/api/reports/sessions/ses_newer_02', 'HEAD');
    expect(readHead.status).toBe(200);
    expect(readHead.body).toBe('');

    // 4. GET /api/reports/sessions/:id/visits/:visitId/detail.
    const detailRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/1/detail');
    expect(detailRes.status).toBe(200);
    const detailHead = await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/1/detail', 'HEAD');
    expect(detailHead.status).toBe(200);
    expect(detailHead.body).toBe('');
    const detailBody = JSON.parse(detailRes.body) as {
      sessionId: string;
      visit: { visitId: number };
      detail: { labels: string[]; spans: unknown[] };
      slots: string[];
    };
    expect(detailBody.sessionId).toBe('ses_newer_02');
    expect(detailBody.visit.visitId).toBe(1);
    expect(detailBody.detail.labels).toContain('GET api.example.com/v1/catalog/{id}');
    expect(detailBody.slots).toEqual(['slowest']);

    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/2/detail')).status).toBe(404);
    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/0/detail')).status).toBe(400);
    expect((await rawRequest(port, '/api/reports/sessions/ses_newer_02/visits/abc/detail')).status).toBe(400);

    // 5. PATCH keep/unkeep + rename.
    const patchRes = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_newer_02',
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ title: '  Pinned baseline  ', kept: true }),
    );
    expect(patchRes.status).toBe(200);
    expect(JSON.parse(patchRes.body).session).toMatchObject({
      id: 'ses_newer_02',
      title: 'Pinned baseline',
      kept: true,
    });

    const unkeepRes = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_newer_02',
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: false }),
    );
    expect(unkeepRes.status).toBe(200);
    expect(JSON.parse(unkeepRes.body).session).toMatchObject({
      title: 'Pinned baseline',
      kept: false,
    });

    // 6. Bodyless POST export -> POST import round-trip passes R1 validator.
    const exportRes = await rawRequest(port, '/api/reports/sessions/ses_newer_02/export', 'POST', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(exportRes.headers['content-disposition']).toBe(
      'attachment; filename="Pinned-baseline.lionscope-session.json"',
    );
    expect(parseRecordedSessionJson(exportRes.body).ok).toBe(true);

    const importRes = await sendBodyRequest(
      port,
      '/api/reports/import',
      'POST',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      exportRes.body,
    );
    expect(importRes.status).toBe(201);
    const importBody = JSON.parse(importRes.body) as {
      session: { id: string; title: string };
      analysis: { sessionId: string; screens: Array<{ medianTimeToReadyMs: number }> };
    };
    expect(importBody.session.id).not.toBe('ses_newer_02');
    expect(importBody.session.title).toBe('Pinned baseline');
    expect(importBody.analysis.sessionId).toBe(importBody.session.id);
    expect(importBody.analysis.screens[0]?.medianTimeToReadyMs).toBe(950);

    // 7. DELETE removes session cleanly.
    const delRes = await rawRequest(port, '/api/reports/sessions/ses_older_01', 'DELETE', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(delRes.status).toBe(200);
    expect(JSON.parse(delRes.body)).toEqual({ ok: true, id: 'ses_older_01' });
    expect((await rawRequest(port, '/api/reports/sessions/ses_older_01')).status).toBe(404);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_older_01', 'DELETE', {
          Host: `127.0.0.1:${port}`,
          'X-Lionscope-Report': '1',
        })
      ).status,
    ).toBe(404);

    // 8. Interrupted session with torn trailing JSONL line still loads cleanly with droppedTrailingLine: true.
    const interrupted = makeSession({
      header: makeHeader({
        id: 'ses_interrupted_03',
        status: 'interrupted',
        endedAt: null,
        startedAt: 1_765_620_020_000,
      }),
    });
    writeFileSync(
      path.join(reportsDir, `${interrupted.header.id}.jsonl`),
      `${serializeRecordedSessionJsonl(interrupted)}{"type":"visit","torn":`,
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(reportsDir, `${interrupted.header.id}.meta.json`),
      `${JSON.stringify(interrupted.header)}\n`,
      { mode: 0o600 },
    );
    const tornRead = await rawRequest(port, '/api/reports/sessions/ses_interrupted_03');
    expect(tornRead.status).toBe(200);
    expect(JSON.parse(tornRead.body)).toMatchObject({
      droppedTrailingLine: true,
      active: false,
      session: { header: { id: 'ses_interrupted_03', status: 'interrupted' } },
    });
  });

  it('rejects non-loopback Hosts, foreign Origins, cross-site fetches, missing mutation header, and path-traversal ids', async () => {
    const { port, reportsDir } = await startServer();
    const session = makeSession({ header: makeHeader({ id: 'ses_guard_01' }) });
    writeSession(reportsDir, session);

    // Host / Origin / Sec-Fetch-Site rejections.
    for (const host of [
      'evil.example',
      `evil.example:${port}`,
      `localhost.evil.example:${port}`,
      `localhost:${port + 1}`,
    ]) {
      expect((await rawRequest(port, '/api/reports/sessions', 'GET', { Host: host })).status).toBe(403);
    }
    for (const origin of ['https://evil.example', 'http://localhost:5173', `http://127.0.0.1:${port + 1}`]) {
      expect(
        (
          await rawRequest(port, '/api/reports/sessions', 'GET', {
            Host: `127.0.0.1:${port}`,
            Origin: origin,
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await rawRequest(port, '/api/reports/sessions', 'GET', {
          Host: `127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'cross-site',
        })
      ).status,
    ).toBe(403);

    // Allowed loopback origins succeed.
    for (const [host, origin] of [
      [`localhost:${port}`, `http://localhost:${port}`],
      [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
      [`[::1]:${port}`, `http://[::1]:${port}`],
    ] as const) {
      expect(
        (await rawRequest(port, '/api/reports/sessions', 'GET', { Host: host, Origin: origin })).status,
      ).toBe(200);
    }

    // Missing or wrong X-Lionscope-Report mutation header -> 403 on every mutation.
    const noHeader = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' };
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_guard_01', 'PATCH', noHeader, '{"kept":true}'))
        .status,
    ).toBe(403);
    expect(
      (await rawRequest(port, '/api/reports/sessions/ses_guard_01', 'DELETE', { Host: `127.0.0.1:${port}` }))
        .status,
    ).toBe(403);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_guard_01/export', 'POST', {
          Host: `127.0.0.1:${port}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          { ...noHeader, 'X-Lionscope-Report': '0' },
          '{}',
        )
      ).status,
    ).toBe(403);

    // Path-traversal and malformed ids -> 400 (or 404 when WHATWG URL normalizes %2e%2e before routing) across all :id routes.
    const mutationHeaders = { Host: `127.0.0.1:${port}`, 'X-Lionscope-Report': '1' };
    for (const badId of [
      '..%2fetc%2fpasswd',
      'ses_1%2f..%2fx',
      'ses_1%5cx',
      'ses_1%00',
      '...',
      'UPPER',
      '%E0%A4%A',
    ]) {
      expect((await rawRequest(port, `/api/reports/sessions/${badId}`)).status).toBe(400);
      expect((await rawRequest(port, `/api/reports/sessions/${badId}/visits/1/detail`)).status).toBe(400);
      expect(
        (
          await sendBodyRequest(
            port,
            `/api/reports/sessions/${badId}`,
            'PATCH',
            { ...mutationHeaders, 'Content-Type': 'application/json' },
            '{"kept":true}',
          )
        ).status,
      ).toBe(400);
      expect(
        (await rawRequest(port, `/api/reports/sessions/${badId}`, 'DELETE', mutationHeaders)).status,
      ).toBe(400);
      expect(
        (await rawRequest(port, `/api/reports/sessions/${badId}/export`, 'POST', mutationHeaders)).status,
      ).toBe(400);
    }
    expect((await rawRequest(port, '/api/reports/sessions/%2e%2e')).status).toBe(404);
    expect((await rawRequest(port, '/api/reports/sessions/%2e%2e', 'DELETE', mutationHeaders)).status).toBe(
      404,
    );
    expect(
      (await rawRequest(port, '/api/reports/sessions/%2e%2e/export', 'POST', mutationHeaders)).status,
    ).toBe(404);

    // Wrong HTTP methods -> 405 with Allow, unknown subpath -> 404.
    const listPost = await rawRequest(port, '/api/reports/sessions', 'POST', mutationHeaders);
    expect(listPost.status).toBe(405);
    expect(listPost.headers.allow).toBe('GET, HEAD');
    expect((await rawRequest(port, '/api/reports/sessions/ses_guard_01/export', 'GET')).status).toBe(405);
    const detailPost = await rawRequest(
      port,
      '/api/reports/sessions/ses_guard_01/visits/1/detail',
      'POST',
      mutationHeaders,
    );
    expect(detailPost.status).toBe(405);
    expect(detailPost.headers.allow).toBe('GET, HEAD');
    const importGet = await rawRequest(port, '/api/reports/import', 'GET');
    expect(importGet.status).toBe(405);
    expect(importGet.headers.allow).toBe('POST');
    expect((await rawRequest(port, '/api/reports/unknown')).status).toBe(404);
  });

  it('rejects malformed, wrong-Content-Type, oversized, timed-out, and quota-exceeded imports cleanly', async () => {
    const { port, reportsDir } = await startServer({
      maxStoredSessions: 2,
      reportsBodyTimeoutMs: 60,
    });
    const mutHeaders = {
      Host: `127.0.0.1:${port}`,
      'Content-Type': 'application/json',
      'X-Lionscope-Report': '1',
    };

    const k1 = makeSession({ header: makeHeader({ id: 'ses_kept_a', kept: true }) });
    writeSession(reportsDir, k1);
    const baselineFiles = readdirSync(reportsDir).sort();

    // PATCH validation errors (415, 400, 422, 413 + Connection: close).
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/sessions/ses_kept_a',
          'PATCH',
          { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain', 'X-Lionscope-Report': '1' },
          '{"kept":true}',
        )
      ).status,
    ).toBe(415);
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, '')).status,
    ).toBe(400);
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, '{bad')).status,
    ).toBe(400);
    for (const invalidPatch of ['{}', '{"title":"   "}', JSON.stringify({ title: 'bad\u0007name' })]) {
      expect(
        (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, invalidPatch))
          .status,
      ).toBe(422);
    }
    const patchTooBig = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_kept_a',
      'PATCH',
      mutHeaders,
      JSON.stringify({ title: 'a'.repeat(70 * 1024) }),
      true,
    );
    expect(patchTooBig.status).toBe(413);
    expect(patchTooBig.headers.connection).toBe('close');

    // Wrong Content-Type -> 415.
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain', 'X-Lionscope-Report': '1' },
          '{}',
        )
      ).status,
    ).toBe(415);

    // Empty body / malformed JSON -> 400; invalid schema / unmasked SQL -> 422.
    expect((await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, '')).status).toBe(400);
    expect((await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, '{bad')).status).toBe(400);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          mutHeaders,
          JSON.stringify({ header: {}, bad: 1 }),
        )
      ).status,
    ).toBe(422);

    const unmaskedSqlSession = makeSession({
      header: makeHeader({ id: 'ses_sql_leak', privacy: { storageRead: false, networkBodies: false } }),
      details: [
        {
          ...makeSession().details[0]!,
          labels: ['SELECT * FROM users'],
        },
      ],
    });
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          mutHeaders,
          JSON.stringify(unmaskedSqlSession),
        )
      ).status,
    ).toBe(422);

    // Declared Content-Length > 8 MiB -> 413 + Connection: close.
    const declaredBig = await sendBodyRequest(
      port,
      '/api/reports/import',
      'POST',
      { ...mutHeaders, 'Content-Length': String(9 * 1024 * 1024) },
      '{}',
      true,
    );
    expect(declaredBig.status).toBe(413);
    expect(declaredBig.headers.connection).toBe('close');

    // Streaming chunked > 8 MiB -> 413 + Connection: close.
    const streamedBig = await sendChunkedOversize(port, '/api/reports/import', mutHeaders);
    expect(streamedBig.status).toBe(413);
    expect(streamedBig.headers.connection).toBe('close');

    // Slow/abandoned request body -> 408 timeout.
    const timedOut = await sendSlowTimedOutBody(port, '/api/reports/import', mutHeaders);
    expect(timedOut.status).toBe(408);

    // Rejected imports leave zero stray .tmp or partial session files behind.
    expect(readdirSync(reportsDir).sort()).toEqual(baselineFiles);

    // Store filled with kept sessions -> 409 quota_exceeded on import.
    const k2 = makeSession({ header: makeHeader({ id: 'ses_kept_b', kept: true }) });
    writeSession(reportsDir, k2);
    const validRaw = JSON.stringify(makeSession({ header: makeHeader({ id: 'ses_to_import' }) }));
    const quotaRes = await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, validRaw);
    expect(quotaRes.status).toBe(409);
  });

  it('allows reading and exporting the active recording session while refusing mutations/deletes with 409', async () => {
    const { port, server: srv } = await startServer();

    const ws = await Client.open(port);
    clients.push(ws);
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    let activeId = '';
    await new Promise<void>((resolve) => {
      const check = () => {
        const current = srv.sessionRecorder.status().activeSessionId;
        if (current) {
          activeId = current;
          resolve();
          return;
        }
        setTimeout(check, 20);
      };
      check();
    });

    // Wait for initial JSONL + meta to flush to disk.
    await srv.sessionRecorder.flush();

    // Reading & exporting the active recording succeeds without modifying it.
    const readActive = await rawRequest(port, `/api/reports/sessions/${activeId}`);
    expect(readActive.status).toBe(200);
    expect(JSON.parse(readActive.body)).toMatchObject({ active: true });

    const exportActive = await rawRequest(port, `/api/reports/sessions/${activeId}/export`, 'POST', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(exportActive.status).toBe(200);
    expect(parseRecordedSessionJson(exportActive.body).ok).toBe(true);

    // Mutating or deleting the active recording returns 409 active_recording.
    const patchActive = await sendBodyRequest(
      port,
      `/api/reports/sessions/${activeId}`,
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: true }),
    );
    expect(patchActive.status).toBe(409);

    const deleteActive = await rawRequest(port, `/api/reports/sessions/${activeId}`, 'DELETE', {
      Host: `127.0.0.1:${port}`,
      'X-Lionscope-Report': '1',
    });
    expect(deleteActive.status).toBe(409);

    ws.send({ type: 'stopSession' });
    await ws.next('session', (m) => m.session.status === 'idle');
    await srv.sessionRecorder.flush();

    // Once stopped, the session is editable on disk.
    const patchStopped = await sendBodyRequest(
      port,
      `/api/reports/sessions/${activeId}`,
      'PATCH',
      {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'X-Lionscope-Report': '1',
      },
      JSON.stringify({ kept: true, title: 'Stopped session' }),
    );
    expect(patchStopped.status).toBe(200);
    const metaOnDisk = JSON.parse(
      readFileSync(path.join(srv.sessionStore.dir, `${activeId}.meta.json`), 'utf8'),
    ) as RecordedSessionHeader;
    expect(metaOnDisk.kept).toBe(true);
    expect(metaOnDisk.title).toBe('Stopped session');
  });

  it('omits absolute filesystem paths from recorder write-error notices on HTTP list and WebSocket', async () => {
    const { port, reportsDir, server: srv } = await startServer();

    const ws = await Client.open(port);
    clients.push(ws);
    await ws.waitFor('devices', (m) => m.devices.some((d) => d.serial === 'emulator-5554'));

    ws.send({ type: 'startSession', serial: 'emulator-5554', packageName: PKG });
    await ws.waitFor('session', (m) => m.session.status === 'running');

    let activeId = '';
    await new Promise<void>((resolve) => {
      const check = () => {
        const current = srv.sessionRecorder.status().activeSessionId;
        if (current) {
          activeId = current;
          resolve();
          return;
        }
        setTimeout(check, 20);
      };
      check();
    });

    await srv.sessionRecorder.flush();

    // Replace <activeId>.meta.json with a directory so atomic rename fails with EISDIR embedding the path.
    const metaPath = path.join(reportsDir, `${activeId}.meta.json`);
    rmSync(metaPath, { force: true });
    mkdirSync(metaPath, { recursive: true });

    srv.sessionRecorder.updateMetadata({ network: { type: 'cellular' } });
    const wsNotice = await ws.waitFor('error', (m) => m.code === 'reports_write_error');

    const listRes = await rawRequest(port, '/api/reports/sessions');
    expect(listRes.status).toBe(200);
    const listBody = JSON.parse(listRes.body) as {
      recorder: { notice: { code: string; message: string; at: number } | null };
    };
    expect(listBody.recorder.notice).not.toBeNull();
    expect(listBody.recorder.notice?.code).toBe('reports_write_error');
    expect(listBody.recorder.notice?.message).toBe(wsNotice.message);
    expect(wsNotice.message).toContain('write error');
    expect(wsNotice.message).toContain('EISDIR');
    expect(wsNotice.message).not.toContain(reportsDir);
    expect(wsNotice.message).not.toContain(tmpDir!);
    expect(wsNotice.message).not.toContain(activeId);
    expect(wsNotice.message).not.toContain('/');
    expect(wsNotice.message).not.toContain('\\');
  });
});
