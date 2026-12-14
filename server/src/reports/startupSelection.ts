import type { AppStartupRun } from '@lionscope/protocol';
import { resolveAdbAssociations } from '@lionscope/protocol/insights';
import { SAME_LAUNCH_TOLERANCE_MS } from '@lionscope/protocol/reports';

/**
 * Host/device latency allowed after an untimed `am start -W` (only `WaitTime`): the launch lies between the command
 * start and `WaitTime` later, shifted by the time the command took to reach the device.
 */
export const UNTIMED_AM_WINDOW_SLACK_MS = 1_000;

/**
 * Slack (ms) on both sides of an `am start -W` window when the device clock was not calibrated to milliseconds: the
 * window then comes from the shell reply alone, and logcat timestamps may be off by up to a second.
 */
export const UNRELIABLE_CLOCK_WINDOW_SLACK_MS = 1_000;

/**
 * Whether a startup run is worth recording: it has a TTID or TTFD, or it is a confirmed `am start -W` launch
 * (known launch state) that reported no timing, which still counts as one launch with no times.
 */
export function isRecordableStartup(run: AppStartupRun): boolean {
  if (run.ttidMs !== null || run.ttfdMs !== null) return true;
  return run.source === 'adb' && run.amStart !== null && run.type !== 'unknown';
}

interface Window {
  before: number;
  after: number;
}

/**
 * The ADB rows of one launch, as far as capture-time identity tells: a logcat `Displayed` row with the `am start`
 * and `Fully drawn` rows of the same launch, or a lone `am start` command, or a lone `Fully drawn` row.
 */
interface LaunchUnit {
  /** Raw rows of the launch. */
  rows: AppStartupRun[];
  /** The row written when no SDK run reports the launch. */
  representative: AppStartupRun;
  /** The `am start -W` row, whose command window bounds the launch. */
  am: AppStartupRun | null;
  /** The (effective) `Displayed` row. */
  displayed: AppStartupRun | null;
}

function isAmRow(run: AppStartupRun): boolean {
  return run.source === 'adb' && run.amStart !== null && run.displayedMs === null;
}

/** The host-clock interval an `am start -W` command covered: its launch happened inside it, and no other did. */
function amCommandWindow(am: AppStartupRun): Window {
  if (am.amWindow) return am.amWindow;
  if (am.displayedTs !== null) {
    // Timed but without a calibrated clock: `ts` is the reply minus TotalTime, `displayedTs` the reply.
    return {
      before: am.ts - UNRELIABLE_CLOCK_WINDOW_SLACK_MS,
      after: am.displayedTs + UNRELIABLE_CLOCK_WINDOW_SLACK_MS,
    };
  }
  return { before: am.ts, after: am.ts + (am.amStart?.waitTimeMs ?? 0) + UNTIMED_AM_WINDOW_SLACK_MS };
}

/** A launch (start to first frame) that lies inside a command window. */
function liesWithin(window: Window, run: AppStartupRun): boolean {
  const end = run.displayedTs ?? run.fullyDrawnTs ?? run.ts;
  return run.ts >= window.before - SAME_LAUNCH_TOLERANCE_MS && end <= window.after + SAME_LAUNCH_TOLERANCE_MS;
}

function launchInterval(run: AppStartupRun): Window {
  const end = run.displayedTs ?? run.fullyDrawnTs ?? run.ts + (run.ttidMs ?? run.ttfdMs ?? 0);
  return { before: run.ts, after: Math.max(run.ts, end) };
}

function overlapMs(a: Window, b: Window): number {
  return Math.min(a.after, b.after) - Math.max(a.before, b.before);
}

function typesCompatible(a: AppStartupRun['type'], b: AppStartupRun['type']): boolean {
  return a === b || a === 'unknown' || b === 'unknown';
}

function coldToken(run: AppStartupRun): string | null {
  if (run.type !== 'cold' || run.pid === null) return null;
  if (run.processStartTicks === undefined || run.processStartTicks === null) return null;
  return `${run.pid}:${run.processStartTicks}`;
}

