/**
 * Pure App Startup aggregation and relationship helpers shared by the server, Profiler Startup panel,
 * and `get_app_startup`. Dependency-free (safe for browser bundle).
 */
import {
  FULLY_DRAWN_JOIN_MS,
  MAX_STARTUP_RUNS,
  type AppStartupClassificationSource,
  type AppStartupPhaseKind,
  type AppStartupRun,
  type AppStartupSource,
  type AppStartupType,
  type InflateSample,
  type StallSample,
} from '../wire.ts';
import { culpritFrame, culpritLabel } from './stalls.ts';

export const APP_STARTUP_TYPES: readonly AppStartupType[] = ['cold', 'warm', 'hot', 'unknown'];

export const APP_STARTUP_PHASE_LABELS: Readonly<Record<AppStartupPhaseKind, string>> = {
  process_init: 'Process init',
  content_providers: 'ContentProviders / AppStartup',
  application_on_create: 'Application.onCreate',
  providers_and_app: 'Providers + Application.onCreate',
  activity_launch: 'Activity launch',
  activity_on_create: 'Activity.onCreate',
  first_frame: 'First frame (TTID)',
  to_fully_drawn: 'Async load → Fully drawn (TTFD)',
};

/**
 * Tolerance for matching `am start -W` `TotalTime`/`ThisTime` to logcat `Displayed` ms.
 * Both come from the same `ActivityMetricsLogger` integer millisecond fields.
 */
export const AM_DURATION_TOLERANCE_MS = 2;

/**
 * Tight tolerance for matching a `Fully drawn` line's implied origin (`fullyDrawnTs - fullyDrawnLogMs`)
 * to an ADB `Displayed` row's origin (`displayedTs - (totalMs ?? displayedMs)`): logcat `-v epoch` has
 * 1 ms precision and both durations derive from the same `ActivityMetricsLogger` start timestamp.
 */
export const FULLY_DRAWN_ORIGIN_TOLERANCE_MS = 50;

const CLASSIFICATION_RANK: Readonly<Record<AppStartupClassificationSource, number>> = {
  unknown: 0,
  process_start: 1,
  sdk_lifecycle: 2,
  am_start: 3,
  application_start_info: 4,
};

export interface StartupStallSummary {
  count: number;
  totalMs: number;
  worstMs: number;
  topCulprit: string | null;
}

export interface StartupInflateSummary {
  /** Number of overlapping non-nested slowest-inflation samples with positive intersection inside `[startTs, endTs]`. */
  sampleCount: number;
  /** Sum of overlapping interval intersections (`[ts, ts + maxMs] ∩ [startTs, endTs]`) in ms. */
  confirmedMs: number;
  /** Slowest single overlapping inflation's full duration (`maxMs`). */
  maxMs: number;
  slowestLayout: string | null;
  /** Total inflations across the overlapping SDK flush windows (may include inflations outside startup). */
  windowCount: number;
  /** Total inflation ms across the overlapping SDK flush windows (may include inflations outside startup). */
  windowTotalMs: number;
}

export interface AppStartupEnrichedRun {
  /** Primary run (for a read-time linked cold launch, the SDK run carrying phases/milestones; otherwise the sole run). */
  run: AppStartupRun;
  /** Linked ADB cold run (with any associated `am start -W` / `Fully drawn` already applied) when an exact 1:1 cold pair matched. */
  linkedAdbRun: AppStartupRun | null;
  /** True when `linkedAdbRun !== null` (exact 1:1 read-time cold link between ADB and SDK). */
  linked: boolean;
  /** Start of the analysis window (laptop clock). */
  startTs: number;
  /** End of the analysis window (laptop clock): covers TTFD, TTID, and observed SDK phases/milestones. */
  endTs: number;
  stalls: StartupStallSummary;
  inflates: StartupInflateSummary;
}

export interface StartupTypeSummary {
  type: AppStartupType;
  count: number;
  latestTtidMs: number | null;
  minTtidMs: number | null;
  medianTtidMs: number | null;
  maxTtidMs: number | null;
  latestTtfdMs: number | null;
  medianTtfdMs: number | null;
}

export type StartupSourceSummary = Record<AppStartupType, StartupTypeSummary>;

