import {
  MAX_STARTUP_DURATION_MS,
  MAX_STARTUP_PHASES,
  type AppStartupPhase,
  type AppStartupRun,
  type FrameBreakdownSample,
  type FrameSample,
  type InflateSample,
  type ScreenRef,
  type StallSample,
} from '@lionscope/protocol';
import {
  APP_LIBRARY_LABEL,
  READY_HEURISTIC_MAX_MS,
  READY_HEURISTIC_QUIET_GAP_MS,
  computeSpanSelfTime,
  isThirdPartyLibrary,
  nsToMs,
  parseMonoNs,
} from '@lionscope/protocol/insights';
import {
  MAX_SESSION_LABEL_CHARS,
  MAX_SESSION_SCREEN_KEY_CHARS,
  formatScreenKey,
  looksLikeRawSql,
  redactSpanName,
  sanitizeSingleLine,
  splitSpanSelfTimeByReadiness,
  type BreakdownCategory,
  type BreakdownConfidence,
  type RecordedBucketRecord,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
  type VisitAttribution,
  type VisitBreakdown,
  type VisitFrames,
} from '@lionscope/protocol/reports';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';

export const MAX_SESSION_DURATION_MS = 86_400_000;
export const FROZEN_FRAME_MS = 700;
export const LIBRARY_OVERFLOW_PLACEHOLDER = 'other';

export interface BucketAccumulator {
  index: number;
  frames: VisitFrames;
  cpuSum: number;
  cpuCount: number;
  cpuMax: number | null;
  memoryPssKbMax: number | null;
  stallCount: number;
  hasData: boolean;
}

export function round2(value: number): number {
  const scaled = value * 100;
  return Number.isFinite(scaled) ? Math.round(scaled) / 100 : 0;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function clampOffsetMs(value: number): number {
  return round2(clamp(value, 0, MAX_SESSION_DURATION_MS));
}

export function redactScreenRef(
  screen: ScreenRef,
  storageReadAllowed: boolean,
): { screenKey: string; label: string } {
  const redactedName =
    redactSpanName('custom', screen.name, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    }).name || 'unknown';
  const redactedClass =
    redactSpanName('custom', screen.className, {
      storageReadAllowed,
      maxChars: MAX_SESSION_LABEL_CHARS,
    }).name || 'unknown';
  const label = sanitizeSingleLine(redactedName, MAX_SESSION_LABEL_CHARS, 'unknown');
  const screenKey = sanitizeSingleLine(
    formatScreenKey({ kind: screen.kind, className: redactedClass, name: redactedName }),
    MAX_SESSION_SCREEN_KEY_CHARS,
    'other:unknown:unknown',
  );
  return { screenKey, label };
}

/**
 * A library label as recorded: URL-like tokens templated (host + id-templated path, no query, fragment or userinfo)
 * and credentials masked like any other label, then SQL-shaped text replaced while Storage read is off.
 */
export function redactLibraryLabel(lib: string | undefined, storageReadAllowed: boolean): string {
  if (lib === undefined || lib === '') return APP_LIBRARY_LABEL;
  // Storage read is applied below, so the label's own SQL check does not turn it into a database placeholder.
  const urlRedacted = redactSpanName('custom', lib, {
    storageReadAllowed: true,
    maxChars: Number.MAX_SAFE_INTEGER,
  }).name;
  const cleaned = sanitizeSingleLine(urlRedacted, MAX_SESSION_LABEL_CHARS, APP_LIBRARY_LABEL);
  if (!storageReadAllowed && looksLikeRawSql(cleaned)) return LIBRARY_OVERFLOW_PLACEHOLDER;
  return cleaned;
}

export function resolveSpanAttribution(span: StoredSpan): VisitAttribution {
  if (span.visitAttribution === 'causal') return 'causal';
  if (span.thread === 'main') return 'main_thread';
  return 'during_visit';
}

