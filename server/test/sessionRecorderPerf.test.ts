import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SDK_OPTIONS, type ClockAnchor, type ScreenRef } from '@lionscope/protocol';
import {
  parseRecordedSessionHeader,
  parseRecordedSessionJsonl,
  parseRecordedSessionObject,
  resolveLatestDetails,
} from '@lionscope/protocol/reports';
import { MAX_PENDING_WORK_SPANS } from '../src/reports/recorderBuffers.ts';
import { SessionRecorder, type RecorderSessionSource } from '../src/reports/sessionRecorder.ts';
import { ClockAnchorMapper } from '../src/store/clockAnchor.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';
import { runSessionRecorderBenchmark } from './bench/sessionRecorderBench.ts';

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = 'lionscope-perf-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const PKG = 'com.example.shop';
const SCREEN_HOME: ScreenRef = { kind: 'activity', className: `${PKG}.HomeActivity`, name: 'Home' };
const SCREEN_CART: ScreenRef = { kind: 'fragment', className: `${PKG}.CartFragment`, name: 'Cart' };

function createHarness(startClock: number) {
  let clock = startClock;
  const now = () => clock;
  const setClock = (next: number) => {
    clock = next;
  };
  const store = new SessionStore({
    windowMs: 10 * 60 * 1000,
    emit: () => undefined,
    now,
    packageName: PKG,
  });
  const mapper = new ClockAnchorMapper(() => 0);
  const crashBus = new EventEmitter();
  const anrBus = new EventEmitter();
  const baseMono = 1_000_000_000n;

  const anchorAt = (wallMs: number): ClockAnchor => {
    const monoNs = (baseMono + BigInt(Math.round(wallMs - startClock)) * 1_000_000n).toString();
    const anchor = { monoNs, wallMs };
    mapper.update(anchor);
    return anchor;
  };
  anchorAt(startClock);

  const source: RecorderSessionSource = {
    packageName: PKG,
    startedAt: startClock,
    visits: store.visits,
    spans: store.spans,
    methodStats: store.methodStats,
    startups: store.startups,
    subscribeStream: (stream, listener) => store.subscribeStream(stream, listener),
    subscribeCrash: (listener) => {
      crashBus.on('crash', listener);
      return () => crashBus.off('crash', listener);
    },
    subscribeAnr: (listener) => {
      anrBus.on('anr', listener);
      return () => anrBus.off('anr', listener);
    },
    currentScreen: () => store.currentScreen(),
  };

  return { store, source, mapper, anchorAt, setClock, now: () => clock };
}

function baseMeta() {
  return {
    app: {
      packageName: PKG,
      versionName: '2.4.0',
      versionCode: 20_400,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel_9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host' as const,
      refreshRateHz: 60,
      cores: 8,
    },
    network: { type: 'wifi' as const, mocksActive: false },
  };
}