export interface AppStartupSummary {
  /** Enriched runs in the requested range, newest first (each linked cold pair and AM/Fully drawn launch counts once). */
  runs: AppStartupEnrichedRun[];
  /** Per-source comparison stats so ADB system timings and SDK in-app timings are never mixed in one median. */
  bySource: Record<AppStartupSource, StartupSourceSummary>;
  latest: AppStartupEnrichedRun | null;
}

export interface ResolvedAmAssociations {
  /** Effective rows after 1:1 AM ↔ Displayed association (associated AM rows folded into their Displayed row). */
  effectiveRuns: AppStartupRun[];
  /** Map from raw AM row id -> associated Displayed row id (used to suppress duplicate timeline markers). */
  associatedAmToDisplayed: ReadonlyMap<number, number>;
  /** Map from Displayed row id -> effective row (with attached `amStart` and upgraded classification). */
  effectiveById: ReadonlyMap<number, AppStartupRun>;
}

export interface ResolvedAdbAssociations extends ResolvedAmAssociations {
  /** Map from raw Fully drawn row id -> associated Displayed row id (used to suppress duplicate TTFD markers). */
  associatedFullyDrawnToDisplayed: ReadonlyMap<number, number>;
}

function amDurationsMatch(
  thisTimeMs: number | null,
  totalTimeMs: number | null,
  displayedMs: number,
  displayedTotalMs: number | null,
): boolean {
  if (totalTimeMs === null) return false;
  const expectedTotal = displayedTotalMs ?? displayedMs;
  if (Math.abs(totalTimeMs - expectedTotal) > AM_DURATION_TOLERANCE_MS) return false;
  if (thisTimeMs !== null && Math.abs(thisTimeMs - displayedMs) > AM_DURATION_TOLERANCE_MS) return false;
  return true;
}

function mergeClassification(
  baseType: AppStartupType,
  baseSource: AppStartupClassificationSource,
  candidateType: AppStartupType,
  candidateSource: AppStartupClassificationSource,
): { type: AppStartupType; classificationSource: AppStartupClassificationSource } {
  if (candidateType === 'unknown') return { type: baseType, classificationSource: baseSource };
  if (baseType === 'unknown' || CLASSIFICATION_RANK[candidateSource] >= CLASSIFICATION_RANK[baseSource]) {
    return { type: candidateType, classificationSource: candidateSource };
  }
  return { type: baseType, classificationSource: baseSource };
}

/**
 * Pure, order-independent ADB read-time association over ALL retained raw rows:
 *
 * 1. **AM ↔ Displayed**: associates a raw `am start -W` row (`amStart !== null && displayedMs === null && amWindow != null`)
 *    with a raw `Displayed` row (`displayedMs !== null && amStart === null`) ONLY when:
 *    - exactly one `Displayed` row of the exact normalized component falls inside `[amWindow.before, amWindow.after]`,
 *    - `TotalTime` (and `ThisTime` when present) matches `Displayed` within `<= 2 ms`, and
 *    - no other AM row also uniquely targets that same `Displayed` row (1:1).
 *
 * 2. **Fully drawn ↔ Displayed**: associates a raw `Fully drawn` row (`fullyDrawnLogMs !== null && displayedMs === null && amStart === null`)
 *    with a raw `Displayed` row (`displayedMs !== null && fullyDrawnLogMs === null`) ONLY when:
 *    - exactly one `Displayed` row of the exact normalized component has `fullyDrawnTs` in `[displayedTs - 50 ms, displayedTs + 60_000 ms]`
 *      and `|displayed.ts - (fullyDrawnTs - fullyDrawnLogMs)| <= 50 ms`, and
 *    - no other `Fully drawn` row also uniquely targets that same `Displayed` row (1:1).
 *    When there is no unique candidate, the `Fully drawn` row stays as a standalone ADB TTFD run.
 */
