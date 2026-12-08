import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PERMISSIONS,
  DEFAULT_SDK_OPTIONS,
  DEVICE_PROTOCOL_V16,
  MAX_HTTP_ERROR_CHARS,
  MAX_HTTP_SUMMARY_URL_CHARS,
  MAX_REPORT_BREAKDOWN_SAMPLES,
  MAX_REPORT_CPU_SAMPLES,
  MAX_REPORT_FRAME_SAMPLES,
  MAX_REPORT_MEMORY_SAMPLES,
  MAX_REPORT_VISIT_SPANS,
  reportSnapshotV1Schema,
  visitFlameResponseSchema,
  type AppStartupRun,
  type FrameBreakdownSample,
  type FrameSample,
  type HttpExchange,
  type HttpExchangeDetail,
  type Permissions,
  type ScreenRef,
  type SessionState,
  type Snapshot,
  type StrictModeSample,
} from '@lionscope/protocol';
import { DB_LABEL_HIDDEN, type ScreenSummaryDeps } from '../src/agent/screenSummaryService.ts';
import type { ShellSession } from '../src/adb/shellSession.ts';
import { SdkBridge } from '../src/device/sdkBridge.ts';
import type { SdkLink } from '../src/device/sdkLink.ts';
import {
  buildReportSnapshot,
  buildVisitFlameResponse,
  computeSelfNsBySeqId,
  redactReportSnapshot,
  ReportNotAvailableError,
  type ReportBuilderDeps,
  type ReportBuilderSessions,
} from '../src/reports/reportBuilder.ts';
import { probeDevice, type DeviceFacts } from '../src/session/deviceProbe.ts';
import type { AppCrash } from '../src/store/crashLog.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import { emptySnapshot, SessionStore } from '../src/store/sessionStore.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';

const HOME_SCREEN: ScreenRef = {
  name: 'Home',
  className: 'com.example.shop.HomeActivity',
  kind: 'activity',
};

const BASE_TS = 1_735_000_000_000;

function makeSpan(overrides: Partial<StoredSpan> & { seqId: number; id: number }): StoredSpan {
  const startNs = overrides.startNs ?? '1000000000000';
  const durNs = overrides.durNs ?? '20000000';
  const durationMs = overrides.durationMs ?? Number(BigInt(durNs)) / 1_000_000;
  const ts = overrides.ts ?? BASE_TS;
  return {
    seqId: overrides.seqId,
    id: overrides.id,
    ...(overrides.parent !== undefined ? { parent: overrides.parent } : {}),
    ...(overrides.sdkVisitId !== undefined ? { sdkVisitId: overrides.sdkVisitId } : {}),
    visitId: overrides.visitId ?? 1,
    visitAttribution: overrides.visitAttribution ?? 'causal',
    carriedOver: overrides.carriedOver ?? false,
    confidence: overrides.confidence ?? 'measured',
    ...(overrides.sectioned ? { sectioned: true as const } : {}),
    ...(overrides.startup ? { startup: true as const } : {}),
    ...(overrides.async ? { async: true as const } : {}),
    kind: overrides.kind ?? 'method',
    name: overrides.name ?? 'HomeActivity.onCreate',
    ...(overrides.lib !== undefined ? { lib: overrides.lib } : {}),
    thread: overrides.thread ?? 'main',
    startNs,
    durNs,
    ts,
    endTs: ts + durationMs,
    durationMs,
    approximate: overrides.approximate ?? false,
    ...(overrides.ref !== undefined ? { ref: overrides.ref } : {}),
    linkId: overrides.linkId ?? 1,
  };
}

