import { DEFAULT_SDK_OPTIONS, type ClockAnchor, type ScreenRef, type SdkSpan } from '@lionscope/protocol';
import type { RecordedDetailRecord } from '@lionscope/protocol/reports';
import { SessionRecorder, type RecorderSessionSource } from '../../src/reports/sessionRecorder.ts';
import { ClockAnchorMapper } from '../../src/store/clockAnchor.ts';
import { SessionStore } from '../../src/store/sessionStore.ts';

const PKG = 'com.example.shop';
const T0 = 1_765_620_000_000;

function screen(idx: number): ScreenRef {
  return { kind: 'activity', className: `${PKG}.Screen${idx}Activity`, name: `Screen${idx}` };
}

function createFakeSource(now: () => number): {
  store: SessionStore;
  source: RecorderSessionSource;
  mapper: ClockAnchorMapper;
  anchorAt: (wallMs: number) => ClockAnchor;
} {
  const store = new SessionStore({ windowMs: 10 * 60 * 1000, emit: () => undefined, now, packageName: PKG });
  const mapper = new ClockAnchorMapper(() => 0);
  const anchorAt = (wallMs: number): ClockAnchor => {
    const monoNs = (1_000_000_000n + BigInt(Math.round(wallMs - T0)) * 1_000_000n).toString();
    const anchor = { monoNs, wallMs };
    mapper.update(anchor);
    return anchor;
  };
  anchorAt(T0);
  const source: RecorderSessionSource = {
    packageName: PKG,
    startedAt: T0,
    visits: store.visits,
    spans: store.spans,
    methodStats: store.methodStats,
    startups: store.startups,
    subscribeStream: (stream, listener) => store.subscribeStream(stream, listener),
    subscribeCrash: () => () => undefined,
    subscribeAnr: () => () => undefined,
    currentScreen: () => store.currentScreen(),
  };
  return { store, source, mapper, anchorAt };
}

const META = {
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

export interface DetailRecorderHarness {
  recorder: SessionRecorder;
  id: string;
  /** One closed visit of `durMs` with `spanCount` spans; returns the recorded visit id. */
  visit: (screenIdx: number, durMs: number, spanCount: number) => number;
  /** Late method stats for a recorded visit; a different `count` makes a different payload. */
  methodStats: (visitId: number, count?: number) => void;
  gap: (ms: number) => void;
  chargedDetailBytes: () => number;
}

export function startDetailRecorderHarness(
  dir: string,
  options: { maxDetailBytes?: number } = {},
): DetailRecorderHarness {
  let clock = T0;
  const now = () => clock;
  const { store, source, mapper, anchorAt } = createFakeSource(now);
  const recorder = new SessionRecorder({
    dir,
    now,
    useBucketTimer: false,
    startupSettleMs: 0,
    ...(options.maxDetailBytes !== undefined ? { maxDetailBytes: options.maxDetailBytes } : {}),
  });
  const id = recorder.startRecording(source, META);
  if (id === null) throw new Error('recording did not start');
  // The live recording object outlives stop, so its byte counters can be read afterwards.
  const active = (recorder as unknown as { active: { detailBytesWritten: number } }).active;
  let sdkVisit = 0;
  const sdkVisitByVisitId = new Map<number, number>();
  let spanId = 1;
  let seq = 1;

  const visit = (screenIdx: number, durMs: number, spanCount: number): number => {
    sdkVisit += 1;
    const enterAnchor = anchorAt(clock);
    store.appendScreen(clock, screen(screenIdx), {
      visit: sdkVisit,
      linkId: 1,
      monoNs: enterAnchor.monoNs,
      approximate: false,
    });
    // Spread the work over the visit so its time to ready follows its duration (keeping gaps <= 500 ms quiet window).
    const strideNs = BigInt(Math.floor((durMs * 1_000_000) / (spanCount + 1)));
    const keepConnectedAcrossLargeGap = strideNs > 500_000_000n;
    const spanDurNs = keepConnectedAcrossLargeGap ? (strideNs - 100_000_000n).toString() : '800000';
    const spans: SdkSpan[] = Array.from({ length: spanCount }, (_, s) => ({
      id: spanId++,
      visit: sdkVisit,
      kind: 'custom' as const,
      name: `screen${screenIdx}_visit${sdkVisit}_bind_section_${s}`,
      lib: PKG,
      thread: 'main' as const,
      startNs: (
        BigInt(enterAnchor.monoNs) +
        (keepConnectedAcrossLargeGap ? BigInt(s) * strideNs : BigInt(s + 1) * strideNs)
      ).toString(),
      durNs: spanDurNs,
    }));
    if (spans.length > 0) {
      store.spans.addBatch(1, { type: 'spans', seq: seq++, anchor: enterAnchor, dropped: 0, spans }, mapper);
    }
    clock += durMs;
    store.closeScreen(clock, anchorAt(clock).monoNs);
    const recorded = store.visits.list().at(-1);
    if (!recorded) throw new Error('visit not recorded');
    sdkVisitByVisitId.set(recorded.id, sdkVisit);
    return recorded.id;
  };

  const methodStats = (visitId: number, count = 4) => {
    store.methodStats.upsert(1, {
      type: 'methodStats',
      visit: sdkVisitByVisitId.get(visitId)!,
      truncated: false,
      calls: 40,
      rows: [{ lib: PKG, method: 'Screen.bind', count, totalNs: '45000000', maxNs: '20000000' }],
    });
  };

  return {
    recorder,
    id,
    visit,
    methodStats,
    gap: (ms) => {
      clock += ms;
    },
    chargedDetailBytes: () => active.detailBytesWritten,
  };
}

/** Raw `detail` lines of a recorded JSONL file with their parsed records. */
export function detailLines(raw: string): { line: string; record: RecordedDetailRecord }[] {
  return raw
    .split('\n')
    .filter((line) => line.includes('"type":"detail"'))
    .map((line) => ({ line, record: JSON.parse(line) as RecordedDetailRecord }));
}

/**
 * Two screens with small payloads. Screen0: visit `x` fills both slots and gets late method stats, a slower `z`
 * takes `slowest` (`x` stays `median`), then `x` gets new method stats. Screen1: `y` fills both slots and a faster
 * `w` takes `median`. Method stats arrive after their visit is written (`flush`), so they rewrite its detail.
 */
export async function recordSlotReplacementSession(dir: string) {
  const h = startDetailRecorderHarness(dir);
  const x = h.visit(0, 2_000, 3);
  await h.recorder.flush();
  h.methodStats(x, 4);
  await h.recorder.flush();
  h.gap(5_000);
  const z = h.visit(0, 4_000, 3);
  await h.recorder.flush();
  h.methodStats(x, 6);
  await h.recorder.flush();
  h.gap(5_000);
  const y = h.visit(1, 2_000, 3);
  h.gap(5_000);
  h.visit(1, 1_000, 2);
  h.gap(5_000);
  const w = h.visit(1, 1_500, 2);
  await h.recorder.stopRecording();
  return { h, x, z, y, w };
}