export function resolveAdbAssociations(allRuns: readonly AppStartupRun[]): ResolvedAdbAssociations {
  const amRows = allRuns.filter(
    (run) =>
      run.source === 'adb' &&
      run.amStart !== null &&
      run.displayedMs === null &&
      run.amWindow !== undefined &&
      run.amWindow !== null &&
      run.activity !== null,
  );
  const fullyDrawnRows = allRuns.filter(
    (run) =>
      run.source === 'adb' &&
      run.fullyDrawnLogMs !== null &&
      run.fullyDrawnTs !== null &&
      run.displayedMs === null &&
      run.amStart === null &&
      run.activity !== null,
  );
  const displayedRows = allRuns.filter(
    (run) =>
      run.source === 'adb' && run.displayedMs !== null && run.displayedTs !== null && run.activity !== null,
  );

  // 1. AM ↔ Displayed (only Displayed rows without pre-attached amStart).
  const amTargetDisplayed = displayedRows.filter((run) => run.amStart === null);
  const amProposalsByDisplayedId = new Map<number, AppStartupRun[]>();
  for (const am of amRows) {
    const { before, after } = am.amWindow!;
    const inWindow = amTargetDisplayed.filter(
      (d) => d.activity === am.activity && d.displayedTs! >= before && d.displayedTs! <= after,
    );
    if (inWindow.length !== 1) continue;
    const target = inWindow[0]!;
    if (
      !amDurationsMatch(
        am.amStart!.thisTimeMs,
        am.amStart!.totalTimeMs,
        target.displayedMs!,
        target.displayedTotalMs,
      )
    ) {
      continue;
    }
    const list = amProposalsByDisplayedId.get(target.id);
    if (list) list.push(am);
    else amProposalsByDisplayedId.set(target.id, [am]);
  }

  const associatedAmByDisplayedId = new Map<number, AppStartupRun>();
  const associatedAmToDisplayed = new Map<number, number>();
  for (const [displayedId, proposers] of amProposalsByDisplayedId) {
    if (proposers.length !== 1) continue;
    const am = proposers[0]!;
    associatedAmByDisplayedId.set(displayedId, am);
    associatedAmToDisplayed.set(am.id, displayedId);
  }

  // 2. Fully drawn ↔ Displayed (only Displayed rows without pre-attached fullyDrawnLogMs).
  const fdTargetDisplayed = displayedRows.filter((run) => run.fullyDrawnLogMs === null);
  const fdProposalsByDisplayedId = new Map<number, AppStartupRun[]>();
  for (const fd of fullyDrawnRows) {
    const fdTs = fd.fullyDrawnTs!;
    const fdMs = fd.fullyDrawnLogMs!;
    const impliedOrigin = fdTs - fdMs;
    const candidates = fdTargetDisplayed.filter(
      (d) =>
        d.activity === fd.activity &&
        fdTs >= d.displayedTs! - FULLY_DRAWN_ORIGIN_TOLERANCE_MS &&
        fdTs - d.displayedTs! <= FULLY_DRAWN_JOIN_MS &&
        Math.abs(d.ts - impliedOrigin) <= FULLY_DRAWN_ORIGIN_TOLERANCE_MS,
    );
    if (candidates.length !== 1) continue;
    const target = candidates[0]!;
    const list = fdProposalsByDisplayedId.get(target.id);
    if (list) list.push(fd);
    else fdProposalsByDisplayedId.set(target.id, [fd]);
  }

  const associatedFdByDisplayedId = new Map<number, AppStartupRun>();
  const associatedFullyDrawnToDisplayed = new Map<number, number>();
  for (const [displayedId, proposers] of fdProposalsByDisplayedId) {
    if (proposers.length !== 1) continue;
    const fd = proposers[0]!;
    associatedFdByDisplayedId.set(displayedId, fd);
    associatedFullyDrawnToDisplayed.set(fd.id, displayedId);
  }

  const effectiveRuns: AppStartupRun[] = [];
  const effectiveById = new Map<number, AppStartupRun>();
  for (const run of allRuns) {
    if (associatedAmToDisplayed.has(run.id) || associatedFullyDrawnToDisplayed.has(run.id)) continue;
    const am = associatedAmByDisplayedId.get(run.id);
    const fd = associatedFdByDisplayedId.get(run.id);
    if (am || fd) {
      const classification = am
        ? mergeClassification(run.type, run.classificationSource, am.type, am.classificationSource)
        : { type: run.type, classificationSource: run.classificationSource };
      const combined: AppStartupRun = {
        ...run,
        type: classification.type,
        classificationSource: classification.classificationSource,
        amStart: am?.amStart ? { ...am.amStart } : run.amStart,
        fullyDrawnTs: fd ? fd.fullyDrawnTs : run.fullyDrawnTs,
        fullyDrawnLogMs: fd ? fd.fullyDrawnLogMs : run.fullyDrawnLogMs,
        ttfdMs: fd ? fd.fullyDrawnLogMs : run.ttfdMs,
      };
      effectiveRuns.push(combined);
      effectiveById.set(combined.id, combined);
    } else {
      effectiveRuns.push(run);
      effectiveById.set(run.id, run);
    }
  }

  return {
    effectiveRuns,
    associatedAmToDisplayed,
    associatedFullyDrawnToDisplayed,
    effectiveById,
  };
}