function makeVisit(overrides: Partial<ScreenVisitRecord> = {}): ScreenVisitRecord {
  return {
    id: overrides.id ?? 1,
    sdkVisitId: overrides.sdkVisitId === undefined ? 1 : overrides.sdkVisitId,
    linkId: overrides.linkId === undefined ? 1 : overrides.linkId,
    screen: overrides.screen ?? HOME_SCREEN,
    start: overrides.start ?? BASE_TS,
    end: overrides.end === undefined ? BASE_TS + 2_000 : overrides.end,
    startMonoNs: overrides.startMonoNs === undefined ? '1000000000000' : overrides.startMonoNs,
    endMonoNs: overrides.endMonoNs === undefined ? '1002000000000' : overrides.endMonoNs,
    approximate: overrides.approximate ?? false,
  };
}

function makeDeps(
  overrides: {
    session?: Partial<SessionState>;
    snapshot?: Partial<Snapshot>;
    visits?: ScreenVisitRecord[];
    spans?: StoredSpan[];
    httpDetails?: Map<number, HttpExchangeDetail>;
    crashes?: AppCrash[];
    deviceFacts?: DeviceFacts | null;
    lastProtocolVersion?: number | null;
    permissions?: Partial<Permissions>;
    now?: number;
  } = {},
): ReportBuilderDeps {
  const snapshot: Snapshot = { ...emptySnapshot(), ...overrides.snapshot };
  const visits = overrides.visits ?? [];
  const spans = overrides.spans ?? [];
  const httpDetails = overrides.httpDetails ?? new Map<number, HttpExchangeDetail>();
  const crashes = overrides.crashes ?? [];
  const session: SessionState = {
    status: 'idle',
    serial: 'emulator-5554',
    packageName: 'com.example.shop',
    pid: null,
    startedAt: BASE_TS - 1_000,
    sdk: {
      connected: false,
      sdkVersion: '0.14.0',
      processName: 'com.example.shop',
      apiLevel: 34,
      framesActive: false,
      protocolVersion: null,
      options: DEFAULT_SDK_OPTIONS,
      network: null,
    },
    ...overrides.session,
  };
  const perms: Permissions = { ...DEFAULT_PERMISSIONS, ...overrides.permissions };

  const sessions: ReportBuilderSessions = {
    getDevices: () => [
      { serial: 'emulator-5554', state: 'device', model: 'Pixel_8', product: 'sdk_gphone64_arm64' },
    ],
    getSessionState: () => session,
    getSnapshot: () => snapshot,
    getScreenVisits: () => visits,
    getScreenVisit: (id) => visits.find((v) => v.id === id) ?? null,
    getSpans: () => spans,
    getSpansForVisit: (visitId) => spans.filter((s) => s.visitId === visitId),
    getSpansDropped: () => 0,
    getSpanStoreStats: () => ({ totalSeen: spans.length, evicted: 0, dropped: 0 }),
    getMethodStatsForVisit: () => null,
    getHttpExchange: (id) => httpDetails.get(id) ?? null,
    getCrashes: () => crashes,
    getSdkEverLinked: () => true,
    getLastSdkProtocolVersion: () =>
      overrides.lastProtocolVersion === undefined ? DEVICE_PROTOCOL_V16 : overrides.lastProtocolVersion,
    getDeviceFacts: () =>
      overrides.deviceFacts === undefined
        ? {
            clkTck: 100,
            cores: 4,
            apiLevel: 34,
            clockOffsetMs: 0,
            clockMeasured: true,
            clockPrecision: 'ms',
            legacyLogClock: null,
          }
        : overrides.deviceFacts,
    getDroppedFrames: () => 0,
  };

  return {
    sessions,
    emulators: { getEmulators: () => [] },
    permissions: () => perms,
    serverVersion: '0.14.0',
    now: () => overrides.now ?? BASE_TS + 5_000,
  };
}

