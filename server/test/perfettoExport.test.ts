import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScreenRef } from '@lionscope/protocol';
import { callTool } from '../src/agent/registry.ts';
import { STORAGE_READ_HEADER } from '../src/agent/http.ts';
import { EXPORT_NOTICE_HEADER, SYSTEM_TRACE_PATH } from '../src/http/systemTrace.ts';
import { evaluatePerfettoApiSupport } from '../src/perfetto/apiSupport.ts';
import {
  buildExportedPerfettoTrace,
  BUILTIN_CLOCK_MONOTONIC,
  decodePerfettoTrace,
  encodeLionscopeOverlay,
  EXPORT_DB_LABEL_HIDDEN,
  LIONSCOPE_EXPORT_SEQUENCE_ID,
  PERFETTO_EXPORT_NOTICE,
} from '../src/perfetto/export.ts';
import { parseCsvRows } from '../src/perfetto/queries.ts';
import { SystemTraceStore } from '../src/perfetto/systemTraceStore.ts';
import type { StoredSystemTrace } from '../src/perfetto/systemTraceStore.ts';
import { resolvePerfettoProtosDir } from '../src/perfetto/traceConfig.ts';
import { TraceProcessorResolver } from '../src/perfetto/traceProcessorResolver.ts';
import { createLionscopeServer } from '../src/server.ts';
import { classifyLibrary } from '../src/store/labelTable.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';
import { noEmulatorHost } from './helpers/emulators.ts';
import { FakeAdb } from './helpers/fakes.ts';

const FIXTURE_TRACE = fileURLToPath(new URL('./fixtures/perfetto-synthetic.pftrace', import.meta.url));
const PKG = 'com.example.shop';
const HOME_SCREEN: ScreenRef = { name: 'Home', className: 'com.example.shop.HomeFragment', kind: 'fragment' };

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-exp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * Builds a minimal Android-style `.pftrace` with ClockSnapshot (REALTIME/MONOTONIC/BOOTTIME),
 * ProcessTree (`pid=1234`, `com.example.shop`), and ftrace atrace print slices
 * (`Choreographer#doFrame` + nested `inflate`) so `trace_processor_shell` exercises the real
 * Android merge path (single `upid`, single main `utid`, separate `"Lionscope"` child track).
 */
function buildAndroidStyleDeviceTrace(): Buffer {
  const protosDir = resolvePerfettoProtosDir();
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => path.join(protosDir, target);
  root.loadSync('trace.proto', { keepCase: true });
  root.resolveAll();
  const Trace = root.lookupType('perfetto.protos.Trace');
  const u64 = (v: string) => {
    const n = BigInt(v);
    return new protobuf.util.Long(Number(n & 0xffff_ffffn) | 0, Number((n >> 32n) & 0xffff_ffffn) | 0, true);
  };

  const csBytes = Trace.encode(
    Trace.create({
      packet: [
        {
          clock_snapshot: {
            clocks: [
              { clock_id: 1, timestamp: u64('1733400000000000000') },
              { clock_id: 3, timestamp: u64('100000000000') },
              { clock_id: 6, timestamp: u64('100000000500') },
            ],
          },
        },
      ],
    }),
  ).finish();

  // ProcessTree (TracePacket field 2): Process { pid=1, cmdline=3 }
  const proc = protobuf.Writer.create().uint32(8).int32(1234).uint32(26).string(PKG).finish();
  const pt = protobuf.Writer.create().uint32(10).bytes(proc).finish();
  const ptPkt = protobuf.Writer.create().uint32(18).bytes(pt).finish();

  // FtraceEventBundle (TracePacket field 1): cpu=1, event=2 (timestamp=1, pid=2, print=3 { buf=2 })
  const printEv = (ts: string, pid: number, buf: string) => {
    const pr = protobuf.Writer.create().uint32(18).string(buf).finish();
    return protobuf.Writer.create()
      .uint32(8)
      .uint64(u64(ts))
      .uint32(16)
      .uint32(pid)
      .uint32(26)
      .bytes(pr)
      .finish();
  };
  const bundle = protobuf.Writer.create()
    .uint32(8)
    .uint32(0)
    .uint32(18)
    .bytes(printEv('100010000500', 1234, 'B|1234|Choreographer#doFrame'))
    .uint32(18)
    .bytes(printEv('100012000500', 1234, 'B|1234|inflate'))
    .uint32(18)
    .bytes(printEv('100018000500', 1234, 'E|1234'))
    .uint32(18)
    .bytes(printEv('100025000500', 1234, 'E|1234'))
    .finish();
  const ftracePkt = protobuf.Writer.create().uint32(10).bytes(bundle).finish();
  const extraPackets = protobuf.Writer.create().uint32(10).bytes(ptPkt).uint32(10).bytes(ftracePkt).finish();

  return Buffer.concat([Buffer.from(csBytes), Buffer.from(extraPackets)]);
}