describe('SessionRecorder performance & bounded hot paths', () => {
  it('avoids SpanStore.forVisit on visit close and methodStats while preserving interval attribution and carriedOver', async () => {
    const dir = await makeTempDir();
    const startClock = 1_765_620_000_000;
    const h = createHarness(startClock);
    const forVisitSpy = vi.spyOn(h.store.spans, 'forVisit');

    const recorder = new SessionRecorder({
      dir,
      now: h.now,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    const id = recorder.startRecording(h.source, baseMeta());
    expect(id).not.toBeNull();

    let spanId = 1;
    let seq = 1;
    for (let i = 0; i < 60; i += 1) {
      const enterTs = startClock + i * 2000;
      const exitTs = enterTs + 400 + (i % 7) * 50;
      h.setClock(enterTs);
      const enterAnchor = h.anchorAt(enterTs);
      const sdkVisit = i + 1;
      h.store.appendScreen(enterTs, i % 2 === 0 ? SCREEN_HOME : SCREEN_CART, {
        visit: sdkVisit,
        linkId: 1,
        monoNs: enterAnchor.monoNs,
        approximate: false,
      });

      const spans = [];
      for (let s = 0; s < 50; s += 1) {
        const isInterval = s % 2 === 0;
        // Include a span that crosses visit exit to verify carriedOver computation without forVisit().
        const durMs = s === 0 ? 1200 : 25;
        spans.push({
          id: spanId++,
          ...(isInterval ? {} : { visit: sdkVisit }),
          kind: s % 3 === 0 ? ('api' as const) : ('custom' as const),
          name: `work_${s}`,
          lib: s % 3 === 0 ? 'com.squareup.okhttp3:okhttp' : PKG,
          thread: 'main' as const,
          startNs: (BigInt(enterAnchor.monoNs) + BigInt(s * 1_000_000)).toString(),
          durNs: String(durMs * 1_000_000),
        });
      }
      h.store.spans.addBatch(
        1,
        { type: 'spans', seq: seq++, anchor: enterAnchor, dropped: 0, spans },
        h.mapper,
      );

      h.setClock(exitTs);
      h.store.closeScreen(exitTs, h.anchorAt(exitTs).monoNs);
      h.store.methodStats.upsert(1, {
        type: 'methodStats',
        visit: sdkVisit,
        truncated: false,
        calls: 50,
        rows: [{ lib: PKG, method: 'Home.bind', count: 2, totalNs: '15000000', maxNs: '9000000' }],
      });
    }

    await recorder.stopRecording();

    expect(forVisitSpy).toHaveBeenCalledTimes(0);

    const parsedJsonl = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
    const parsedMeta = parseRecordedSessionHeader(
      JSON.parse(await readFile(path.join(dir, `${id}.meta.json`), 'utf8')),
    );
    expect(parsedJsonl.ok).toBe(true);
    expect(parsedMeta.ok).toBe(true);
    if (!parsedJsonl.ok || !parsedMeta.ok) throw new Error('parse failed');

    const combined = parseRecordedSessionObject({ ...parsedJsonl.value, header: parsedMeta.value });
    expect(combined.ok).toBe(true);
    if (!combined.ok) throw new Error(combined.error);

    expect(combined.value.visits).toHaveLength(60);
    expect(combined.value.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    const details = resolveLatestDetails(combined.value.details);
    expect(details.length).toBeGreaterThanOrEqual(2);
    expect(details.some((d) => d.spans.some((s) => s.carriedOver === true))).toBe(true);
    expect(details.some((d) => (d.methodStats?.rows.length ?? 0) > 0)).toBe(true);
  });

  it('bounds late causal openVisitSpans entries and releases them after the grace window', async () => {
    const dir = await makeTempDir();
    const startClock = 1_765_620_000_000;
    const h = createHarness(startClock);
    const recorder = new SessionRecorder({
      dir,
      now: h.now,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 500,
      maxOpenVisitBuckets: 16,
    });
    const id = recorder.startRecording(h.source, baseMeta());
    expect(id).not.toBeNull();

    let spanId = 1;
    let seq = 1;
    for (let v = 1; v <= 300; v += 1) {
      const enterTs = startClock + v * 20;
      const exitTs = enterTs + 10;
      h.setClock(enterTs);
      const enterAnchor = h.anchorAt(enterTs);
      h.store.appendScreen(enterTs, v % 2 === 0 ? SCREEN_HOME : SCREEN_CART, {
        visit: v,
        linkId: 1,
        monoNs: enterAnchor.monoNs,
      });
      h.setClock(exitTs);
      h.store.closeScreen(exitTs, h.anchorAt(exitTs).monoNs);

      // Late causal span arrives right after the visit closes (the M1 leak pattern).
      h.store.spans.addBatch(
        1,
        {
          type: 'spans',
          seq: seq++,
          anchor: enterAnchor,
          dropped: 0,
          spans: [
            {
              id: spanId++,
              visit: v,
              kind: 'custom',
              name: `late_${v}`,
              thread: 'main',
              startNs: enterAnchor.monoNs,
              durNs: '10000000',
            },
          ],
        },
        h.mapper,
      );

      expect(recorder.diagnostics().openVisitSpanBuckets).toBeLessThanOrEqual(16);
      expect(recorder.diagnostics().closedGraceEntries).toBeLessThanOrEqual(16);
    }

    // Advance past lateSpanGraceMs and verify expired closed entries are released synchronously on sweep before flush.
    const lateClock = startClock + 300 * 20 + 2000;
    h.setClock(lateClock);
    const lateAnchor = h.anchorAt(lateClock);
    h.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq,
        anchor: lateAnchor,
        dropped: 0,
        spans: [
          {
            id: spanId,
            visit: 1,
            kind: 'custom',
            name: 'very_late_for_closed_visit_1',
            thread: 'main',
            startNs: lateAnchor.monoNs,
            durNs: '5000000',
          },
        ],
      },
      h.mapper,
    );
    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(0);
    expect(recorder.diagnostics().closedGraceEntries).toBe(0);

    await recorder.stopRecording();

    const parsedJsonl = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
    expect(parsedJsonl.ok).toBe(true);
    if (!parsedJsonl.ok) throw new Error(parsedJsonl.error);
    const droppedMarker = parsedJsonl.value.truncations.find((t) => t.reason === 'late_spans_dropped');
    expect(droppedMarker?.dropped).toBeGreaterThanOrEqual(1);
    expect(droppedMarker?.limit).toBe(16);
    expect(droppedMarker?.limitKind).toBe('count');
  });

  it('attaches late spans arriving before deferred visit write and records late_spans_dropped after write', async () => {
    const dir = await makeTempDir();
    const startClock = 1_765_620_000_000;
    const h = createHarness(startClock);
    const recorder = new SessionRecorder({
      dir,
      now: h.now,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 2_000,
    });
    const id = recorder.startRecording(h.source, baseMeta());
    expect(id).not.toBeNull();

    const enterAnchor = h.anchorAt(startClock);
    h.store.appendScreen(startClock, SCREEN_HOME, {
      visit: 1,
      linkId: 1,
      monoNs: enterAnchor.monoNs,
    });
    h.setClock(startClock + 100);
    h.store.closeScreen(startClock + 100, h.anchorAt(startClock + 100).monoNs);

    // Late causal span arrives right after visit close while deferred processing has not written visit 1 yet.
    h.setClock(startClock + 120);
    h.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: enterAnchor,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'api',
            name: 'GET https://api.example.com/v1/checkout',
            lib: 'com.squareup.okhttp3:okhttp',
            thread: 42,
            startNs: enterAnchor.monoNs,
            durNs: '40000000',
          },
        ],
      },
      h.mapper,
    );

    await recorder.flush();
    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(0);

    // Three late causal spans arrive AFTER visit 1 was already written: drop cleanly and count in one aggregated marker.
    for (let i = 0; i < 3; i += 1) {
      const ts = startClock + 200 + i * 20;
      h.setClock(ts);
      h.store.spans.addBatch(
        1,
        {
          type: 'spans',
          seq: 2 + i,
          anchor: enterAnchor,
          dropped: 0,
          spans: [
            {
              id: 10 + i,
              visit: 1,
              kind: 'api',
              name: `GET https://api.example.com/v1/late/${i}`,
              lib: 'com.squareup.okhttp3:okhttp',
              thread: 42,
              startNs: enterAnchor.monoNs,
              durNs: '15000000',
            },
          ],
        },
        h.mapper,
      );
    }
    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(0);
    expect(recorder.status().notice).toBeNull();

    await recorder.stopRecording();

    const parsedJsonl = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
    const parsedMeta = parseRecordedSessionHeader(
      JSON.parse(await readFile(path.join(dir, `${id}.meta.json`), 'utf8')),
    );
    expect(parsedJsonl.ok).toBe(true);
    expect(parsedMeta.ok).toBe(true);
    if (!parsedJsonl.ok || !parsedMeta.ok) throw new Error('parse failed');

    const combined = parseRecordedSessionObject({ ...parsedJsonl.value, header: parsedMeta.value });
    expect(combined.ok).toBe(true);
    if (!combined.ok) throw new Error(combined.error);

    expect(combined.value.visits).toHaveLength(1);
    expect(combined.value.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    const marker = combined.value.truncations.find((t) => t.reason === 'late_spans_dropped');
    expect(marker).toBeDefined();
    expect(marker?.dropped).toBe(3);
    expect(marker?.limit).toBe(32);
    expect(marker?.limitKind).toBe('count');
  });

  it('deletes expired openVisitSpans buckets synchronously on grace-window sweep before flush', async () => {
    const dir = await makeTempDir();
    const startClock = 1_765_620_000_000;
    const h = createHarness(startClock);
    const recorder = new SessionRecorder({
      dir,
      now: h.now,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 500,
      maxOpenVisitBuckets: 16,
    });
    const id = recorder.startRecording(h.source, baseMeta());
    expect(id).not.toBeNull();

    const enterAnchor = h.anchorAt(startClock);
    h.store.appendScreen(startClock, SCREEN_HOME, {
      visit: 1,
      linkId: 1,
      monoNs: enterAnchor.monoNs,
    });
    h.setClock(startClock + 100);
    h.store.closeScreen(startClock + 100, h.anchorAt(startClock + 100).monoNs);

    // Late span arrives inside the grace window before deferred processing runs.
    h.setClock(startClock + 150);
    h.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: enterAnchor,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'api',
            name: 'GET https://api.example.com/v1/grace',
            lib: 'com.squareup.okhttp3:okhttp',
            thread: 'main',
            startNs: enterAnchor.monoNs,
            durNs: '25000000',
          },
        ],
      },
      h.mapper,
    );

    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(1);
    expect(recorder.diagnostics().closedGraceEntries).toBe(1);

    // Advance past lateSpanGraceMs and trigger a bucket sweep BEFORE flush/setImmediate runs:
    // the in-grace span is attached to visit 1 and its buckets are released synchronously.
    h.setClock(startClock + 12_000);
    h.store.append('cpu', { ts: startClock + 12_000, percent: 15, percentSingleCore: 40, threads: 12 });

    expect(recorder.diagnostics().closedGraceEntries).toBe(0);
    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(0);

    // A span arriving after grace expiry is dropped synchronously and tallied once.
    const afterExpiryAnchor = h.anchorAt(startClock + 12_010);
    h.setClock(startClock + 12_010);
    h.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 2,
        anchor: afterExpiryAnchor,
        dropped: 0,
        spans: [
          {
            id: 2,
            visit: 1,
            kind: 'custom',
            name: 'post_expiry_late_span',
            thread: 'main',
            startNs: afterExpiryAnchor.monoNs,
            durNs: '5000000',
          },
        ],
      },
      h.mapper,
    );
    expect(recorder.diagnostics().openVisitSpanBuckets).toBe(0);

    await recorder.stopRecording();

    const parsedJsonl = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
    expect(parsedJsonl.ok).toBe(true);
    if (!parsedJsonl.ok) throw new Error(parsedJsonl.error);
    expect(parsedJsonl.value.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    const marker = parsedJsonl.value.truncations.find((t) => t.reason === 'late_spans_dropped');
    expect(marker?.dropped).toBe(1);
  });

  it('delays visit record building through the late-span grace window so spans from the SDK next ~300 ms flush attach', async () => {
    // (a) Deterministic clock: crossing multiple setImmediate ticks before +300 ms keeps visit open to late spans.
    const dirA = await makeTempDir();
    const startClock = 1_765_620_000_000;
    const h = createHarness(startClock);
    const recorderA = new SessionRecorder({
      dir: dirA,
      now: h.now,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 500,
    });
    const idA = recorderA.startRecording(h.source, baseMeta());
    expect(idA).not.toBeNull();

    const enterAnchor = h.anchorAt(startClock);
    h.store.appendScreen(startClock, SCREEN_HOME, {
      visit: 1,
      linkId: 1,
      monoNs: enterAnchor.monoNs,
    });
    h.setClock(startClock + 100);
    h.store.closeScreen(startClock + 100, h.anchorAt(startClock + 100).monoNs);

    // Yield across several setImmediate ticks (the old recorder would have built & settled the visit here).
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(recorderA.diagnostics().closedGraceEntries).toBe(1);

    // Simulate SDK's next ~300 ms flush delivering a causal API span for visit 1.
    h.setClock(startClock + 400);
    h.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: enterAnchor,
        dropped: 0,
        spans: [
          {
            id: 1,
            visit: 1,
            kind: 'api',
            name: 'GET https://api.example.com/v1/next-flush',
            lib: 'com.squareup.okhttp3:okhttp',
            thread: 'main',
            startNs: enterAnchor.monoNs,
            durNs: '45000000',
          },
        ],
      },
      h.mapper,
    );

    // Advance clock past grace window and emit a sample to release visit 1 without calling flush().
    h.setClock(startClock + 700);
    h.store.append('cpu', { ts: startClock + 700, percent: 18, percentSingleCore: 40, threads: 10 });
    await vi.waitFor(async () => {
      const parsed = parseRecordedSessionJsonl(await readFile(path.join(dirA, `${idA}.jsonl`), 'utf8'));
      expect(parsed.ok && parsed.value.visits.length === 1).toBe(true);
    });
    await recorderA.stopRecording();

    const parsedA = parseRecordedSessionJsonl(await readFile(path.join(dirA, `${idA}.jsonl`), 'utf8'));
    expect(parsedA.ok).toBe(true);
    if (!parsedA.ok) throw new Error(parsedA.error);
    expect(parsedA.value.visits).toHaveLength(1);
    expect(parsedA.value.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    expect(parsedA.value.details[0]?.labels).toContain('GET api.example.com/v1/next-flush');
    expect(parsedA.value.truncations.some((t) => t.reason === 'late_spans_dropped')).toBe(false);

    // (b) Real wall-clock grace timer: auto-writes the visit once grace elapses after late arrival.
    const dirB = await makeTempDir();
    const realStart = Date.now();
    const hB = createHarness(realStart);
    const recorderB = new SessionRecorder({
      dir: dirB,
      useBucketTimer: false,
      startupSettleMs: 0,
      lateSpanGraceMs: 120,
    });
    const idB = recorderB.startRecording(hB.source, baseMeta());
    expect(idB).not.toBeNull();

    const anchorB = hB.anchorAt(realStart);
    hB.store.appendScreen(realStart, SCREEN_HOME, { visit: 1, linkId: 1, monoNs: anchorB.monoNs });
    hB.store.closeScreen(realStart + 20, hB.anchorAt(realStart + 20).monoNs);

    await new Promise((resolve) => setTimeout(resolve, 40));
    hB.store.spans.addBatch(
      1,
      {
        type: 'spans',
        seq: 1,
        anchor: anchorB,
        dropped: 0,
        spans: [
          {
            id: 2,
            visit: 1,
            kind: 'api',
            name: 'POST https://api.example.com/v1/delayed-timer',
            lib: 'com.squareup.okhttp3:okhttp',
            thread: 'main',
            startNs: anchorB.monoNs,
            durNs: '30000000',
          },
        ],
      },
      hB.mapper,
    );

    await vi.waitFor(async () => {
      const parsed = parseRecordedSessionJsonl(await readFile(path.join(dirB, `${idB}.jsonl`), 'utf8'));
      expect(parsed.ok && parsed.value.visits.length === 1).toBe(true);
    });
    await recorderB.stopRecording();

    const parsedB = parseRecordedSessionJsonl(await readFile(path.join(dirB, `${idB}.jsonl`), 'utf8'));
    expect(parsedB.ok).toBe(true);
    if (!parsedB.ok) throw new Error(parsedB.error);
    expect(parsedB.value.visits[0]?.breakdown.api?.waitingMs).toBeGreaterThan(0);
    expect(parsedB.value.truncations.some((t) => t.reason === 'late_spans_dropped')).toBe(false);
  });

  it('enforces the 200,000 pending-span cap (MAX_PENDING_WORK_SPANS) without exceeding memory bounds', async () => {
    const startClock = 1_765_620_000_000;
    const makeSpan = (visitId: number, seqId: number): StoredSpan => ({
      seqId,
      id: seqId,
      sdkVisitId: visitId,
      visitId,
      visitAttribution: 'causal',
      carriedOver: false,
      confidence: 'measured',
      kind: 'custom',
      name: 'work',
      lib: PKG,
      thread: 'main',
      startNs: '1000000000',
      durNs: '5000000',
      ts: startClock + visitId * 100,
      endTs: startClock + visitId * 100 + 5,
      durationMs: 5,
      approximate: false,
      linkId: 1,
    });

    const runCapScenario = async (lateSpanGraceMs: number) => {
      const dir = await makeTempDir();
      let visitClosedListener: ((visit: ScreenVisitRecord) => void) | null = null;
      let batchListener: ((spans: readonly StoredSpan[]) => void) | null = null;
      let currentOpen: ScreenVisitRecord | null = null;

      const source: RecorderSessionSource = {
        packageName: PKG,
        startedAt: startClock,
        visits: {
          subscribeClosed: (listener) => {
            visitClosedListener = listener;
            return () => {
              visitClosedListener = null;
            };
          },
          currentOpen: () => currentOpen,
        },
        spans: {
          forVisit: () => [],
          subscribeBatch: (listener) => {
            batchListener = listener;
            return () => {
              batchListener = null;
            };
          },
        },
        subscribeStream: () => () => undefined,
        currentScreen: () => currentOpen?.screen ?? null,
      };

      const recorder = new SessionRecorder({
        dir,
        now: () => startClock,
        useBucketTimer: false,
        startupSettleMs: 0,
        lateSpanGraceMs,
        maxQueueEntries: 4_096,
      });
      const id = recorder.startRecording(source, baseMeta());
      expect(id).not.toBeNull();

      let nextSeq = 1;
      const emitClosedVisit = (visitId: number, spanCount: number) => {
        const visit: ScreenVisitRecord = {
          id: visitId,
          sdkVisitId: visitId,
          linkId: 1,
          screen: SCREEN_HOME,
          start: startClock + visitId * 100,
          end: startClock + visitId * 100 + 50,
          startMonoNs: '1000000000',
          endMonoNs: '1050000000',
          approximate: false,
        };
        currentOpen = { ...visit, end: null, endMonoNs: null };
        const spans = Array.from({ length: spanCount }, () => makeSpan(visitId, nextSeq++));
        batchListener?.(spans);
        currentOpen = null;
        visitClosedListener?.(visit);
      };

      // 20 visits x 10,000 spans = exactly MAX_PENDING_WORK_SPANS (200,000) -> accepted with no notice.
      for (let v = 1; v <= 20; v += 1) {
        emitClosedVisit(v, 10_000);
      }
      expect(MAX_PENDING_WORK_SPANS).toBe(200_000);
      expect(recorder.status().notice).toBeNull();

      // Visit 21 adds 1 more span (200,001 > MAX_PENDING_WORK_SPANS) -> dropped with queue overflow marker.
      emitClosedVisit(21, 1);
      expect(recorder.status().notice?.code).toBe('reports_write_error');

      await recorder.stopRecording();

      const parsedJsonl = parseRecordedSessionJsonl(await readFile(path.join(dir, `${id}.jsonl`), 'utf8'));
      const parsedMeta = parseRecordedSessionHeader(
        JSON.parse(await readFile(path.join(dir, `${id}.meta.json`), 'utf8')),
      );
      expect(parsedJsonl.ok).toBe(true);
      expect(parsedMeta.ok).toBe(true);
      if (!parsedJsonl.ok || !parsedMeta.ok) throw new Error('parse failed');

      const combined = parseRecordedSessionObject({ ...parsedJsonl.value, header: parsedMeta.value });
      expect(combined.ok).toBe(true);
      if (!combined.ok) throw new Error(combined.error);

      expect(combined.value.visits).toHaveLength(20);
      const overflow = combined.value.truncations.find((t) => t.reason === 'write_queue_overflow');
      expect(overflow).toBeDefined();
      expect(overflow?.dropped).toBe(1);
    };

    await runCapScenario(0);
    await runCapScenario(2_000);
  }, 15_000);

  it('completes the 2,000-visit x 250-span (50% interval) benchmark with zero forVisit scans and bounded transition block', async () => {
    // The producer waits for the recorder's queue to drain at each yield (`drainQueueAtYield`), so this test
    // checks controlled output integrity: every arrival is recorded with zero truncations, whatever CPU it gets
    // next to the rest of the suite. It does not measure independent arrival throughput under CPU starvation,
    // where a starved recorder drops visits with `write_queue_overflow` by design; the CLI benchmark without
    // draining covers that.
    const report = await runSessionRecorderBenchmark({
      visits: 2000,
      spansPerVisit: 250,
      intervalShare: 0.5,
      screens: 20,
      durationMs: 600_000,
      yieldEveryVisits: 25,
      drainQueueAtYield: true,
    });
    const why = `truncations: ${JSON.stringify(report.on.truncations)}`;

    expect(report.on.forVisitCalls).toBe(0);
    expect(report.on.validated, why).toBe(true);
    expect(report.on.recordedVisits, why).toBe(2000);
    expect(report.on.recordedBuckets, why).toBe(61);
    expect(report.on.truncationsCount, why).toBe(0);
    expect(report.on.truncations).toEqual([]);
    expect(report.on.maxTransitionBlockMs).toBeLessThan(50);
    expect(report.on.cpuTotalMs).toBeLessThan(15_000);
  }, 25_000);
});