describe('deviceProbe & SdkBridge metadata retention', () => {
  it('probeDevice retains apiLevel from ro.build.version.sdk without extra ADB calls', async () => {
    const calls: string[] = [];
    const shell = {
      run: async (cmd: string) => {
        calls.push(cmd);
        if (cmd === 'getconf CLK_TCK') return '100\n';
        if (cmd === 'cat /sys/devices/system/cpu/possible') return '0-7\n';
        if (cmd === 'date +%s%3N') return `${BASE_TS}\n`;
        if (cmd === 'getprop ro.build.version.sdk') return '34\n';
        return '';
      },
    } as unknown as ShellSession;

    const facts = await probeDevice(
      shell,
      () => BASE_TS,
      () => undefined,
    );
    expect(facts.apiLevel).toBe(34);
    expect(facts.cores).toBe(8);
    expect(calls.filter((c) => c.includes('ro.build.version.sdk'))).toHaveLength(1);
  });

  it('SdkBridge retains lastProtocolVersion across stop()', () => {
    const store = new SessionStore({ windowMs: 600_000, emit: () => undefined, now: () => BASE_TS });
    const bridge = new SdkBridge({
      store,
      now: () => BASE_TS,
      startedAt: BASE_TS,
      clockOffsetMs: () => 0,
      verifyPid: async () => true,
      setGfxinfoPaused: () => undefined,
      onStatusChange: () => undefined,
      notify: () => undefined,
      logPrefix: '[test]',
    });

    const link: SdkLink = {
      protocolVersion: DEVICE_PROTOCOL_V16,
      mode: 'session',
      proven: true,
      sendConfig: () => undefined,
      sendMocks: () => undefined,
      inspect: async () => {
        throw new Error('not implemented');
      },
      setViewProperty: async () => {
        throw new Error('not implemented');
      },
      revertViewProperties: async () => {
        throw new Error('not implemented');
      },
      storage: async () => {
        throw new Error('not implemented');
      },
      close: () => undefined,
    };

    bridge.attach(
      {
        type: 'hello',
        packageName: 'com.example.shop',
        pid: 1234,
        sdkVersion: '0.14.0',
        processName: 'com.example.shop',
        apiLevel: 34,
        protocolVersion: DEVICE_PROTOCOL_V16,
        deviceWallMs: BASE_TS,
        refreshRateHz: 60,
      },
      link,
      true,
      true,
    );

    expect(bridge.status.protocolVersion).toBe(DEVICE_PROTOCOL_V16);
    expect(bridge.lastProtocolVersion).toBe(DEVICE_PROTOCOL_V16);

    bridge.stop();
    expect(bridge.status.connected).toBe(false);
    expect(bridge.status.protocolVersion).toBeNull();
    expect(bridge.lastProtocolVersion).toBe(DEVICE_PROTOCOL_V16);
  });
});