/** Keeps only one-to-one pairs from candidate lists (an item claimed twice, or claiming twice, stays unpaired). */
function uniquePairs<A, B>(candidates: ReadonlyMap<A, readonly B[]>): Map<A, B> {
  const claims = new Map<B, number>();
  for (const list of candidates.values()) {
    for (const b of list) claims.set(b, (claims.get(b) ?? 0) + 1);
  }
  const pairs = new Map<A, B>();
  for (const [a, list] of candidates) {
    if (list.length === 1 && claims.get(list[0]!) === 1) pairs.set(a, list[0]!);
  }
  return pairs;
}

/**
 * Groups raw ADB rows into launch units: `am start` and `Fully drawn` rows the live Profiler associates with a
 * `Displayed` row (`resolveAdbAssociations`), then an `am start` row whose command window holds exactly one
 * `Displayed` row that no other command claims (same activity preferred). This also covers a device clock without
 * millisecond calibration and an `am start` TotalTime a few ms off the `Displayed` line.
 */
function buildLaunchUnits(adbRuns: readonly AppStartupRun[]): LaunchUnit[] {
  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } =
    resolveAdbAssociations(adbRuns);
  const byId = new Map(adbRuns.map((run) => [run.id, run]));
  const displayedUnits = new Map<number, LaunchUnit>();
  for (const run of adbRuns) {
    if (run.displayedMs === null) continue;
    const effective = effectiveById.get(run.id) ?? run;
    displayedUnits.set(run.id, { rows: [run], representative: effective, am: null, displayed: effective });
  }
  for (const [amId, displayedId] of associatedAmToDisplayed) {
    const unit = displayedUnits.get(displayedId);
    const am = byId.get(amId);
    if (unit && am) {
      unit.rows.push(am);
      unit.am = am;
    }
  }
  for (const [fdId, displayedId] of associatedFullyDrawnToDisplayed) {
    const unit = displayedUnits.get(displayedId);
    const fd = byId.get(fdId);
    if (unit && fd) unit.rows.push(fd);
  }

  const looseAm = adbRuns.filter((run) => isAmRow(run) && !associatedAmToDisplayed.has(run.id));
  const candidates = new Map<AppStartupRun, LaunchUnit[]>();
  for (const am of looseAm) {
    const window = amCommandWindow(am);
    const inWindow = [...displayedUnits.values()].filter(
      (unit) => unit.am === null && liesWithin(window, unit.displayed!),
    );
    const sameActivity = inWindow.filter(
      (unit) => am.activity !== null && unit.displayed!.activity === am.activity,
    );
    candidates.set(am, sameActivity.length > 0 ? sameActivity : inWindow);
  }
  const attached = uniquePairs(candidates);
  for (const [am, unit] of attached) {
    unit.rows.push(am);
    unit.am = am;
    if (unit.representative.type === 'unknown' && am.type !== 'unknown') {
      unit.representative = { ...unit.representative, type: am.type, classificationSource: 'am_start' };
      unit.displayed = unit.representative;
    }
  }

  const units = [...displayedUnits.values()];
  for (const am of looseAm) {
    if (!attached.has(am)) units.push({ rows: [am], representative: am, am, displayed: null });
  }
  for (const run of adbRuns) {
    const isLooseFullyDrawn =
      run.displayedMs === null && !isAmRow(run) && !associatedFullyDrawnToDisplayed.has(run.id);
    if (isLooseFullyDrawn) units.push({ rows: [run], representative: run, am: null, displayed: null });
  }
  return units;
}

/**
 * Links launch units to SDK runs one-to-one, strongest identity first, and never by timing alone when a command
 * window is known:
 *
 * 1. the cold process token (`pid` + kernel start ticks) of a `Displayed` row and an SDK run;
 * 2. the SDK launch inside a unit's `am start -W` command window; a unit whose window holds no free SDK launch is
 *    a launch the SDK did not report (an SDK launch outside the window never absorbs it);
 * 3. for a unit without a command window (a `Displayed` or `Fully drawn` row from logcat, on the same clock as the
 *    SDK), the SDK launch it overlaps most, with a compatible launch type.
 */
