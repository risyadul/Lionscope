import { createServer } from 'node:http';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_SDK_OPTIONS,
  DEVICE_PROTOCOL_V16,
  reportSnapshotV1Schema,
  visitFlameResponseSchema,
  type HttpExchange,
  type HttpExchangeDetail,
  type Permissions,
  type ReportSnapshotV1,
  type ScreenRef,
  type SessionState,
  type Snapshot,
} from '@lionscope/protocol';
import { DB_LABEL_HIDDEN } from '../src/agent/screenSummaryService.ts';
import { createLionscopeServer } from '../src/server.ts';
import { FakeAdb } from './helpers/fakes.ts';
import {
  handleReportsHttp,
  handlesReportsPath,
  REPORT_HEADER,
  sanitizeExportFilename,
} from '../src/http/reports.ts';
import { handleScreenVisitsHttp, SCREENS_API_PREFIX } from '../src/http/screenVisits.ts';
import { buildAllowedOrigins } from '../src/http/wsGateway.ts';
import type { ReportBuilderSessions } from '../src/reports/reportBuilder.ts';
import { ReportStore } from '../src/reports/reportStore.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import { emptySnapshot } from '../src/store/sessionStore.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';

const BASE_TS = 1_735_000_000_000;
const HOME_SCREEN: ScreenRef = {
  name: 'Home',
  className: 'com.example.shop.HomeActivity',
  kind: 'activity',
};

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('reports HTTP API & /api/screens/visits/:id/flame', () => {
  let tempRoot: string;
  let reportsDir: string;
  let server: http.Server;
  let port: number;
  let store: ReportStore;
  let sessionState: SessionState;
  let snapshotData: Snapshot;
  let visits: ScreenVisitRecord[];
  let spans: StoredSpan[];
  let httpDetails: Map<number, HttpExchangeDetail>;
  let permissions: Permissions;
  let bodyTimeoutMs = 10_000;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(tmpdir(), 'lionscope-reports-http-'));
    reportsDir = path.join(tempRoot, 'reports');
    store = new ReportStore({ dir: reportsDir, maxSavedReports: 3, maxReportBytes: 64 * 1024 });
    permissions = { ...DEFAULT_PERMISSIONS };
    bodyTimeoutMs = 10_000;

    const exchangeSummary: HttpExchange = {
      id: 7,
      ts: BASE_TS + 50,
      endTs: BASE_TS + 150,
      method: 'GET',
      url: 'https://api.example.com/v1/profile?access_token=LIVE_SECRET_TOKEN',
      state: 'complete',
      status: 200,
      headersMs: 30,
      durationMs: 100,
      requestSize: 0,
      responseSize: 512,
      responseType: 'application/json',
      mockId: null,
      error: null,
      screen: 'Home',
      lib: 'com.squareup.okhttp3:okhttp',
    };
    httpDetails = new Map([
      [
        7,
        {
          ...exchangeSummary,
          protocol: 'h2',
          requestHeaders: [['Authorization', 'Bearer DO_NOT_STORE']],
          responseHeaders: [],
          requestBody: null,
          responseBody: {
            size: 20,
            contentType: 'application/json',
            text: '{"secret":"BODY_LEAK"}',
            truncated: false,
            omitted: null,
          },
          originalValues: true,
          requestComplete: true,
        },
      ],
    ]);

    visits = [
      {
        id: 1,
        sdkVisitId: 1,
        linkId: 1,
        screen: HOME_SCREEN,
        start: BASE_TS,
        end: BASE_TS + 1_000,
        startMonoNs: '1000000000000',
        endMonoNs: '1001000000000',
        approximate: false,
      },
    ];
    spans = [
      {
        seqId: 1,
        id: 1,
        visitId: 1,
        visitAttribution: 'causal',
        carriedOver: false,
        confidence: 'measured',
        kind: 'db',
        name: 'SELECT secret_key FROM vault',
        lib: 'androidx.room:room-runtime',
        thread: 'main',
        startNs: '1000010000000',
        durNs: '25000000',
        ts: BASE_TS + 10,
        endTs: BASE_TS + 35,
        durationMs: 25,
        approximate: false,
        linkId: 1,
      },
      {
        seqId: 2,
        id: 2,
        visitId: 1,
        visitAttribution: 'causal',
        carriedOver: false,
        confidence: 'measured',
        kind: 'api',
        name: 'GET /v1/profile',
        lib: 'com.squareup.okhttp3:okhttp',
        thread: 222,
        startNs: '1000050000000',
        durNs: '100000000',
        ts: BASE_TS + 50,
        endTs: BASE_TS + 150,
        durationMs: 100,
        approximate: false,
        ref: { http: 7 },
        linkId: 1,
      },
    ];
    snapshotData = {
      ...emptySnapshot(),
      http: [exchangeSummary],
    };
    sessionState = {
      status: 'running',
      serial: 'emulator-5554',
      packageName: 'com.example.shop',
      pid: 1234,
      startedAt: BASE_TS - 1_000,
      sdk: {
        connected: true,
        sdkVersion: '0.14.0',
        processName: 'com.example.shop',
        apiLevel: 34,
        framesActive: true,
        protocolVersion: DEVICE_PROTOCOL_V16,
        options: DEFAULT_SDK_OPTIONS,
        network: 'active',
      },
    };

    const sessions: ReportBuilderSessions = {
      getDevices: () => [
        { serial: 'emulator-5554', state: 'device', model: 'Pixel_8', product: 'sdk_gphone64_arm64' },
      ],
      getSessionState: () => sessionState,
      getSnapshot: () => snapshotData,
      getScreenVisits: () => visits,
      getScreenVisit: (id) => visits.find((v) => v.id === id) ?? null,
      getSpans: () => spans,
      getSpansForVisit: (visitId) => spans.filter((s) => s.visitId === visitId),
      getSpansDropped: () => 0,
      getSpanStoreStats: () => ({ totalSeen: spans.length, evicted: 0, dropped: 0 }),
      getMethodStatsForVisit: () => null,
      getHttpExchange: (id) => httpDetails.get(id) ?? null,
      getCrashes: () => [],
      getSdkEverLinked: () => true,
      getLastSdkProtocolVersion: () => DEVICE_PROTOCOL_V16,
      getDeviceFacts: () => ({
        clkTck: 100,
        cores: 4,
        apiLevel: 34,
        clockOffsetMs: 0,
        clockMeasured: true,
        clockPrecision: 'ms',
        legacyLogClock: null,
      }),
      getDroppedFrames: () => 0,
    };

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const allowedOrigins = () => buildAllowedOrigins(port, false);
      if (handlesReportsPath(pathname)) {
        void handleReportsHttp(req, res, pathname, {
          port,
          allowedOrigins,
          permissions: () => permissions,
          sessions,
          emulators: { getEmulators: () => [] },
          store,
          serverVersion: '0.14.0',
          now: () => BASE_TS + 2_000,
          bodyTimeoutMs,
        });
        return;
      }
      if (pathname.startsWith(SCREENS_API_PREFIX)) {
        handleScreenVisitsHttp(req, res, pathname, {
          port,
          allowedOrigins,
          permissions: () => permissions,
          sessions,
          emulators: { getEmulators: () => [] },
          now: () => BASE_TS + 2_000,
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tempRoot, { recursive: true, force: true });
  });

  it('supports full lifecycle: live -> save -> list -> get -> patch -> export -> bodyless delete', async () => {
    const liveRes = await rawRequest(port, { path: '/api/reports/live' });
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers['cache-control']).toBe('no-store');
    expect(liveRes.headers['cross-origin-resource-policy']).toBe('same-origin');
    const liveSnapshot = JSON.parse(liveRes.body) as ReportSnapshotV1;
    expect(liveSnapshot.id).toBe('live');
    expect(reportSnapshotV1Schema.safeParse(liveSnapshot).success).toBe(true);
    expect(liveRes.body).not.toContain('LIVE_SECRET_TOKEN');
    expect(liveRes.body).not.toContain('DO_NOT_STORE');
    expect(liveRes.body).not.toContain('BODY_LEAK');

    // POST /api/reports with X-Lionscope-Report: 1 + application/json
    const createRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/reports',
      headers: {
        'Content-Type': 'application/json',
        [REPORT_HEADER]: '1',
      },
      body: JSON.stringify({ title: 'Baseline "v1" / release', notes: 'Initial run', tags: ['v1'] }),
    });
    expect(createRes.status).toBe(201);
    const created = JSON.parse(createRes.body) as {
      report: { id: string; title: string };
      snapshot: ReportSnapshotV1;
    };
    const id = created.report.id;
    expect(created.report.title).toBe('Baseline "v1" / release');

    // GET /api/reports
    const listRes = await rawRequest(port, { path: '/api/reports' });
    expect(listRes.status).toBe(200);
    expect((JSON.parse(listRes.body) as { reports: unknown[] }).reports).toHaveLength(1);

    // GET /api/reports/:id
    const getRes = await rawRequest(port, { path: `/api/reports/${id}` });
    expect(getRes.status).toBe(200);
    expect((JSON.parse(getRes.body) as ReportSnapshotV1).id).toBe(id);

    // GET /api/reports/:id/export -> sanitized filename
    const exportRes = await rawRequest(port, { path: `/api/reports/${id}/export` });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers['content-disposition']).toBe(
      `attachment; filename="${sanitizeExportFilename('Baseline "v1" / release', id)}"`,
    );
    expect(exportRes.headers['content-disposition']).toMatch(/\.lionscope-report\.json"$/);
    expect(exportRes.headers['content-disposition']).not.toContain('/');

    // PATCH /api/reports/:id
    const patchRes = await rawRequest(port, {
      method: 'PATCH',
      path: `/api/reports/${id}`,
      headers: {
        'Content-Type': 'application/json',
        [REPORT_HEADER]: '1',
      },
      body: JSON.stringify({ title: 'Renamed baseline', tags: ['v1', 'renamed'] }),
    });
    expect(patchRes.status).toBe(200);
    expect((JSON.parse(patchRes.body) as { report: { title: string } }).report.title).toBe(
      'Renamed baseline',
    );

    // Bodyless DELETE /api/reports/:id MUST succeed WITHOUT Content-Type: application/json
    const deleteRes = await rawRequest(port, {
      method: 'DELETE',
      path: `/api/reports/${id}`,
      headers: { [REPORT_HEADER]: '1' },
    });
    expect(deleteRes.status).toBe(200);
    expect((await rawRequest(port, { path: `/api/reports/${id}` })).status).toBe(404);
  });

  it('enforces CSRF, Host, Origin, Sec-Fetch-Site, Content-Type, and storageRead gating', async () => {
    // Foreign Host -> 403
    expect(
      (await rawRequest(port, { path: '/api/reports', headers: { Host: 'evil.example:8701' } })).status,
    ).toBe(403);
    // Cross-site fetch -> 403
    expect(
      (await rawRequest(port, { path: '/api/reports', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status,
    ).toBe(403);
    // Foreign Origin -> 403
    expect(
      (await rawRequest(port, { path: '/api/reports', headers: { Origin: 'https://evil.example' } })).status,
    ).toBe(403);
    // Allowed loopback Origin -> 200
    expect(
      (await rawRequest(port, { path: '/api/reports', headers: { Origin: `http://127.0.0.1:${port}` } }))
        .status,
    ).toBe(200);

    // Missing X-Lionscope-Report: 1 on POST / PATCH / DELETE -> 403
    expect(
      (
        await rawRequest(port, {
          method: 'POST',
          path: '/api/reports',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await rawRequest(port, {
          method: 'DELETE',
          path: '/api/reports/rpt_m1abc234_12345678',
        })
      ).status,
    ).toBe(403);

    // Missing Content-Type on POST -> 415
    expect(
      (
        await rawRequest(port, {
          method: 'POST',
          path: '/api/reports',
          headers: { [REPORT_HEADER]: '1' },
          body: '{}',
        })
      ).status,
    ).toBe(415);

    // X-Lionscope-Storage-Read: 0 masks db span labels on /api/reports/live
    const maskedLive = await rawRequest(port, {
      path: '/api/reports/live',
      headers: { 'X-Lionscope-Storage-Read': '0' },
    });
    expect(maskedLive.status).toBe(200);
    expect(maskedLive.body).not.toContain('secret_key');
    const parsedLive = JSON.parse(maskedLive.body) as ReportSnapshotV1;
    expect(parsedLive.privacy.storageReadAllowed).toBe(false);
    expect(parsedLive.privacy.dbLabelsMasked).toBe(true);
    expect(parsedLive.tables.labels).toContain(DB_LABEL_HIDDEN);
  });

  it('re-redacts credentials on POST /import, rejects invalid/duplicate-ID imports with 422, and returns 409 on quota', async () => {
    const live = JSON.parse((await rawRequest(port, { path: '/api/reports/live' })).body) as ReportSnapshotV1;

    // 1. Re-redaction on POST /import
    const unredactedImport: ReportSnapshotV1 = {
      ...live,
      id: 'live',
      streams: {
        ...live.streams,
        http: [
          {
            ...live.streams.http[0]!,
            url: 'https://admin:hunter2@api.example.com/v1?token=UNREDACTED_IMPORT_SECRET',
            error: { kind: 'io', message: 'Denied Bearer UNREDACTED_BEARER_JWT' },
          },
        ],
        crashes: [
          {
            ts: BASE_TS,
            pid: 123,
            tid: 1,
            kind: 'java',
            thread: 'main',
            process: 'com.example.shop',
            exception: 'java.lang.RuntimeException',
            message: 'Failed with password=CRASH_IMPORT_SECRET',
            stack: ['at com.example.Auth(Auth.kt:10)'],
            droppedLines: 0,
          },
        ],
      },
    };
    const importRes = await rawRequest(port, {
      method: 'POST',
      path: '/api/reports/import',
      headers: { 'Content-Type': 'application/json', [REPORT_HEADER]: '1' },
      body: JSON.stringify(unredactedImport),
    });
    expect(importRes.status).toBe(201);
    const imported = JSON.parse(importRes.body) as { report: { id: string }; snapshot: ReportSnapshotV1 };
    expect(imported.report.id).not.toBe('live');
    expect(importRes.body).not.toContain('hunter2');
    expect(importRes.body).not.toContain('UNREDACTED_IMPORT_SECRET');
    expect(importRes.body).not.toContain('UNREDACTED_BEARER_JWT');
    expect(importRes.body).not.toContain('CRASH_IMPORT_SECRET');

    // Verify stored file on disk is also redacted.
    const onDisk = await store.get(imported.report.id);
    expect(JSON.stringify(onDisk)).not.toContain('UNREDACTED_IMPORT_SECRET');

    // 2. Invalid schemaVersion -> 422
    const badVersion = await rawRequest(port, {
      method: 'POST',
      path: '/api/reports/import',
      headers: { 'Content-Type': 'application/json', [REPORT_HEADER]: '1' },
      body: JSON.stringify({ ...live, schemaVersion: 99 }),
    });
    expect(badVersion.status).toBe(422);

    // 3. Duplicate visit IDs -> 422
    const dupVisits = await rawRequest(port, {
      method: 'POST',
      path: '/api/reports/import',
      headers: { 'Content-Type': 'application/json', [REPORT_HEADER]: '1' },
      body: JSON.stringify({
        ...live,
        visits: [live.visits[0]!, { ...live.visits[0]! }],
      }),
    });
    expect(dupVisits.status).toBe(422);

    // 4. Quota limit (maxSavedReports: 3; 1 already saved) -> 2 more succeed, 4th returns 409
    for (let i = 0; i < 2; i++) {
      const r = await rawRequest(port, {
        method: 'POST',
        path: '/api/reports',
        headers: { 'Content-Type': 'application/json', [REPORT_HEADER]: '1' },
        body: '{}',
      });
      expect(r.status).toBe(201);
    }
    const overQuota = await rawRequest(port, {
      method: 'POST',
      path: '/api/reports',
      headers: { 'Content-Type': 'application/json', [REPORT_HEADER]: '1' },
      body: '{}',
    });
    expect(overQuota.status).toBe(409);
  });

  it('enforces streaming 413 (Connection: close) and 408 request body timeout', async () => {
    // Streaming chunked payload > maxReportBytes (64 KiB in test store) -> 413 with Connection: close
    const overLimit = await new Promise<HttpResponse>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/reports/import',
          headers: {
            'Content-Type': 'application/json',
            [REPORT_HEADER]: '1',
            'Transfer-Encoding': 'chunked',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', () => {
        // Ignore EPIPE/ECONNRESET after server closes oversized upload; response still arrives.
      });
      // Write > 64 KiB across multiple chunks.
      req.write(`{"pad":"${'x'.repeat(40_000)}`);
      req.write(`${'y'.repeat(40_000)}"}`);
      req.end();
      void reject;
    });
    expect(overLimit.status).toBe(413);
    expect(overLimit.headers.connection?.toLowerCase()).toBe('close');

    // Slow body exceeding bodyTimeoutMs -> 408 Request Timeout
    bodyTimeoutMs = 80;
    const timedOut = await new Promise<HttpResponse>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/reports/import',
          headers: {
            'Content-Type': 'application/json',
            [REPORT_HEADER]: '1',
            'Content-Length': '100',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', () => undefined);
      req.write('{"partial":');
      // Intentionally do not call req.end() so server times out with 408.
      void reject;
    });
    expect(timedOut.status).toBe(408);
    expect(timedOut.headers.connection?.toLowerCase()).toBe('close');
  });

  it('returns 404 on /api/reports/live when post-stop 10-minute ring data has aged out', async () => {
    sessionState = { ...sessionState, status: 'idle', pid: null };
    snapshotData = emptySnapshot();
    visits = [];
    spans = [];
    const res = await rawRequest(port, { path: '/api/reports/live' });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error).toContain('aged out');
  });

  it('serves GET /api/screens/visits/:id/flame with VisitFlameResponse and storageRead gating', async () => {
    const res = await rawRequest(port, { path: '/api/screens/visits/1/flame' });
    expect(res.status).toBe(200);
    const flame = JSON.parse(res.body);
    expect(visitFlameResponseSchema.safeParse(flame).success).toBe(true);
    expect(flame.totalSpans).toBe(2);
    expect(flame.returnedSpans).toBe(2);
    expect(flame.dbLabelsAvailable).toBe(true);
    expect(flame.tables.labels).toContain('SELECT secret_key FROM vault');
    // Linked HTTP summary is redacted (never carries raw token or headers/bodies).
    expect(flame.http).toHaveLength(1);
    expect(res.body).not.toContain('LIVE_SECRET_TOKEN');
    expect(res.body).not.toContain('DO_NOT_STORE');

    // X-Lionscope-Storage-Read: 0 masks db span labels on /flame
    const maskedRes = await rawRequest(port, {
      path: '/api/screens/visits/1/flame',
      headers: { 'X-Lionscope-Storage-Read': '0' },
    });
    expect(maskedRes.status).toBe(200);
    const maskedFlame = JSON.parse(maskedRes.body);
    expect(visitFlameResponseSchema.safeParse(maskedFlame).success).toBe(true);
    expect(maskedFlame.dbLabelsAvailable).toBe(false);
    expect(maskedRes.body).not.toContain('secret_key');
    expect(maskedFlame.tables.labels).toContain(DB_LABEL_HIDDEN);

    // Unknown visit -> 404
    const missing = await rawRequest(port, { path: '/api/screens/visits/999/flame' });
    expect(missing.status).toBe(404);
  });
});