describe('reportBuilder', () => {
  it('partitions SpanStore spans by linkId before computeSpanSelfTime and keys exact selfNs by seqId', () => {
    // Link 1: parent span id=1 (100 ms) has child span id=2 (60 ms) -> self = 40 ms
    // Link 2 (after process restart): span id=1 (50 ms) has NO children -> self = 50 ms
    const link1Parent = makeSpan({
      seqId: 101,
      id: 1,
      linkId: 1,
      visitId: 1,
      lib: 'com.example.shop:feature',
      startNs: '1000000000000',
      durNs: '100000000',
    });
    const link1Child = makeSpan({
      seqId: 102,
      id: 2,
      parent: 1,
      linkId: 1,
      visitId: 1,
      lib: 'androidx.room:room-runtime',
      startNs: '1000010000000',
      durNs: '60000000',
    });
    const link2Solo = makeSpan({
      seqId: 201,
      id: 1, // same SDK id as link1Parent, different linkId!
      linkId: 2,
      visitId: 2,
      lib: 'com.vendor:analytics:1.2.3',
      startNs: '2000000000000',
      durNs: '50000000',
    });

    const selfMap = computeSelfNsBySeqId([link1Parent, link1Child, link2Solo]);
    expect(selfMap.get(101)).toBe(40_000_000n);
    expect(selfMap.get(102)).toBe(60_000_000n);
    expect(selfMap.get(201)).toBe(50_000_000n);

    const deps = makeDeps({
      visits: [
        makeVisit({ id: 1, linkId: 1, start: BASE_TS, end: BASE_TS + 1_000 }),
        makeVisit({
          id: 2,
          linkId: 2,
          start: BASE_TS + 2_000,
          end: BASE_TS + 3_000,
          startMonoNs: '2000000000000',
          endMonoNs: '2001000000000',
        }),
      ],
      spans: [link1Parent, link1Child, link2Solo],
    });

    const report = buildReportSnapshot(deps, { id: 'live', storageRead: true });
    expect(reportSnapshotV1Schema.safeParse(report).success).toBe(true);
    expect(report.environment.deviceProtocolVersion).toBe(DEVICE_PROTOCOL_V16);

    const v1Parent = report.visits[0]!.spans.find((s) => s.seqId === 101)!;
    const v2Solo = report.visits[1]!.spans.find((s) => s.seqId === 201)!;
    expect(v1Parent.selfNs).toBe('40000000');
    expect(v2Solo.selfNs).toBe('50000000');

    // Ownership rules: `${packageName}:*` is app (thirdParty: false), `androidx.*` is thirdParty: true.
    const appRow = report.aggregates.byLibrary.find((r) => r.lib === 'com.example.shop:feature')!;
    const androidxRow = report.aggregates.byLibrary.find((r) => r.lib === 'androidx.room:room-runtime')!;
    const vendorRow = report.aggregates.byLibrary.find((r) => r.lib === 'com.vendor:analytics:1.2.3')!;
    expect(appRow.thirdParty).toBe(false);
    expect(appRow.kind).toBe('app');
    expect(appRow.mainThreadSelfMs).toBe(40);
    expect(androidxRow.thirdParty).toBe(true);
    expect(androidxRow.kind).toBe('androidx');
    expect(androidxRow.mainThreadSelfMs).toBe(60);
    expect(vendorRow.thirdParty).toBe(true);
    expect(vendorRow.kind).toBe('third_party');
    expect(vendorRow.mainThreadSelfMs).toBe(50);
  });

  it('redacts full HTTP URL before truncating, redacts error/StrictMode messages, and never keeps headers/bodies', () => {
    const longPath = 'a'.repeat(MAX_HTTP_SUMMARY_URL_CHARS - 20);
    const fullSecretUrl = `https://alice:topsecretpwd@api.example.com/${longPath}?access_token=SUPER_SECRET_JWT_1234567890&page=1`;
    const summary: HttpExchange = {
      id: 42,
      ts: BASE_TS + 100,
      endTs: BASE_TS + 350,
      method: 'GET',
      url: fullSecretUrl.slice(0, MAX_HTTP_SUMMARY_URL_CHARS),
      state: 'failed',
      status: null,
      headersMs: null,
      durationMs: 250,
      requestSize: 128,
      responseSize: null,
      responseType: null,
      mockId: null,
      error: {
        kind: 'io',
        message: `Auth failed with Bearer SECRET_BEARER_TOKEN_XYZ for https://bob:pw123@api.example.com/auth?api_key=MY_API_KEY ${'x'.repeat(240)}`,
      },
      screen: 'Home',
      lib: 'com.squareup.okhttp3:okhttp',
    };
    const detail: HttpExchangeDetail = {
      ...summary,
      url: fullSecretUrl,
      protocol: 'h2',
      requestHeaders: [['Authorization', 'Bearer HEADER_SECRET_DO_NOT_LEAK']],
      responseHeaders: [['Set-Cookie', 'sid=COOKIE_SECRET_DO_NOT_LEAK']],
      requestBody: {
        size: 30,
        contentType: 'application/json',
        text: '{"password":"BODY_SECRET_DO_NOT_LEAK"}',
        truncated: false,
        omitted: null,
      },
      responseBody: {
        size: 30,
        contentType: 'application/json',
        text: '{"token":"RESP_SECRET_DO_NOT_LEAK"}',
        truncated: false,
        omitted: null,
      },
      originalValues: true,
      requestComplete: true,
    };

    const strictMode: StrictModeSample = {
      ts: BASE_TS + 200,
      policy: 'thread',
      violation: 'DiskReadViolation',
      message: `Reading token=SECRET_STRICTMODE_VALUE Bearer ANOTHER_SECRET ${'y'.repeat(230)}`,
      frames: [],
      count: 1,
      screen: 'Home',
    };

    const deps = makeDeps({
      visits: [makeVisit()],
      snapshot: { http: [summary], strictMode: [strictMode] },
      httpDetails: new Map([[42, detail]]),
    });

    const report = buildReportSnapshot(deps, { id: 'live', storageRead: true });
    expect(reportSnapshotV1Schema.safeParse(report).success).toBe(true);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('topsecretpwd');
    expect(serialized).not.toContain('SUPER_SECRET_JWT_1234567890');
    expect(serialized).not.toContain('SECRET_BEARER_TOKEN_XYZ');
    expect(serialized).not.toContain('MY_API_KEY');
    expect(serialized).not.toContain('HEADER_SECRET_DO_NOT_LEAK');
    expect(serialized).not.toContain('COOKIE_SECRET_DO_NOT_LEAK');
    expect(serialized).not.toContain('BODY_SECRET_DO_NOT_LEAK');
    expect(serialized).not.toContain('RESP_SECRET_DO_NOT_LEAK');
    expect(serialized).not.toContain('SECRET_STRICTMODE_VALUE');
    expect(serialized).not.toContain('ANOTHER_SECRET');

    const storedHttp = report.streams.http[0]!;
    expect(storedHttp.url.length).toBeLessThanOrEqual(MAX_HTTP_SUMMARY_URL_CHARS);
    expect(storedHttp.url).toContain('‹redacted›@api.example.com');
    expect(storedHttp.error?.message?.length).toBeLessThanOrEqual(MAX_HTTP_ERROR_CHARS);
    expect('requestHeaders' in storedHttp).toBe(false);
    expect('requestBody' in storedHttp).toBe(false);
    expect(report.streams.strictMode[0]!.message!.length).toBeLessThanOrEqual(256);
  });

  it('masks db span labels when storageRead is false before interning and summarizing', () => {
    const dbSpan = makeSpan({
      seqId: 1,
      id: 1,
      kind: 'db',
      name: 'SELECT secret_ssn FROM users WHERE id = 1',
      lib: 'androidx.room:room-runtime',
      startNs: '1000000000000',
      durNs: '45000000',
    });

    const deps = makeDeps({
      visits: [makeVisit()],
      spans: [dbSpan],
    });

    const report = buildReportSnapshot(deps, { id: 'live', storageRead: false });
    expect(reportSnapshotV1Schema.safeParse(report).success).toBe(true);
    expect(report.privacy.storageReadAllowed).toBe(false);
    expect(report.privacy.dbLabelsMasked).toBe(true);
    expect(report.visits[0]!.spans[0]!.labelHidden).toBe(true);
    expect(report.tables.labels[report.visits[0]!.spans[0]!.nameIdx]).toBe(DB_LABEL_HIDDEN);
    expect(JSON.stringify(report)).not.toContain('secret_ssn');
  });

  it('falls back to non-null snapshot.screens only when visits is empty', () => {
    const deps = makeDeps({
      visits: [],
      lastProtocolVersion: 15,
      snapshot: {
        screens: [
          { start: BASE_TS, end: BASE_TS + 500, screen: HOME_SCREEN },
          { start: BASE_TS + 500, end: BASE_TS + 800, screen: null },
        ],
      },
    });

    const report = buildReportSnapshot(deps, { id: 'live', storageRead: true });
    expect(reportSnapshotV1Schema.safeParse(report).success).toBe(true);
    expect(report.visits).toHaveLength(1);
    expect(report.visits[0]!.screen.name).toBe('Home');
    expect(report.visits[0]!.legacySdk).toBe(true);
  });

  it('precomputes exact frame KPIs before stripping durationsMs and count-sums buckets when downsampling >1200 samples', () => {
    const frames: FrameSample[] = [];
    const breakdown: FrameBreakdownSample[] = [];
    const count = 2400;
    for (let i = 0; i < count; i++) {
      const dur = i === count - 1 ? 88.5 : 10 + (i % 20);
      frames.push({
        ts: BASE_TS + i * 500,
        frameCount: 2,
        jankCount: i % 10 === 0 ? 1 : 0,
        slowCount: i % 5 === 0 ? 1 : 0,
        fps: 60,
        p50Ms: 12,
        p90Ms: 18,
        p99Ms: 25,
        maxMs: dur,
        frameIntervalMs: 16.67,
        frameIntervalSource: 'reported',
        durationsMs: [10, dur],
        source: 'sdk',
      });
      breakdown.push({
        ts: BASE_TS + i * 500,
        screen: 'Home',
        frameCount: 2,
        jankCount: i % 10 === 0 ? 1 : 0,
        slowCount: i % 5 === 0 ? 1 : 0,
        meanStageMs: {
          input: 1,
          animation: 1,
          layout: 3,
          draw: 4,
          sync: 1,
          command: 1,
          swap: 1,
          delay: 0,
          gpu: 2,
        },
        p90TotalMs: 18,
        maxTotalMs: dur,
        frameIntervalMs: 16.67,
      });
    }

    const deps = makeDeps({ snapshot: { frames, breakdown } });
    const report = buildReportSnapshot(deps, { id: 'live', storageRead: true });
    expect(reportSnapshotV1Schema.safeParse(report).success).toBe(true);

    expect(report.dataQuality.downsampledStreams).toContain('frames');
    expect(report.dataQuality.downsampledStreams).toContain('breakdown');
    expect(report.streams.frames).toHaveLength(MAX_REPORT_FRAME_SAMPLES);
    expect(report.streams.breakdown).toHaveLength(MAX_REPORT_BREAKDOWN_SAMPLES);
    expect('durationsMs' in report.streams.frames[0]!).toBe(false);

    // Exact KPIs preserved from full pre-stripped durationsMs.
    expect(report.aggregates.kpis.renderedFrames).toBe(count * 2);
    expect(report.aggregates.kpis.jankFrames).toBe(count / 10);
    expect(report.aggregates.kpis.maxFrameMs).toBe(88.5);
    expect(report.aggregates.kpis.p99FrameMs).not.toBeNull();

    // Count-summing bucket merge preserves exact totals across downsampled points.
    const mergedFrameSum = report.streams.frames.reduce((s, f) => s + f.frameCount, 0);
    const mergedJankSum = report.streams.frames.reduce((s, f) => s + f.jankCount, 0);
    const mergedBreakdownSum = report.streams.breakdown.reduce((s, b) => s + b.frameCount, 0);
    expect(mergedFrameSum).toBe(count * 2);
    expect(mergedJankSum).toBe(count / 10);
    expect(mergedBreakdownSum).toBe(count * 2);
  });

  it('throws ReportNotAvailableError when post-stop 10-minute ring data has aged out, and succeeds while ongoing', () => {
    const agedOutDeps = makeDeps({ session: { status: 'idle' } });
    expect(() => buildReportSnapshot(agedOutDeps, { id: 'live', storageRead: true })).toThrow(
      ReportNotAvailableError,
    );

    const ongoingDeps = makeDeps({ session: { status: 'running', pid: 4321 } });
    const liveReport = buildReportSnapshot(ongoingDeps, { id: 'live', storageRead: true });
    expect(liveReport.ongoingAtCapture).toBe(true);
    expect(reportSnapshotV1Schema.safeParse(liveReport).success).toBe(true);
  });

  it('passes reportSnapshotV1Schema.safeParse on worst-case boundary inputs (PR 1 WARN-001/WARN-002)', () => {
    // >100 distinct libraries, >100 hosts, >50 carried-over spans, >120s Fully drawn TTFD,
    // >500-char CrashLog lines, >1200 cpu/memory/frames/breakdown samples.
    const spans: StoredSpan[] = [];
    const http: HttpExchange[] = [];
    for (let i = 1; i <= 120; i++) {
      spans.push(
        makeSpan({
          seqId: i,
          id: i,
          visitId: 1,
          carriedOver: true,
          kind: i % 2 === 0 ? 'db' : 'method',
          name: `VeryLongSpanName_${i}_${'z'.repeat(600)}`,
          lib: `com.vendor${i}:lib${i}:1.0.0`,
          startNs: String(1_000_000_000_000n + BigInt(i) * 10_000_000n),
          durNs: '5000000',
        }),
      );
      http.push({
        id: i,
        ts: BASE_TS + i * 5,
        endTs: BASE_TS + i * 5 + 20,
        method: 'GET',
        url: `https://host-${i}.example.com/api?token=secret_${i}`,
        state: 'complete',
        status: 200,
        headersMs: 10,
        durationMs: 20,
        requestSize: 0,
        responseSize: 100,
        responseType: 'application/json',
        mockId: null,
        error: null,
        screen: 'Home',
        lib: `com.net${i}:client`,
      });
    }

    const bigStartup: AppStartupRun = {
      id: 1,
      ts: BASE_TS,
      displayedTs: BASE_TS + 1_200,
      fullyDrawnTs: BASE_TS + 185_000, // > MAX_STARTUP_DURATION_MS (120_000)
      pid: 999,
      processStartTicks: 100,
      type: 'cold',
      classificationSource: 'am_start',
      activity: 'com.example.shop.HomeActivity',
      ttidMs: 1_200,
      ttfdMs: 185_000,
      amStart: { launchState: 'cold', thisTimeMs: 1_200, totalTimeMs: 1_200, waitTimeMs: 1_250 },
      displayedMs: 1_200,
      displayedTotalMs: 1_200,
      fullyDrawnLogMs: 185_000,
      source: 'adb',
      phases: [],
      milestones: [],
    };

    const bigCrash: AppCrash = {
      ts: BASE_TS + 500,
      pid: 999,
      tid: 1,
      kind: 'java',
      thread: `${'t'.repeat(200)} token=CRASH_SECRET`,
      process: `com.example.shop:${'p'.repeat(300)}`,
      exception: `java.lang.RuntimeException.${'E'.repeat(300)}`,
      message: `${'m'.repeat(700)} Bearer CRASH_TOKEN`,
      stack: Array.from({ length: 450 }, (_, idx) => `at com.example.Line${idx}(${'s'.repeat(650)})`),
      droppedLines: 0,
    };

    const cpu = Array.from({ length: MAX_REPORT_CPU_SAMPLES + 200 }, (_, i) => ({
      ts: BASE_TS + i * 100,
      percent: 45,
      percentSingleCore: 180,
      threads: 24,
    }));
    const memory = Array.from({ length: MAX_REPORT_MEMORY_SAMPLES + 100 }, (_, i) => ({
      ts: BASE_TS + i * 1000,
      totalPssKb: 100_000,
      javaHeapKb: 40_000,
      nativeHeapKb: 30_000,
      codeKb: 10_000,
      stackKb: 1_000,
      graphicsKb: 10_000,
      privateOtherKb: 5_000,
      systemKb: 4_000,
    }));

    const deps = makeDeps({
      visits: [makeVisit()],
      spans,
      snapshot: { http, appStartups: [bigStartup], cpu, memory },
      crashes: [bigCrash],
    });

    const report = buildReportSnapshot(deps, {
      id: 'rpt_m1abc234_deadbeef',
      title: 'Worst\nCase\tReport\u0000Title',
      tags: ['baseline', 'with\x00ctrl'],
      storageRead: true,
    });

    const parsed = reportSnapshotV1Schema.safeParse(report);
    expect(parsed.success).toBe(true);
    expect(report.streams.appStartups[0]!.ttfdMs).toBe(185_000);
    expect(report.streams.crashes[0]!.stack).toHaveLength(400);
    expect(report.streams.crashes[0]!.droppedLines).toBe(50);
    expect(report.visits[0]!.summary.carriedOverSpans.spans.length).toBeLessThanOrEqual(50);
    expect(report.visits[0]!.summary.network.byLibrary.length).toBeLessThanOrEqual(100);
    expect(JSON.stringify(report)).not.toContain('CRASH_SECRET');
    expect(JSON.stringify(report)).not.toContain('CRASH_TOKEN');
  });

  it('builds a valid VisitFlameResponse capped at 5,000 spans with storageRead gating and re-redaction on import', () => {
    const spans: StoredSpan[] = Array.from({ length: MAX_REPORT_VISIT_SPANS + 25 }, (_, idx) =>
      makeSpan({
        seqId: idx + 1,
        id: idx + 1,
        visitId: 1,
        kind: idx === 0 ? 'db' : 'method',
        name: idx === 0 ? 'SELECT password FROM accounts' : `fn_${idx}`,
        startNs: String(1_000_000_000_000n + BigInt(idx) * 1_000n),
        durNs: '500',
      }),
    );

    const builderDeps = makeDeps({ visits: [makeVisit()], spans });
    const flameDeps: ScreenSummaryDeps = {
      sessions: builderDeps.sessions,
      emulators: builderDeps.emulators,
      now: builderDeps.now,
      networkBodies: false,
      storageRead: false,
    };

    const flame = buildVisitFlameResponse(flameDeps, makeVisit());
    expect(visitFlameResponseSchema.safeParse(flame).success).toBe(true);
    expect(flame.totalSpans).toBe(MAX_REPORT_VISIT_SPANS + 25);
    expect(flame.returnedSpans).toBe(MAX_REPORT_VISIT_SPANS);
    expect(flame.truncated).toBe(true);
    expect(flame.dbLabelsAvailable).toBe(false);
    expect(flame.spans[0]!.labelHidden).toBe(true);
    expect(flame.tables.labels[flame.spans[0]!.nameIdx]).toBe(DB_LABEL_HIDDEN);

    // Verify redactReportSnapshot strips secrets injected into an imported snapshot.
    const report = buildReportSnapshot(makeDeps({ visits: [makeVisit()], spans: spans.slice(0, 5) }), {
      id: 'rpt_m1abc234_cafebabe',
      storageRead: true,
    });
    const dirty = {
      ...report,
      streams: {
        ...report.streams,
        http: [
          {
            id: 1,
            ts: BASE_TS,
            endTs: BASE_TS + 10,
            method: 'GET',
            url: 'https://user:pw@example.com/v1?token=IMPORTED_SECRET',
            state: 'failed' as const,
            status: null,
            headersMs: null,
            durationMs: 10,
            requestSize: null,
            responseSize: null,
            responseType: null,
            mockId: null,
            error: { kind: 'io' as const, message: 'Failed Bearer IMPORTED_BEARER' },
            screen: 'Home',
          },
        ],
      },
    };
    const cleaned = redactReportSnapshot(dirty);
    expect(reportSnapshotV1Schema.safeParse(cleaned).success).toBe(true);
    expect(JSON.stringify(cleaned)).not.toContain('IMPORTED_SECRET');
    expect(JSON.stringify(cleaned)).not.toContain('IMPORTED_BEARER');
    expect(cleaned.streams.http[0]!.url).toContain('‹redacted›');
  });
});