function linkUnitsToSdk(units: readonly LaunchUnit[], sdkRuns: readonly AppStartupRun[]): Set<LaunchUnit> {
  const linkedUnits = new Set<LaunchUnit>();
  const linkedSdk = new Set<number>();
  const link = (unit: LaunchUnit, sdk: AppStartupRun): void => {
    linkedUnits.add(unit);
    linkedSdk.add(sdk.id);
  };

  const tokenCandidates = new Map<LaunchUnit, AppStartupRun[]>();
  for (const unit of units) {
    const token = unit.displayed ? coldToken(unit.displayed) : null;
    if (token !== null)
      tokenCandidates.set(
        unit,
        sdkRuns.filter((sdk) => coldToken(sdk) === token),
      );
  }
  for (const [unit, sdk] of uniquePairs(tokenCandidates)) link(unit, sdk);

  const unitIntervalOf = (unit: LaunchUnit): Window => launchInterval(unit.displayed ?? unit.representative);
  const byOverlapThenStart =
    (unit: LaunchUnit) =>
    (a: AppStartupRun, b: AppStartupRun): number =>
      overlapMs(launchInterval(b), unitIntervalOf(unit)) -
        overlapMs(launchInterval(a), unitIntervalOf(unit)) ||
      a.ts - b.ts ||
      a.id - b.id;

  for (const unit of units) {
    if (linkedUnits.has(unit) || unit.am === null) continue;
    const window = amCommandWindow(unit.am);
    const inWindow = sdkRuns
      .filter((sdk) => !linkedSdk.has(sdk.id) && liesWithin(window, sdk))
      .sort(byOverlapThenStart(unit));
    if (inWindow.length > 0) link(unit, inWindow[0]!);
  }

  const overlapPairs: { unit: LaunchUnit; sdk: AppStartupRun; compatible: boolean; overlap: number }[] = [];
  for (const unit of units) {
    if (linkedUnits.has(unit) || unit.am !== null) continue;
    const interval = unitIntervalOf(unit);
    for (const sdk of sdkRuns) {
      if (linkedSdk.has(sdk.id)) continue;
      const overlap = overlapMs(interval, launchInterval(sdk));
      const compatible = typesCompatible(unit.representative.type, sdk.type);
      if (overlap < -SAME_LAUNCH_TOLERANCE_MS || (!compatible && overlap <= 0)) continue;
      overlapPairs.push({ unit, sdk, compatible, overlap });
    }
  }
  overlapPairs.sort(
    (a, b) => Number(b.compatible) - Number(a.compatible) || b.overlap - a.overlap || a.sdk.ts - b.sdk.ts,
  );
  for (const { unit, sdk } of overlapPairs) {
    if (!linkedUnits.has(unit) && !linkedSdk.has(sdk.id)) link(unit, sdk);
  }
  return linkedUnits;
}

export interface AdbStartupSelection {
  /** Effective ADB runs to write, one per launch that no SDK run reported. */
  toWrite: AppStartupRun[];
  /** Raw ADB run ids that another row stands for. */
  suppressedIds: Set<number>;
}

/**
 * Decides which ADB startup runs to write once the SDK has had every chance to report the same launches, so a
 * recorded session holds exactly one row per launch and the SDK row whenever there is one. Uses only capture-time
 * identity (`buildLaunchUnits`, `linkUnitsToSdk`), never the timing heuristics analysis applies to old files: a
 * launch unit the SDK reported is dropped whole, and each other unit writes one row (`Displayed` over `am start`).
 */
export function selectAdbStartupsToWrite(
  adbRuns: readonly AppStartupRun[],
  sdkRuns: readonly AppStartupRun[],
): AdbStartupSelection {
  const units = buildLaunchUnits(adbRuns);
  const linked = linkUnitsToSdk(units, sdkRuns);
  const suppressedIds = new Set<number>();
  const toWrite: AppStartupRun[] = [];
  for (const unit of units) {
    for (const row of unit.rows) {
      if (linked.has(unit) || row.id !== unit.representative.id) suppressedIds.add(row.id);
    }
    if (!linked.has(unit)) toWrite.push(unit.representative);
  }
  toWrite.sort((a, b) => a.ts - b.ts || a.id - b.id);
  return { toWrite, suppressedIds };
}