describe('sanitizeExportFilename', () => {
  it('strips quotes, slashes, control chars and always ends in .lionscope-report.json', () => {
    expect(sanitizeExportFilename('Checkout / "Before"\r\n', 'rpt_m1abc234_12345678')).toBe(
      'Checkout-Before.lionscope-report.json',
    );
    expect(sanitizeExportFilename('!!!', 'rpt_m1abc234_12345678')).toBe(
      'rpt_m1abc234_12345678.lionscope-report.json',
    );
  });
});

describe('createLionscopeServer /api/reports integration', () => {
  it('wires reportsDir option and serves /api/reports with security headers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-server-reports-'));
    const reportsDir = path.join(dir, 'reports');
    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: new FakeAdb(() => 'List of devices attached\n'),
      reportsDir,
    });
    try {
      const addr = await server.listen();
      expect(server.reports.dir).toBe(path.resolve(reportsDir));

      const listRes = await rawRequest(addr.port, { path: '/api/reports' });
      expect(listRes.status).toBe(200);
      expect(listRes.headers['content-security-policy']).toContain("default-src 'self'");
      expect(listRes.headers['cache-control']).toBe('no-store');
      expect((JSON.parse(listRes.body) as { reports: unknown[] }).reports).toEqual([]);

      // No session started yet -> 404 on /api/reports/live
      const liveRes = await rawRequest(addr.port, { path: '/api/reports/live' });
      expect(liveRes.status).toBe(404);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