function makeCaptureMeta(overrides: Partial<StoredSystemTrace> = {}): StoredSystemTrace {
  return {
    id: 'trace-exp-1',
    serial: 'emulator-5554',
    packageName: PKG,
    pid: 1234,
    apiLevel: 34,
    apiSupport: evaluatePerfettoApiSupport(34),
    startedAt: 1733400000000,
    stoppedAt: 1733400000025,
    durationCapMs: 60_000,
    sizeBytes: 220,
    filePath: FIXTURE_TRACE,
    deviceCleanup: 'deleted',
    parseStatus: 'parsed',
    parsed: {
      target: { upid: 1, pid: 1234, processName: PKG, matchedByPid: true, mainUtid: 1 },
      bounds: {
        traceStartNs: '100000000500',
        traceEndNs: '100025000500',
        traceStartMonoNs: '100000000000',
        traceEndMonoNs: '100025000000',
        traceStartRealtimeNs: '1733400000000000000',
        traceEndRealtimeNs: '1733400000025000000',
      },
      slices: [],
      threadStates: [],
      frameTimeline: [],
      cpuFrames: [],
      vsyncPeriodNs: 16_666_667,
      vsyncSampleCount: 10,
      surfaceFlingerCounters: [],
      gcEvents: [],
      gcWaits: [],
      frameTimelineQueried: true,
      estimatedBytes: 0,
      truncated: false,
    },
    ...overrides,
  };
}

function makeSampleVisits(): ScreenVisitRecord[] {
  return [
    {
      id: 1,
      sdkVisitId: 101,
      linkId: 1,
      screen: HOME_SCREEN,
      start: 1733400000001,
      end: 1733400000024,
      startMonoNs: '100001000000',
      endMonoNs: '100024000000',
      approximate: false,
    },
  ];
}

