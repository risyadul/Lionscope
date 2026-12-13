import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SDK_OPTIONS, type ClockAnchor, type ScreenRef, type SdkSpan } from '@lionscope/protocol';
import {
  parseRecordedSessionHeader,
  parseRecordedSessionJsonl,
  aggregateTruncationMarkers,
  parseRecordedSessionObject,
} from '@lionscope/protocol/reports';
import { SessionRecorder, type RecorderSessionSource } from '../../src/reports/sessionRecorder.ts';
import { ClockAnchorMapper } from '../../src/store/clockAnchor.ts';
import { SessionStore } from '../../src/store/sessionStore.ts';

export interface BenchmarkConfig {
  visits: number;
  spansPerVisit: number;
  intervalShare: number;
  screens: number;
  durationMs: number;
  /** Yield with `setImmediate` every N visits (`0` runs synchronously in a tight burst). */
  yieldEveryVisits: number;
  /**
   * At each yield, wait until the recorder's work queue is empty before producing more visits. With this on,
   * the benchmark measures controlled output integrity (every arrival is recorded, with zero truncations),
   * not independent arrival throughput: a CPU-starved recorder can no longer fall behind, so it never reaches
   * the bounded-queue `write_queue_overflow` drops it uses by design. Leave it off (the CLI default) to
   * measure whether the recorder keeps up with arrivals on its own.
   */
  drainQueueAtYield?: boolean;
}

export interface TruncationSummary {
  reason: string;
  count: number;
  dropped: number;
}

export interface RunMetrics {
  cpuUserMs: number;
  cpuSystemMs: number;
  cpuTotalMs: number;
  wallMs: number;
  maxTransitionBlockMs: number;
  p95TransitionBlockMs: number;
  eventLoopDelayMaxMs: number;
  eventLoopDelayP99Ms: number;
  forVisitCalls: number;
  recordedVisits: number | null;
  recordedBuckets: number | null;
  recordedDetails: number | null;
  truncationsCount: number | null;
  /** Truncation markers grouped by reason, so a failing count explains itself. */
  truncations: TruncationSummary[] | null;
  /** Times the producer waited for the recorder's queue to drain (only with `drainQueueAtYield`). */
  queueDrainWaits: number;
  jsonlBytes: number | null;
  metaBytes: number | null;
  validated: boolean | null;
}

export interface BenchmarkReport {
  config: BenchmarkConfig;
  off: RunMetrics;
  on: RunMetrics;
}

const PKG = 'com.example.shop';

function makeScreens(count: number): ScreenRef[] {
  return Array.from({ length: count }, (_, idx) => ({
    kind: idx % 3 === 0 ? 'fragment' : 'activity',
    className: `${PKG}.Screen${idx}Activity`,
    name: `Screen${idx}`,
  }));
}

function makeBaseMeta() {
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
    network: {
      type: 'wifi' as const,
      mocksActive: false,
    },
  };
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function percentile(values: readonly number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * pct));
  return sorted[idx]!;
}