/** Alias preserving the AM-only return shape while resolving all ADB read-time associations. */
export function resolveAmAssociations(allRuns: readonly AppStartupRun[]): ResolvedAmAssociations {
  return resolveAdbAssociations(allRuns);
}

/**
 * Enforces the `MAX_STARTUP_RUNS` cap while evicting any associated ADB unit (Displayed + its associated
 * AM and/or Fully drawn partner) together as one unit so eviction never splits a pair or orphans a partner.
 */
export function capAppStartupRuns(
  runs: readonly AppStartupRun[],
  maxRuns = MAX_STARTUP_RUNS,
): { kept: AppStartupRun[]; evicted: AppStartupRun[] } {
  if (runs.length <= maxRuns) return { kept: [...runs], evicted: [] };

  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed } = resolveAdbAssociations(runs);
  const unitByRoot = new Map<number, Set<number>>();
  const rootByMember = new Map<number, number>();
  const linkPartner = (partnerId: number, displayedId: number) => {
    let unit = unitByRoot.get(displayedId);
    if (!unit) {
      unit = new Set<number>([displayedId]);
      unitByRoot.set(displayedId, unit);
      rootByMember.set(displayedId, displayedId);
    }
    unit.add(partnerId);
    rootByMember.set(partnerId, displayedId);
  };
  for (const [amId, displayedId] of associatedAmToDisplayed) linkPartner(amId, displayedId);
  for (const [fdId, displayedId] of associatedFullyDrawnToDisplayed) linkPartner(fdId, displayedId);

  const kept = [...runs];
  const evicted: AppStartupRun[] = [];
  while (kept.length > maxRuns) {
    const victim = kept[0]!;
    const root = rootByMember.get(victim.id);
    const unitIds =
      root !== undefined ? (unitByRoot.get(root) ?? new Set([victim.id])) : new Set([victim.id]);
    for (let i = 0; i < kept.length;) {
      const candidate = kept[i]!;
      if (unitIds.has(candidate.id)) {
        evicted.push(candidate);
        kept.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }
  return { kept, evicted };
}

/**
 * End timestamp (laptop clock) of a startup run, covering TTFD if reported, else TTID, and any observed SDK
 * phase/milestone endpoints so SDK runs with `ttidMs: null` still bound overlapping stalls and inflations.
 */
export function startupEndTs(run: AppStartupRun): number {
  let end = run.ts;
  if (run.displayedTs !== null) end = Math.max(end, run.displayedTs);
  if (run.fullyDrawnTs !== null) end = Math.max(end, run.fullyDrawnTs);
  const duration = run.ttfdMs ?? run.ttidMs ?? 0;
  end = Math.max(end, run.ts + Math.max(0, duration));
  for (const phase of run.phases) {
    end = Math.max(end, run.ts + Math.max(0, phase.startMs + phase.durationMs));
  }
  for (const milestone of run.milestones) {
    end = Math.max(end, run.ts + Math.max(0, milestone.offsetMs));
  }
  return end;
}

/** Reference timestamp used to filter and sort a run against a `[fromTs, toTs]` range. */
export function startupReferenceTs(run: AppStartupRun): number {
  return run.displayedTs ?? run.fullyDrawnTs ?? run.ts;
}

function isInRange(ts: number, fromTs: number, toTs: number): boolean {
  return ts >= fromTs && ts <= toTs;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const lo = sorted[mid - 1] ?? 0;
  const hi = sorted[mid] ?? 0;
  return (lo + hi) / 2;
}

/** Stalls overlapping `[startTs, endTs]`, excluding debugger-attached pauses. */
export function stallsDuringStartup(
  stalls: readonly StallSample[],
  startTs: number,
  endTs: number,
): StartupStallSummary {
  let count = 0;
  let totalMs = 0;
  let worstMs = 0;
  let worstStall: StallSample | null = null;
  for (const stall of stalls) {
    if (stall.debugger) continue;
    const stallEnd = stall.ts + stall.durationMs;
    if (stallEnd < startTs || stall.ts > endTs) continue;
    count += 1;
    totalMs += stall.durationMs;
    if (stall.durationMs > worstMs) {
      worstMs = stall.durationMs;
      worstStall = stall;
    }
  }
  const culprit = worstStall ? culpritFrame(worstStall.frames) : null;
  return {
    count,
    totalMs,
    worstMs,
    topCulprit: culprit ? culpritLabel(culprit) : null,
  };
}

/**
 * Non-nested XML layout inflations whose slowest sample (`ts .. ts + maxMs`) overlaps `[startTs, endTs]`.
 * Each `InflateSample` is an SDK flush-window aggregate; only its slowest inflation is known to overlap,
 * so `sampleCount`/`confirmedMs` report the confirmed overlapping samples while `windowCount`/`windowTotalMs`
 * preserve the broader coalesced flush-window totals explicitly.
 */
export function inflatesDuringStartup(
  inflates: readonly InflateSample[],
  startTs: number,
  endTs: number,
): StartupInflateSummary {
  let sampleCount = 0;
  let confirmedMs = 0;
  let windowCount = 0;
  let windowTotalMs = 0;
  let maxMs = 0;
  let slowestLayout: string | null = null;
  for (const inflate of inflates) {
    if (inflate.nested) continue;
    const inflateEnd = inflate.ts + inflate.maxMs;
    const overlapMs = Math.min(inflateEnd, endTs) - Math.max(inflate.ts, startTs);
    if (overlapMs <= 0) continue;
    sampleCount += 1;
    confirmedMs += overlapMs;
    windowCount += inflate.count;
    windowTotalMs += inflate.totalMs;
    if (inflate.maxMs > maxMs) {
      maxMs = inflate.maxMs;
      slowestLayout = inflate.layout ?? inflate.label;
    }
  }
  return { sampleCount, confirmedMs, maxMs, slowestLayout, windowCount, windowTotalMs };
}

function summarizeTypeForSource(
  source: AppStartupSource,
  type: AppStartupType,
  runs: readonly AppStartupRun[],
): StartupTypeSummary {
  const matching = runs.filter((run) => run.source === source && run.type === type);
  const ttids = matching.map((run) => run.ttidMs).filter((v): v is number => v !== null);
  const ttfds = matching.map((run) => run.ttfdMs).filter((v): v is number => v !== null);
  return {
    type,
    count: matching.length,
    latestTtidMs: ttids[0] ?? null,
    minTtidMs: ttids.length === 0 ? null : Math.min(...ttids),
    medianTtidMs: median(ttids),
    maxTtidMs: ttids.length === 0 ? null : Math.max(...ttids),
    latestTtfdMs: ttfds[0] ?? null,
    medianTtfdMs: median(ttfds),
  };
}

function summarizeSource(source: AppStartupSource, runs: readonly AppStartupRun[]): StartupSourceSummary {
  return {
    cold: summarizeTypeForSource(source, 'cold', runs),
    warm: summarizeTypeForSource(source, 'warm', runs),
    hot: summarizeTypeForSource(source, 'hot', runs),
    unknown: summarizeTypeForSource(source, 'unknown', runs),
  };
}

function coldTokenKey(run: AppStartupRun): string | null {
  if (run.type !== 'cold' || run.pid === null) return null;
  if (run.processStartTicks === undefined || run.processStartTicks === null) return null;
  return `${run.pid}:${run.processStartTicks}`;
}

/**
 * Pure read-time relationship resolution and aggregation over ALL retained startup rows:
 * 1. Resolves AM ↔ Displayed and Fully drawn ↔ Displayed 1:1 associations over all retained rows first (order-independent).
 * 2. Resolves exact 1:1 ADB ↔ SDK cold links over all effective rows by `(pid, processStartTicks)`
 *    BEFORE applying `[fromTs, toTs]` so narrowing a time range can never manufacture a link or association.
 * 3. Applies `[fromTs, toTs]`: a linked entry is included in `runs` whenever EITHER its SDK or ADB side falls
 *    in `[fromTs, toTs]`, while each source's stats (`bySource.adb`, `bySource.sdk`) count only its own in-range rows.
 */
export function summarizeAppStartups(
  runs: readonly AppStartupRun[],
  stalls: readonly StallSample[] = [],
  inflates: readonly InflateSample[] = [],
  fromTs = -Infinity,
  toTs = Infinity,
): AppStartupSummary {
  // 1. Resolve AM ↔ Displayed and Fully drawn ↔ Displayed over ALL retained rows (before any time-range filter).
  const { effectiveRuns } = resolveAdbAssociations(runs);

  // 2. Resolve exact 1:1 cold links over ALL effective rows (before any time-range filter).
  const byToken = new Map<string, { adb: AppStartupRun[]; sdk: AppStartupRun[] }>();
  for (const run of effectiveRuns) {
    const key = coldTokenKey(run);
    if (key === null) continue;
    let bucket = byToken.get(key);
    if (!bucket) {
      bucket = { adb: [], sdk: [] };
      byToken.set(key, bucket);
    }
    if (run.source === 'adb') bucket.adb.push(run);
    else bucket.sdk.push(run);
  }

  const linkedAdbBySdkId = new Map<number, AppStartupRun>();
  const consumedAdbIds = new Set<number>();
  for (const bucket of byToken.values()) {
    if (bucket.adb.length === 1 && bucket.sdk.length === 1) {
      const adb = bucket.adb[0]!;
      const sdk = bucket.sdk[0]!;
      linkedAdbBySdkId.set(sdk.id, adb);
      consumedAdbIds.add(adb.id);
    }
  }

  // 3. Apply `[fromTs, toTs]`: include a linked entry if either side contributes to the interval.
  const enriched: AppStartupEnrichedRun[] = [];
  for (const run of effectiveRuns) {
    if (consumedAdbIds.has(run.id)) continue;
    const linkedAdbRun = linkedAdbBySdkId.get(run.id) ?? null;
    const primaryInRange = isInRange(startupReferenceTs(run), fromTs, toTs);
    const linkedAdbInRange =
      linkedAdbRun !== null && isInRange(startupReferenceTs(linkedAdbRun), fromTs, toTs);
    if (!primaryInRange && !linkedAdbInRange) continue;
    const startTs = linkedAdbRun ? Math.min(linkedAdbRun.ts, run.ts) : run.ts;
    const endTs = linkedAdbRun ? Math.max(startupEndTs(linkedAdbRun), startupEndTs(run)) : startupEndTs(run);
    enriched.push({
      run,
      linkedAdbRun,
      linked: linkedAdbRun !== null,
      startTs,
      endTs,
      stalls: stallsDuringStartup(stalls, startTs, endTs),
      inflates: inflatesDuringStartup(inflates, startTs, endTs),
    });
  }

  enriched.sort((a, b) => {
    const aRef = a.linkedAdbRun
      ? Math.max(startupReferenceTs(a.linkedAdbRun), startupReferenceTs(a.run))
      : startupReferenceTs(a.run);
    const bRef = b.linkedAdbRun
      ? Math.max(startupReferenceTs(b.linkedAdbRun), startupReferenceTs(b.run))
      : startupReferenceTs(b.run);
    if (bRef !== aRef) return bRef - aRef;
    const aMaxId = Math.max(a.run.id, a.linkedAdbRun?.id ?? 0);
    const bMaxId = Math.max(b.run.id, b.linkedAdbRun?.id ?? 0);
    return bMaxId - aMaxId;
  });

  const statsRuns = effectiveRuns
    .filter((run) => isInRange(startupReferenceTs(run), fromTs, toTs))
    .sort((a, b) => startupReferenceTs(b) - startupReferenceTs(a) || b.id - a.id);

  return {
    runs: enriched,
    bySource: {
      adb: summarizeSource('adb', statsRuns),
      sdk: summarizeSource('sdk', statsRuns),
    },
    latest: enriched[0] ?? null,
  };
}