function makeSampleSpans(): StoredSpan[] {
  return [
    {
      seqId: 1,
      id: 10,
      visitId: 1,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      kind: 'method',
      name: `${PKG}.HomeVm.loadFeed`,
      lib: PKG,
      library: { id: 1, ...classifyLibrary(PKG, PKG) },
      thread: 'main',
      startNs: '100010000000',
      durNs: '14000000',
      ts: 1733400000010,
      endTs: 1733400000024,
      durationMs: 14,
      approximate: false,
      linkId: 1,
    },
    {
      seqId: 2,
      id: 11,
      parent: 10,
      visitId: 1,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      kind: 'db',
      name: 'SELECT * FROM items',
      lib: 'androidx.room:room-runtime',
      library: { id: 2, ...classifyLibrary('androidx.room:room-runtime', PKG) },
      thread: 'main',
      startNs: '100011000000',
      durNs: '4000000',
      ts: 1733400000011,
      endTs: 1733400000015,
      durationMs: 4,
      approximate: false,
      linkId: 1,
    },
    // Partially overlapping span on main thread (starts inside loadFeed, ends after loadFeed -> overlap lane)
    {
      seqId: 3,
      id: 12,
      visitId: 1,
      visitAttribution: 'interval',
      carriedOver: true,
      confidence: 'measured',
      kind: 'task',
      name: 'CoarseBackgroundCallback',
      lib: 'com.vendor:sdk',
      library: { id: 3, ...classifyLibrary('com.vendor:sdk', PKG) },
      thread: 'main',
      startNs: '100014000000',
      durNs: '10500000',
      ts: 1733400000014,
      endTs: 1733400000024.5,
      durationMs: 10.5,
      approximate: false,
      linkId: 1,
    },
    // Already emitted via android.os.Trace -> MUST be skipped in export
    {
      seqId: 4,
      id: 13,
      visitId: 1,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      sectioned: true,
      kind: 'api',
      name: 'GET /feed (sectioned)',
      lib: 'com.squareup.okhttp3:okhttp',
      library: { id: 4, ...classifyLibrary('com.squareup.okhttp3:okhttp', PKG) },
      thread: 5678,
      startNs: '100012000000',
      durNs: '8000000',
      ts: 1733400000012,
      endTs: 1733400000020,
      durationMs: 8,
      approximate: false,
      linkId: 1,
    },
    // Non-sectioned background thread span -> exported under tid 5678's "Lionscope" child track
    {
      seqId: 5,
      id: 14,
      visitId: 1,
      visitAttribution: 'interval',
      carriedOver: false,
      confidence: 'approximate',
      kind: 'method',
      name: 'com.vendor.sdk.Analytics.flush',
      lib: 'com.vendor:analytics',
      library: { id: 5, ...classifyLibrary('com.vendor:analytics', PKG) },
      thread: 5678,
      startNs: '100013000000',
      durNs: '6000000',
      ts: 1733400000013,
      endTs: 1733400000019,
      durationMs: 6,
      approximate: false,
      linkId: 1,
    },
    // Out-of-window span (way after traceEndMonoNs) -> skipped
    {
      seqId: 6,
      id: 15,
      visitId: 2,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      kind: 'method',
      name: 'OutOfWindowSpan',
      lib: PKG,
      thread: 'main',
      startNs: '200000000000',
      durNs: '5000000',
      ts: 1733400100000,
      endTs: 1733400100005,
      durationMs: 5,
      approximate: false,
      linkId: 1,
    },
  ];
}