export function resolveSpanConfidence(span: StoredSpan): BreakdownConfidence {
  return span.approximate || span.confidence !== 'measured' ? 'approximate' : 'measured';
}

export function computePerLinkSelfNs(spans: readonly StoredSpan[]): Map<StoredSpan, bigint> {
  const result = new Map<StoredSpan, bigint>();
  if (spans.length === 0) return result;

  const firstLink = spans[0]!.linkId;
  let singleLink = true;
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.linkId !== firstLink) {
      singleLink = false;
      break;
    }
  }

  if (singleLink) {
    const selfMap = computeSpanSelfTime(spans);
    for (const span of spans) {
      const parsedDur = parseMonoNs(span.durNs);
      result.set(span, selfMap.get(span.id) ?? parsedDur ?? 0n);
    }
    return result;
  }

  const byLink = new Map<number, StoredSpan[]>();
  for (const span of spans) {
    const group = byLink.get(span.linkId);
    if (group) group.push(span);
    else byLink.set(span.linkId, [span]);
  }
  for (const group of byLink.values()) {
    const selfMap = computeSpanSelfTime(group);
    for (const span of group) {
      const parsedDur = parseMonoNs(span.durNs);
      result.set(span, selfMap.get(span.id) ?? parsedDur ?? 0n);
    }
  }
  return result;
}

function mapSpanToBreakdownCategory(
  span: StoredSpan,
  attribution: VisitAttribution,
  packageName: string,
): BreakdownCategory {
  switch (span.kind) {
    case 'api':
      return 'api';
    case 'db':
      return 'db';
    case 'inflate':
      return 'inflate';
    case 'image':
      return 'image';
    default:
      if (isThirdPartyLibrary(span.lib, packageName)) return 'third_party_sdk';
      if (attribution === 'main_thread') {
        return 'main_thread';
      }
      return 'other';
  }
}

export function spanStartOffsetMs(
  span: StoredSpan,
  visit: ScreenVisitRecord,
  enterMono: bigint | null,
): number {
  const startNs = enterMono !== null ? parseMonoNs(span.startNs) : null;
  if (enterMono !== null && startNs !== null) {
    return nsToMs(startNs - enterMono);
  }
  return span.ts - visit.start;
}

/**
 * Builds `RecordedVisitRecord.breakdown` following the R1 attribution rule:
 * - `waitingMs` counts `causal` and `main_thread` spans on the waiting path.
 * - Off-path spans (after `readyCutoffMs` or when `readyCutoffMs === null`) and `during_visit` spans
 *   go to `parallelMs`.
 * - `confidence` is `'measured'` ONLY when every contributing span is `causal` and `measured`.
 */
export function buildVisitBreakdown(
  spans: readonly StoredSpan[],
  visit: ScreenVisitRecord,
  readyCutoffMs: number | null,
  packageName: string,
): VisitBreakdown {
  if (spans.length === 0) return {};

  const enterMono = parseMonoNs(visit.startMonoNs);
  const selfNsBySpan = computePerLinkSelfNs(spans);
  const accByCat = new Map<
    BreakdownCategory,
    { waitingMs: number; parallelMs: number; allMeasuredCausal: boolean }
  >();

  for (const span of spans) {
    const selfNs = selfNsBySpan.get(span) ?? 0n;
    const selfMs = clamp(nsToMs(selfNs), 0, MAX_SESSION_DURATION_MS);
    if (selfMs <= 0) continue;

    const attribution = resolveSpanAttribution(span);
    const confidence = resolveSpanConfidence(span);
    const category = mapSpanToBreakdownCategory(span, attribution, packageName);

    const { waitingMs: addWaiting, parallelMs: addParallel } = splitSpanSelfTimeByReadiness(
      {
        attribution,
        startOffsetMs: spanStartOffsetMs(span, visit, enterMono),
        durationMs: span.durationMs,
      },
      selfMs,
      readyCutoffMs,
    );

    if (addWaiting <= 0 && addParallel <= 0) continue;

    const isMeasuredCausal = attribution === 'causal' && confidence === 'measured';
    const existing = accByCat.get(category);
    if (!existing) {
      accByCat.set(category, {
        waitingMs: addWaiting,
        parallelMs: addParallel,
        allMeasuredCausal: isMeasuredCausal,
      });
    } else {
      existing.waitingMs += addWaiting;
      existing.parallelMs += addParallel;
      if (!isMeasuredCausal) existing.allMeasuredCausal = false;
    }
  }

  const out: VisitBreakdown = {};
  for (const [category, entry] of accByCat) {
    const waitingMs = round2(clamp(entry.waitingMs, 0, MAX_SESSION_DURATION_MS));
    const parallelMs = round2(clamp(entry.parallelMs, 0, MAX_SESSION_DURATION_MS));
    if (waitingMs === 0 && parallelMs === 0) continue;
    out[category] = {
      waitingMs,
      parallelMs,
      confidence: entry.allMeasuredCausal ? 'measured' : 'approximate',
    };
  }
  return out;
}