async function runSinglePass(config: BenchmarkConfig, recorderEnabled: boolean): Promise<RunMetrics> {
  const tempDir = recorderEnabled ? await mkdtemp(path.join(tmpdir(), 'lionscope-bench-')) : null;
  const startWall = 1_765_620_000_000;
  let clock = startWall;
  const now = () => clock;

  const store = new SessionStore({
    windowMs: 10 * 60 * 1000,
    emit: () => undefined,
    now,
    packageName: PKG,
  });

  let forVisitCalls = 0;
  const originalForVisit = store.spans.forVisit.bind(store.spans);
  store.spans.forVisit = (visitId: number) => {
    forVisitCalls += 1;
    return originalForVisit(visitId);
  };

  const mapper = new ClockAnchorMapper(() => 0);
  const baseMono = 1_000_000_000n;
  const anchorAt = (wallMs: number): ClockAnchor => {
    const monoNs = (baseMono + BigInt(Math.round(wallMs - startWall)) * 1_000_000n).toString();
    const anchor = { monoNs, wallMs };
    mapper.update(anchor);
    return anchor;
  };
  anchorAt(startWall);

  const crashBus = new EventEmitter();
  const anrBus = new EventEmitter();
  const screens = makeScreens(config.screens);

  const source: RecorderSessionSource = {
    packageName: PKG,
    startedAt: startWall,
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

  let recorder: SessionRecorder | null = null;
  let recordedId: string | null = null;
  if (recorderEnabled && tempDir) {
    recorder = new SessionRecorder({
      dir: tempDir,
      now,
      useBucketTimer: false,
      startupSettleMs: 0,
    });
    recordedId = recorder.startRecording(source, makeBaseMeta());
  }

  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();
  const cpuBefore = process.cpuUsage();
  const wallBefore = performance.now();
  const transitionBlocksMs: number[] = [];
  let queueDrainWaits = 0;

  try {
    // 2 startups (cold at 0 ms, warm at 300 s)
    for (let s = 0; s < 2; s += 1) {
      clock = startWall + s * 300_000;
      store.startups.addSdkStartup({
        pid: 1105 + s,
        runId: s + 1,
        ts: clock,
        launchType: s === 0 ? 'cold' : 'warm',
        classificationSource: 'application_start_info',
        activity: screens[0]!.className,
        ttidMs: s === 0 ? 540 : 210,
        ttfdMs: s === 0 ? 820 : 340,
        phases: [{ kind: 'process_init', startMs: 0, durationMs: s === 0 ? 110 : 0 }],
        milestones: [],
      });
    }

    const totalSec = Math.floor(config.durationMs / 1000);
    const intervalEvery =
      config.intervalShare <= 0 ? Infinity : Math.max(1, Math.round(1 / config.intervalShare));
    const stepMs = config.durationMs / Math.max(1, config.visits);
    let spanId = 1;
    let batchSeq = 1;
    let nextSampleSec = 0;

    const emitSamplesUpTo = (limitMs: number) => {
      while (nextSampleSec <= totalSec && nextSampleSec * 1000 <= limitMs) {
        const ts = startWall + nextSampleSec * 1000;
        store.append('cpu', {
          ts,
          percent: 15 + (nextSampleSec % 30),
          percentSingleCore: 42,
          threads: 18,
        });
        store.append('frames', {
          ts,
          frameCount: 60,
          jankCount: nextSampleSec % 15 === 0 ? 1 : 0,
          slowCount: nextSampleSec % 15 === 0 ? 1 : 0,
          fps: 60,
          p50Ms: 8.4,
          p90Ms: 13.2,
          p99Ms: nextSampleSec % 60 === 0 ? 29.5 : 15.1,
          maxMs: nextSampleSec % 60 === 0 ? 29.5 : 15.1,
          frameIntervalMs: 16.67,
          frameIntervalSource: 'reported',
          durationsMs: nextSampleSec % 60 === 0 ? [8, 29.5] : [8, 12],
          source: 'sdk',
        });
        if (nextSampleSec % 3 === 0) {
          store.append('memory', {
            ts,
            totalPssKb: 140_000 + nextSampleSec * 8,
            javaHeapKb: 44_000,
            nativeHeapKb: 36_000,
            codeKb: 22_000,
            stackKb: 4_000,
            graphicsKb: 14_000,
            privateOtherKb: 10_000,
            systemKb: 10_000,
          });
        }
        if (nextSampleSec % 30 === 15) {
          store.append('stalls', {
            ts,
            durationMs: 165,
            frames: [{ className: `${PKG}.MainWork`, method: 'run', file: 'Main.kt', line: 42, inApp: true }],
            samples: 3,
            truncated: false,
            screen: screens[nextSampleSec % screens.length]!.name,
            debugger: false,
          });
        }
        nextSampleSec += 1;
      }
    };

    for (let v = 0; v < config.visits; v += 1) {
      const enterTs = startWall + Math.round(v * stepMs);
      const exitTs = Math.max(enterTs + 50, startWall + Math.round((v + 1) * stepMs) - 5);
      clock = enterTs;
      emitSamplesUpTo(enterTs - startWall);

      const sdkV = v + 1;
      const screen = screens[v % screens.length]!;
      const enterAnchor = anchorAt(enterTs);

      const tOpenStart = performance.now();
      store.appendScreen(enterTs, screen, {
        visit: sdkV,
        linkId: 1,
        monoNs: enterAnchor.monoNs,
        approximate: false,
      });
      transitionBlocksMs.push(performance.now() - tOpenStart);

      const spans: SdkSpan[] = [];
      for (let s = 0; s < config.spansPerVisit; s += 1) {
        const isInterval = Number.isFinite(intervalEvery) && s % intervalEvery === 0;
        const durMs = 15 + ((v * 11 + s * 5) % 120);
        const startNs = (BigInt(enterAnchor.monoNs) + BigInt(s) * 800_000n).toString();
        const kind = (['api', 'db', 'inflate', 'image', 'custom'] as const)[s % 5]!;
        spans.push({
          id: spanId++,
          ...(isInterval ? {} : { visit: sdkV }),
          kind,
          name: kind === 'api' ? `GET https://api.example.com/v1/items/${sdkV}?p=${s}` : `span_${kind}_${s}`,
          lib: kind === 'api' ? 'com.squareup.okhttp3:okhttp' : PKG,
          thread: s % 2 === 0 ? 'main' : 100 + (s % 4),
          startNs,
          durNs: String(durMs * 1_000_000),
        });
      }
      store.spans.addBatch(
        1,
        { type: 'spans', seq: batchSeq++, anchor: enterAnchor, dropped: 0, spans },
        mapper,
      );

      clock = exitTs;
      emitSamplesUpTo(exitTs - startWall);
      const closeAnchor = anchorAt(exitTs);

      const tCloseStart = performance.now();
      store.closeScreen(exitTs, closeAnchor.monoNs);
      transitionBlocksMs.push(performance.now() - tCloseStart);

      store.methodStats.upsert(1, {
        type: 'methodStats',
        visit: sdkV,
        truncated: false,
        calls: config.spansPerVisit,
        rows: [
          {
            lib: PKG,
            method: `${screen.name}.bind`,
            count: 4,
            totalNs: '25000000',
            maxNs: '11000000',
          },
        ],
      });

      if (config.yieldEveryVisits > 0 && (v + 1) % config.yieldEveryVisits === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        while (config.drainQueueAtYield && recorder && recorder.diagnostics().pendingWorkCount > 0) {
          queueDrainWaits += 1;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }

    emitSamplesUpTo(config.durationMs);
    if (recorder) {
      await recorder.stopRecording();
    }

    const cpuDelta = process.cpuUsage(cpuBefore);
    const wallMs = performance.now() - wallBefore;
    loopMonitor.disable();

    let recordedVisits: number | null = null;
    let recordedBuckets: number | null = null;
    let recordedDetails: number | null = null;
    let truncationsCount: number | null = null;
    let truncations: TruncationSummary[] | null = null;
    let jsonlBytes: number | null = null;
    let metaBytes: number | null = null;
    let validated: boolean | null = null;

    if (recorder && tempDir && recordedId) {
      const jsonlPath = path.join(tempDir, `${recordedId}.jsonl`);
      const metaPath = path.join(tempDir, `${recordedId}.meta.json`);
      const [jsonlRaw, metaRaw, jsonlStat, metaStat] = await Promise.all([
        readFile(jsonlPath, 'utf8'),
        readFile(metaPath, 'utf8'),
        stat(jsonlPath),
        stat(metaPath),
      ]);
      jsonlBytes = jsonlStat.size;
      metaBytes = metaStat.size;

      const parsedJsonl = parseRecordedSessionJsonl(jsonlRaw);
      const parsedMeta = parseRecordedSessionHeader(JSON.parse(metaRaw));
      if (!parsedJsonl.ok || !parsedMeta.ok) {
        validated = false;
      } else {
        const combined = parseRecordedSessionObject({
          ...parsedJsonl.value,
          header: parsedMeta.value,
        });
        validated = combined.ok;
        if (combined.ok) {
          recordedVisits = combined.value.visits.length;
          recordedBuckets = combined.value.buckets.length;
          recordedDetails = combined.value.details.length;
          truncationsCount = combined.value.truncations.length;
          truncations = aggregateTruncationMarkers(combined.value.truncations).map((group) => ({
            reason: group.reason,
            count: group.count,
            dropped: group.totalDropped,
          }));
        }
      }
    }

    return {
      cpuUserMs: round2(cpuDelta.user / 1000),
      cpuSystemMs: round2(cpuDelta.system / 1000),
      cpuTotalMs: round2((cpuDelta.user + cpuDelta.system) / 1000),
      wallMs: round2(wallMs),
      maxTransitionBlockMs: round2(Math.max(0, ...transitionBlocksMs)),
      p95TransitionBlockMs: round2(percentile(transitionBlocksMs, 0.95)),
      eventLoopDelayMaxMs: round2(loopMonitor.max / 1e6),
      eventLoopDelayP99Ms: round2(loopMonitor.percentile(99) / 1e6),
      forVisitCalls,
      recordedVisits,
      recordedBuckets,
      recordedDetails,
      truncationsCount,
      truncations,
      queueDrainWaits,
      jsonlBytes,
      metaBytes,
      validated,
    };
  } finally {
    loopMonitor.disable();
    await recorder?.close().catch(() => undefined);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

export async function runSessionRecorderBenchmark(
  partial: Partial<BenchmarkConfig> = {},
): Promise<BenchmarkReport> {
  const config: BenchmarkConfig = {
    visits: partial.visits ?? 2000,
    spansPerVisit: partial.spansPerVisit ?? 250,
    intervalShare: partial.intervalShare ?? 0.5,
    screens: partial.screens ?? 20,
    durationMs: partial.durationMs ?? 600_000,
    yieldEveryVisits: partial.yieldEveryVisits ?? 25,
    drainQueueAtYield: partial.drainQueueAtYield ?? false,
  };

  // Warm up V8 JIT cleanly on a small session before measuring.
  await runSinglePass(
    {
      visits: 20,
      spansPerVisit: 25,
      intervalShare: 0.5,
      screens: 4,
      durationMs: 20_000,
      yieldEveryVisits: 5,
    },
    true,
  );

  const off = await runSinglePass(config, false);
  const on = await runSinglePass(config, true);
  return { config, off, on };
}

const isCliEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  const args = process.argv.slice(2);
  const burst = args.includes('--burst');
  runSessionRecorderBenchmark({ yieldEveryVisits: burst ? 0 : 25 })
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