function httpRaw(
  port: number,
  urlPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: urlPath, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Perfetto TrackEvent export (#90)', () => {
  it('encodes MONOTONIC TrackEvent packets with own sequence id, skips sectioned/out-of-window spans, isolates overlaps, and respects storageRead', () => {
    const capture = makeCaptureMeta();
    const overlay = encodeLionscopeOverlay({
      capture,
      visits: makeSampleVisits(),
      spans: makeSampleSpans(),
      storageRead: true,
    });

    expect(overlay.stats).toEqual({
      appPid: 1234,
      exportedSpans: 4,
      skippedSectionedSpans: 1,
      skippedOutOfWindowSpans: 1,
      exportedVisits: 1,
      threadTracks: 2,
      overlapTracks: 1,
      packetCount: expect.any(Number),
    });

    const decoded = decodePerfettoTrace(overlay.bytes);
    const packets = decoded.packet ?? [];
    expect(packets.length).toBe(overlay.stats.packetCount);

    // Every packet uses Lionscope's own sequence id; only the first clears incremental state.
    expect(packets[0]?.sequence_flags).toBe(1);
    for (let i = 0; i < packets.length; i += 1) {
      expect(packets[i]?.trusted_packet_sequence_id).toBe(LIONSCOPE_EXPORT_SEQUENCE_ID);
      if (i > 0) expect(packets[i]?.sequence_flags).toBeUndefined();
    }

    // Every TrackEvent uses BUILTIN_CLOCK_MONOTONIC (3).
    const trackEvents = packets.filter((p) => p.track_event !== undefined);
    expect(trackEvents.length).toBe((1 + 4) * 2); // 1 visit + 4 spans, begin + end each
    for (const pkt of trackEvents) {
      expect(pkt.timestamp_clock_id).toBe(BUILTIN_CLOCK_MONOTONIC);
    }

    const beginNames = trackEvents
      .filter((p) => p.track_event?.type === 'TYPE_SLICE_BEGIN')
      .map((p) => p.track_event?.name);
    expect(beginNames).toEqual([
      'Home',
      `${PKG}.HomeVm.loadFeed`,
      'SELECT * FROM items',
      'CoarseBackgroundCallback',
      'com.vendor.sdk.Analytics.flush',
    ]);
    expect(beginNames).not.toContain('GET /feed (sectioned)');
    expect(beginNames).not.toContain('OutOfWindowSpan');

    // TrackDescriptors contain process, Lionscope Screens, 2 thread descriptors, 2 "Lionscope", 1 "Lionscope (overlap 1)".
    const descriptorNames = packets
      .filter((p) => p.track_descriptor !== undefined)
      .map((p) => p.track_descriptor?.name)
      .filter((n): n is string => Boolean(n));
    expect(descriptorNames).toContain('Lionscope Screens');
    expect(descriptorNames.filter((n) => n === 'Lionscope')).toHaveLength(2);
    expect(descriptorNames).toContain('Lionscope (overlap 1)');

    // When storageRead is false, DB span names are redacted while non-DB spans remain intact.
    const redacted = encodeLionscopeOverlay({
      capture,
      visits: makeSampleVisits(),
      spans: makeSampleSpans(),
      storageRead: false,
    });
    const redactedNames = (decodePerfettoTrace(redacted.bytes).packet ?? [])
      .filter((p) => p.track_event?.type === 'TYPE_SLICE_BEGIN')
      .map((p) => p.track_event?.name);
    expect(redactedNames).toContain(EXPORT_DB_LABEL_HIDDEN);
    expect(redactedNames).not.toContain('SELECT * FROM items');
    expect(redactedNames).toContain(`${PKG}.HomeVm.loadFeed`);
  });

  it('serves GET/HEAD /api/system-trace/:id/export.pftrace with security headers, unfiltered-data disclosure, and storageRead enforcement', async () => {
    const tempDir = await makeTempDir();
    const store = new SystemTraceStore({ baseTmpDir: tempDir });
    const traceCopy = await store.traceFilePath('trace-exp-http');
    await copyFile(FIXTURE_TRACE, traceCopy);

    const server = createLionscopeServer({
      port: 0,
      devicePort: 0,
      adb: new FakeAdb(() => ''),
      emulatorHost: noEmulatorHost(),
      systemTraceOptions: {
        store,
        resolver: new TraceProcessorResolver({ env: {}, cacheDir: tempDir }),
      },
    });
    await server.listen();

    try {
      const port = server.address!.port;
      await store.add(makeCaptureMeta({ id: 'trace-exp-http', filePath: traceCopy }));

      // Seed visits/spans/session state matching the capture.
      const origVisits = server.manager.getScreenVisits.bind(server.manager);
      const origSpans = server.manager.getSpans.bind(server.manager);
      const origState = server.manager.getSessionState.bind(server.manager);
      server.manager.getScreenVisits = () => makeSampleVisits();
      server.manager.getSpans = () => makeSampleSpans();
      server.manager.getSessionState = () => ({
        ...origState(),
        serial: 'emulator-5554',
        packageName: PKG,
        pid: 1234,
      });

      try {
        // GET /api/system-trace and get_system_trace advertise exportUrl and exportNotice.
        const listRes = await httpRaw(port, SYSTEM_TRACE_PATH);
        expect(listRes.status).toBe(200);
        const listJson = JSON.parse(listRes.body.toString('utf8')) as {
          captures: Array<{ id: string; exportUrl: string; exportNotice: string }>;
        };
        expect(listJson.captures[0]).toMatchObject({
          id: 'trace-exp-http',
          exportUrl: '/api/system-trace/trace-exp-http/export.pftrace',
          exportNotice: PERFETTO_EXPORT_NOTICE,
        });

        const toolRes = await callTool(server.agent, 'get_system_trace', { id: 'trace-exp-http' }, false);
        expect(toolRes.ok).toBe(true);
        if (toolRes.ok) {
          const cap = (toolRes.result as { capture: { exportUrl: string; exportNotice: string } }).capture;
          expect(cap.exportUrl).toBe('/api/system-trace/trace-exp-http/export.pftrace');
          expect(cap.exportNotice).toBe(PERFETTO_EXPORT_NOTICE);
        }

        // Valid GET download
        const dl = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace');
        expect(dl.status).toBe(200);
        expect(dl.headers['content-type']).toBe('application/octet-stream');
        expect(dl.headers['content-disposition']).toBe(
          'attachment; filename="lionscope-trace-exp-http.pftrace"',
        );
        expect(dl.headers['cache-control']).toBe('no-store');
        expect(dl.headers['cross-origin-resource-policy']).toBe('same-origin');
        expect(dl.headers[EXPORT_NOTICE_HEADER.toLowerCase()]).toBe(PERFETTO_EXPORT_NOTICE);
        expect(dl.body.byteLength).toBeGreaterThan((await readFile(FIXTURE_TRACE)).byteLength);

        const decoded = decodePerfettoTrace(dl.body);
        const names = (decoded.packet ?? [])
          .filter((p) => p.track_event?.type === 'TYPE_SLICE_BEGIN')
          .map((p) => p.track_event?.name);
        expect(names).toContain('Choreographer#doFrame');
        expect(names).toContain('Home');
        expect(names).toContain('SELECT * FROM items');

        // HEAD returns headers and Content-Length without body
        const head = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace', {
          method: 'HEAD',
        });
        expect(head.status).toBe(200);
        expect(Number(head.headers['content-length'])).toBe(dl.body.byteLength);
        expect(head.body.byteLength).toBe(0);

        // Storage read disabled via header redacts DB span names in exported bytes
        const redactedDl = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace', {
          headers: { [STORAGE_READ_HEADER]: '0' },
        });
        expect(redactedDl.status).toBe(200);
        const redactedNames = (decodePerfettoTrace(redactedDl.body).packet ?? [])
          .filter((p) => p.track_event?.type === 'TYPE_SLICE_BEGIN')
          .map((p) => p.track_event?.name);
        expect(redactedNames).toContain(EXPORT_DB_LABEL_HIDDEN);
        expect(redactedNames).not.toContain('SELECT * FROM items');

        // Security checks: cross-site, foreign Origin, wrong method, missing capture
        const crossSite = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace', {
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        });
        expect(crossSite.status).toBe(403);

        const badOrigin = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace', {
          headers: { Origin: 'https://evil.example' },
        });
        expect(badOrigin.status).toBe(403);

        const wrongMethod = await httpRaw(port, '/api/system-trace/trace-exp-http/export.pftrace', {
          method: 'POST',
        });
        expect(wrongMethod.status).toBe(405);

        const missing = await httpRaw(port, '/api/system-trace/does-not-exist/export.pftrace');
        expect(missing.status).toBe(404);

        // Cross-target export gate (F3): captures for a different package or device serial must NOT
        // receive the active session's spans or screen visits.
        const rawDeviceBytes = await readFile(FIXTURE_TRACE);
        const otherPkgCopy = await store.traceFilePath('trace-other-pkg');
        const otherSerialCopy = await store.traceFilePath('trace-other-serial');
        await copyFile(FIXTURE_TRACE, otherPkgCopy);
        await copyFile(FIXTURE_TRACE, otherSerialCopy);
        await store.add(
          makeCaptureMeta({
            id: 'trace-other-pkg',
            packageName: 'com.other.app',
            serial: 'emulator-5554',
            filePath: otherPkgCopy,
          }),
        );
        await store.add(
          makeCaptureMeta({
            id: 'trace-other-serial',
            packageName: PKG,
            serial: 'emulator-5556',
            filePath: otherSerialCopy,
          }),
        );

        const otherPkgDl = await httpRaw(port, '/api/system-trace/trace-other-pkg/export.pftrace');
        expect(otherPkgDl.status).toBe(200);
        expect(otherPkgDl.body.equals(rawDeviceBytes)).toBe(true);
        expect(
          (decodePerfettoTrace(otherPkgDl.body).packet ?? []).some(
            (p) => p.trusted_packet_sequence_id === LIONSCOPE_EXPORT_SEQUENCE_ID,
          ),
        ).toBe(false);

        const otherSerialDl = await httpRaw(port, '/api/system-trace/trace-other-serial/export.pftrace');
        expect(otherSerialDl.status).toBe(200);
        expect(otherSerialDl.body.equals(rawDeviceBytes)).toBe(true);
        expect(
          (decodePerfettoTrace(otherSerialDl.body).packet ?? []).some(
            (p) => p.trusted_packet_sequence_id === LIONSCOPE_EXPORT_SEQUENCE_ID,
          ),
        ).toBe(false);
      } finally {
        server.manager.getScreenVisits = origVisits;
        server.manager.getSpans = origSpans;
        server.manager.getSessionState = origState;
      }
    } finally {
      await server.close();
    }
  });

  it('round-trips the exported .pftrace through real trace_processor_shell with single upid, exact MONOTONIC alignment, child Lionscope tracks, and zero errors', async (ctx) => {
    const resolver = new TraceProcessorResolver();
    const resolved = await resolver.resolveForExecution();
    const requireRealBinary =
      process.env.CI === 'true' || process.env.LIONSCOPE_REQUIRE_TRACE_PROCESSOR === '1';

    if (resolved.status !== 'ready') {
      if (requireRealBinary) {
        throw new Error(
          `CI requires trace_processor_shell for the Perfetto export round-trip test, but resolver returned: ${resolved.status}`,
        );
      }
      ctx.skip();
      return;
    }

    const dir = await makeTempDir();
    const deviceTrace = buildAndroidStyleDeviceTrace();
    const exported = buildExportedPerfettoTrace(deviceTrace, {
      capture: makeCaptureMeta(),
      visits: makeSampleVisits(),
      spans: makeSampleSpans(),
      storageRead: true,
    });

    const mergedPath = path.join(dir, 'lionscope-roundtrip.pftrace');
    const sqlPath = path.join(dir, 'verify.sql');
    await writeFile(mergedPath, exported.bytes);
    await writeFile(
      sqlPath,
      [
        "SELECT 'errors' AS section, COUNT(*) AS cnt FROM stats WHERE severity = 'error' AND value > 0;",
        `SELECT 'processes' AS section, upid, pid, name FROM process WHERE pid = 1234 ORDER BY upid;`,
        `SELECT 'processes_by_name' AS section, COUNT(*) AS cnt FROM process WHERE name = '${PKG}';`,
        `SELECT 'main_threads' AS section, utid, tid, upid FROM thread WHERE tid = 1234 ORDER BY utid;`,
        `SELECT 'process_track_upids' AS section, t.name, p.upid, p.pid FROM process_track t JOIN process p ON t.upid = p.upid WHERE t.name = 'Lionscope Screens';`,
        `SELECT 'thread_track_upids' AS section, t.name, th.tid, p.upid, p.pid FROM thread_track t JOIN thread th ON t.utid = th.utid JOIN process p ON th.upid = p.upid WHERE t.name LIKE 'Lionscope%' ORDER BY th.tid, t.name;`,
        `SELECT 'slices' AS section, s.name, COALESCE(s.category, '') AS category, to_monotonic(s.ts) AS mono_ns, s.dur, s.depth, COALESCE(t.name, '') AS track_name, t.type AS track_type FROM slice s JOIN track t ON s.track_id = t.id ORDER BY s.ts, s.id;`,
      ].join('\n'),
    );

    const csv = execFileSync(
      resolved.path,
      ['query', '--no-agent', '--format', 'csv', '--quiet', '--no-progress', '-f', sqlPath, mergedPath],
      { encoding: 'utf8', timeout: 10_000 },
    );

    const rows = parseCsvRows(csv);
    const errorRow = rows.find((r) => r[0] === 'errors');
    expect(errorRow?.[1]).toBe('0');

    // No duplicate process for pid 1234 or package name (atrace + Lionscope tracks share one upid).
    const procRows = rows.filter((r) => r[0] === 'processes');
    expect(procRows).toHaveLength(1);
    const singleUpid = procRows[0]?.[1];
    expect(procRows[0]?.[2]).toBe('1234');
    expect(procRows[0]?.[3]).toBe(PKG);
    expect(rows.find((r) => r[0] === 'processes_by_name')?.[1]).toBe('1');

    // Lionscope Screens process track and every Lionscope thread track attach to that single upid.
    const processTrackUpids = rows.filter((r) => r[0] === 'process_track_upids');
    expect(processTrackUpids).toEqual([['process_track_upids', 'Lionscope Screens', singleUpid, '1234']]);

    const threadTrackUpids = rows.filter((r) => r[0] === 'thread_track_upids');
    expect(threadTrackUpids).toEqual([
      ['thread_track_upids', 'Lionscope', '1234', singleUpid, '1234'],
      ['thread_track_upids', 'Lionscope (overlap 1)', '1234', singleUpid, '1234'],
      ['thread_track_upids', 'Lionscope', '5678', singleUpid, '1234'],
    ]);

    // No duplicate main thread for tid 1234.
    const mainThreadRows = rows.filter((r) => r[0] === 'main_threads');
    expect(mainThreadRows).toHaveLength(1);
    expect(mainThreadRows[0]?.[3]).toBe(singleUpid);

    const slices = rows
      .filter((r) => r[0] === 'slices')
      .map((r) => ({
        name: r[1],
        category: r[2],
        monoNs: r[3],
        dur: r[4],
        depth: r[5],
        trackName: r[6],
        trackType: r[7],
      }));

    // Original device atrace slices remain intact on the thread_execution track.
    expect(slices).toContainEqual({
      name: 'Choreographer#doFrame',
      category: '',
      monoNs: '100010000000',
      dur: '15000000',
      depth: '0',
      trackName: '',
      trackType: 'thread_execution',
    });
    expect(slices).toContainEqual({
      name: 'inflate',
      category: '',
      monoNs: '100012000000',
      dur: '6000000',
      depth: '1',
      trackName: '',
      trackType: 'thread_execution',
    });

    // Screen visit lands on process-level "Lionscope Screens" track at exact MONOTONIC ns.
    expect(slices).toContainEqual({
      name: 'Home',
      category: 'lionscope,screen',
      monoNs: '100001000000',
      dur: '23000000',
      depth: '0',
      trackName: 'Lionscope Screens',
      trackType: 'process_merged_track_event',
    });

    // Nested main-thread SDK spans land on separate "Lionscope" child track at exact MONOTONIC ns.
    expect(slices).toContainEqual({
      name: `${PKG}.HomeVm.loadFeed`,
      category: 'lionscope,method',
      monoNs: '100010000000',
      dur: '14000000',
      depth: '0',
      trackName: 'Lionscope',
      trackType: 'thread_merged_track_event',
    });
    expect(slices).toContainEqual({
      name: 'SELECT * FROM items',
      category: 'lionscope,db',
      monoNs: '100011000000',
      dur: '4000000',
      depth: '1',
      trackName: 'Lionscope',
      trackType: 'thread_merged_track_event',
    });

    // Partially overlapping span isolated onto "Lionscope (overlap 1)" without corrupting nesting.
    expect(slices).toContainEqual({
      name: 'CoarseBackgroundCallback',
      category: 'lionscope,task',
      monoNs: '100014000000',
      dur: '10500000',
      depth: '0',
      trackName: 'Lionscope (overlap 1)',
      trackType: 'thread_merged_track_event',
    });

    // Background thread span lands on its own "Lionscope" track; sectioned span is NOT duplicated.
    expect(slices).toContainEqual({
      name: 'com.vendor.sdk.Analytics.flush',
      category: 'lionscope,method',
      monoNs: '100013000000',
      dur: '6000000',
      depth: '0',
      trackName: 'Lionscope',
      trackType: 'thread_merged_track_event',
    });
    expect(slices.some((s) => s.name === 'GET /feed (sectioned)')).toBe(false);
  });
});