function simpleActivityName(activity: string): string {
  const slash = activity.lastIndexOf('/');
  const clean = slash >= 0 ? activity.slice(slash + 1) : activity;
  const dot = clean.lastIndexOf('.');
  return dot >= 0 ? clean.slice(dot + 1) : clean;
}

function matchesStartupScreen(screen: ScreenRef, activity: string | null): boolean {
  if (activity === null) return true;
  return (
    activity === screen.className ||
    activity === screen.name ||
    simpleActivityName(activity) === screen.name ||
    simpleActivityName(activity) === simpleActivityName(screen.className)
  );
}

function matchesScreenName(screen: ScreenRef | null, candidate: string | null | undefined): boolean {
  if (screen === null || candidate === null || candidate === undefined) return true;
  return candidate === screen.name || candidate === screen.className;
}

export function computeVisitTimeToReady(
  visit: ScreenVisitRecord,
  spans: readonly StoredSpan[],
  stalls: readonly StallSample[],
  inflates: readonly InflateSample[],
  frames: readonly FrameSample[],
  startups: readonly AppStartupRun[],
  breakdowns: readonly FrameBreakdownSample[] = [],
): { ms: number | null; confidence?: BreakdownConfidence } {
  // Screens exist only with the SDK linked, so their startup-derived readiness uses SDK startups alone (one source,
  // ADR 0006): an adb `Displayed` or `Fully drawn` line never sets a screen's time to ready.
  const sdkStartups = startups.filter((run) => run.source === 'sdk');
  const visitEnd = visit.end ?? visit.start;
  const visitDurationMs = Math.max(0, visitEnd - visit.start);

  let bestFullyDrawnMs: number | null = null;
  for (const run of sdkStartups) {
    if (run.fullyDrawnTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
    if (run.fullyDrawnTs < visit.start || run.fullyDrawnTs > visitEnd) continue;
    const ms = Math.max(0, run.fullyDrawnTs - visit.start);
    if (bestFullyDrawnMs === null || ms < bestFullyDrawnMs) bestFullyDrawnMs = ms;
  }
  if (bestFullyDrawnMs !== null) {
    return { ms: clampOffsetMs(bestFullyDrawnMs), confidence: 'measured' };
  }

  const enterMono = parseMonoNs(visit.startMonoNs);
  const intervals: { startMs: number; endMs: number }[] = [];

  for (const span of spans) {
    const attribution = resolveSpanAttribution(span);
    if (attribution === 'during_visit') continue;
    const rawStart = spanStartOffsetMs(span, visit, enterMono);
    const startMs = Math.max(0, rawStart);
    const endMs = Math.max(startMs, rawStart + Math.max(0, span.durationMs));
    intervals.push({ startMs, endMs });
  }
  for (const stall of stalls) {
    if (stall.debugger) continue;
    const startMs = Math.max(0, stall.ts - visit.start);
    intervals.push({ startMs, endMs: startMs + Math.max(0, stall.durationMs) });
  }
  for (const inflate of inflates) {
    const startMs = Math.max(0, inflate.ts - visit.start);
    intervals.push({ startMs, endMs: startMs + Math.max(0, inflate.maxMs) });
  }

  intervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let readyCursorMs: number | null = null;
  for (const interval of intervals) {
    const gate = (readyCursorMs ?? 0) + READY_HEURISTIC_QUIET_GAP_MS;
    if (interval.startMs > gate) break;
    const boundedEnd = Math.min(interval.endMs, READY_HEURISTIC_MAX_MS);
    if (readyCursorMs === null || boundedEnd > readyCursorMs) {
      readyCursorMs = boundedEnd;
    }
  }

  if (readyCursorMs === null) {
    let bestTtid: number | null = null;
    for (const run of sdkStartups) {
      if (run.displayedTs === null || !matchesStartupScreen(visit.screen, run.activity)) continue;
      if (run.displayedTs < visit.start || run.displayedTs > visitEnd) continue;
      const ms = Math.max(0, run.displayedTs - visit.start);
      if (bestTtid === null || ms < bestTtid) bestTtid = ms;
    }
    if (bestTtid !== null) readyCursorMs = Math.min(bestTtid, READY_HEURISTIC_MAX_MS);
  }

  if (readyCursorMs === null && breakdowns.length > 0) {
    let firstBreakdown: FrameBreakdownSample | null = null;
    for (const sample of breakdowns) {
      if (sample.frameCount <= 0 || !matchesScreenName(visit.screen, sample.screen)) continue;
      if (firstBreakdown === null || sample.ts < firstBreakdown.ts) firstBreakdown = sample;
    }
    if (firstBreakdown !== null) {
      readyCursorMs = Math.min(
        Math.max(firstBreakdown.ts - visit.start, firstBreakdown.p90TotalMs),
        READY_HEURISTIC_MAX_MS,
      );
    }
  }

  if (readyCursorMs === null && frames.length > 0) {
    let firstFrame: FrameSample | null = null;
    for (const sample of frames) {
      if (sample.frameCount <= 0) continue;
      if (firstFrame === null || sample.ts < firstFrame.ts) firstFrame = sample;
    }
    if (firstFrame !== null) {
      readyCursorMs = Math.min(
        Math.max(firstFrame.ts - visit.start, firstFrame.p90Ms),
        READY_HEURISTIC_MAX_MS,
      );
    }
  }

  if (readyCursorMs === null) return { ms: null };
  const finalMs = visitDurationMs > 0 ? Math.min(readyCursorMs, visitDurationMs) : readyCursorMs;
  return { ms: clampOffsetMs(finalMs), confidence: 'approximate' };
}

export function accumulateFrameSample(
  sample: FrameSample,
  acc: VisitFrames,
): { total: number; late: number; frozen: number } {
  const total = Math.max(0, Math.trunc(sample.frameCount));
  let rawFrozen = 0;
  for (const duration of sample.durationsMs) {
    if (Number.isFinite(duration) && duration >= FROZEN_FRAME_MS) rawFrozen += 1;
  }
  const late = Math.min(total, Math.max(0, Math.trunc(sample.jankCount), rawFrozen));
  const frozen = Math.min(rawFrozen, late);
  acc.total += total;
  acc.late += late;
  acc.frozen += frozen;
  return { total, late, frozen };
}

export function buildVisitRecord(params: {
  visit: ScreenVisitRecord;
  startedAt: number;
  screenKey: string;
  label: string;
  packageName: string;
  visitSpans: readonly StoredSpan[];
  frames: readonly FrameSample[];
  breakdowns?: readonly FrameBreakdownSample[];
  stalls: readonly StallSample[];
  inflates: readonly InflateSample[];
  startups: readonly AppStartupRun[];
}): { record: RecordedVisitRecord; readyMs: number | null; exitMs: number } {
  const {
    visit,
    startedAt,
    screenKey,
    label,
    packageName,
    visitSpans,
    frames,
    breakdowns = [],
    stalls,
    inflates,
    startups,
  } = params;
  const visitEnd = visit.end ?? visit.start;
  const aggregatedFrames: VisitFrames = { total: 0, late: 0, frozen: 0 };
  for (const sample of frames) accumulateFrameSample(sample, aggregatedFrames);

  let stallCount = 0;
  let stallBlockedMs = 0;
  for (const stall of stalls) {
    if (stall.debugger) continue;
    stallCount += 1;
    stallBlockedMs += Math.max(0, stall.durationMs);
  }

  const ready = computeVisitTimeToReady(visit, visitSpans, stalls, inflates, frames, startups, breakdowns);
  const breakdown = buildVisitBreakdown(visitSpans, visit, ready.ms, packageName);

  const enterMs = clampOffsetMs(visit.start - startedAt);
  const exitMs = Math.max(enterMs, clampOffsetMs(visitEnd - startedAt));
  const durationMs = clampOffsetMs(Math.max(0, visitEnd - visit.start));

  return {
    readyMs: ready.ms,
    exitMs,
    record: {
      type: 'visit',
      visitId: visit.id,
      screenKey,
      label,
      enterMs,
      exitMs,
      timeToReadyMs: ready.ms,
      ...(ready.confidence !== undefined ? { timeToReadyConfidence: ready.confidence } : {}),
      durationMs,
      ongoing: false,
      frames: aggregatedFrames,
      stalls: {
        count: stallCount,
        blockedMs: round2(clamp(stallBlockedMs, 0, 1e12)),
      },
      breakdown,
    },
  };
}

export function buildStartupRecord(run: AppStartupRun, startedAt: number): RecordedStartupRecord {
  const atMs = clamp(round2(run.ts - startedAt), -MAX_STARTUP_DURATION_MS, MAX_SESSION_DURATION_MS);
  const ttidMs =
    run.ttidMs !== null && Number.isFinite(run.ttidMs)
      ? round2(clamp(run.ttidMs, 0, MAX_STARTUP_DURATION_MS))
      : null;
  const ttfdMs =
    run.ttfdMs !== null && Number.isFinite(run.ttfdMs)
      ? round2(clamp(run.ttfdMs, 0, MAX_STARTUP_DURATION_MS))
      : null;

  const phases: AppStartupPhase[] = run.phases.slice(0, MAX_STARTUP_PHASES).map((phase) => ({
    kind: phase.kind,
    startMs: round2(clamp(phase.startMs, 0, MAX_STARTUP_DURATION_MS)),
    durationMs: round2(clamp(phase.durationMs, 0, MAX_STARTUP_DURATION_MS)),
  }));

  return {
    type: 'startup',
    atMs,
    launchType: run.type,
    ttidMs,
    ttfdMs,
    source: run.source,
    phases,
  };
}

export function buildBucketRecord(
  bucket: BucketAccumulator,
  bucketIntervalMs: number,
  screen: string | null,
): { atMs: number; record: RecordedBucketRecord } {
  const atMs = clampOffsetMs(bucket.index * bucketIntervalMs);
  const cpuMean = bucket.cpuCount > 0 ? round2(clamp(bucket.cpuSum / bucket.cpuCount, 0, 100)) : null;
  const cpuMaxRaw = bucket.cpuMax !== null ? round2(clamp(bucket.cpuMax, 0, 100)) : null;
  const cpuMax = cpuMean !== null && cpuMaxRaw !== null ? Math.max(cpuMean, cpuMaxRaw) : cpuMaxRaw;

  return {
    atMs,
    record: {
      type: 'bucket',
      atMs,
      frames: { ...bucket.frames },
      cpuPercent: { mean: cpuMean, max: cpuMax },
      memoryPssKbMax: bucket.memoryPssKbMax !== null ? round2(clamp(bucket.memoryPssKbMax, 0, 1e12)) : null,
      stallCount: bucket.stallCount,
      screen,
    },
  };
}
