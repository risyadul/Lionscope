import type { AppStartupRun } from '@lionscope/protocol';
import { resolveAdbAssociations } from '@lionscope/protocol/insights';
import {
  SAME_LAUNCH_TOLERANCE_MS,
  compareLaunchObservations,
  groupStartupLaunches,
  type StartupLaunchObservation,
} from '@lionscope/protocol/reports';

/**
 * Host/device latency allowed after an untimed `am start -W` (only `WaitTime`): the launch lies between the command
 * start and `WaitTime` later, shifted by the time the command took to reach the device.
 */
export const UNTIMED_AM_WINDOW_SLACK_MS = 1_000;

/**
 * Whether a startup run is worth recording: it has a TTID or TTFD, or it is a confirmed `am start -W` launch
 * (known launch state) that reported no timing, which still counts as one launch with no times.
 */
export function isRecordableStartup(run: AppStartupRun): boolean {
  if (run.ttidMs !== null || run.ttfdMs !== null) return true;
  return run.source === 'adb' && run.amStart !== null && run.type !== 'unknown';
}

function startupObservationOf(run: AppStartupRun): StartupLaunchObservation {
  return { atMs: run.ts, launchType: run.type, source: run.source, ttidMs: run.ttidMs, ttfdMs: run.ttfdMs };
}

/** Same-launch precedence (`compareLaunchObservations`), then the logcat `Displayed` row over an `am start` row. */
function compareRuns(a: AppStartupRun, b: AppStartupRun): number {
  const byObservation = compareLaunchObservations(startupObservationOf(a), startupObservationOf(b));
  if (byObservation !== 0) return byObservation;
  return (a.displayedMs !== null ? 0 : 1) - (b.displayedMs !== null ? 0 : 1);
}

function isAmRow(run: AppStartupRun): boolean {
  return run.source === 'adb' && run.amStart !== null && run.displayedMs === null;
}

/** The host-clock interval an `am start -W` command covered: the launch happened inside it. */
function amCommandWindow(run: AppStartupRun): { before: number; after: number } {
  if (run.amWindow) return run.amWindow;
  if (run.displayedTs !== null) return { before: run.ts, after: run.displayedTs };
  return { before: run.ts, after: run.ts + (run.amStart?.waitTimeMs ?? 0) + UNTIMED_AM_WINDOW_SLACK_MS };
}

/** A launch (start to first frame) that lies inside an `am start -W` command window. */
function liesWithin(window: { before: number; after: number }, run: AppStartupRun): boolean {
  return (
    run.ts >= window.before - SAME_LAUNCH_TOLERANCE_MS &&
    (run.displayedTs ?? run.ts) <= window.after + SAME_LAUNCH_TOLERANCE_MS
  );
}

function coldToken(run: AppStartupRun): string | null {
  if (run.type !== 'cold' || run.pid === null) return null;
  if (run.processStartTicks === undefined || run.processStartTicks === null) return null;
  return `${run.pid}:${run.processStartTicks}`;
}

/** Folds an untimed `am start` row into the one `Displayed` row of its command window (stronger evidence). */
function foldUntimedAmRows(rows: AppStartupRun[], suppressed: Set<number>): AppStartupRun[] {
  const result = [...rows];
  for (const am of rows) {
    if (!isAmRow(am) || am.ttidMs !== null || am.ttfdMs !== null) continue;
    const window = amCommandWindow(am);
    const candidates = result.filter(
      (row) =>
        row.displayedMs !== null &&
        (am.activity === null || row.activity === null || row.activity === am.activity) &&
        liesWithin(window, row),
    );
    if (candidates.length !== 1) continue;
    const displayed = candidates[0]!;
    const merged: AppStartupRun =
      displayed.type === 'unknown'
        ? { ...displayed, type: am.type, classificationSource: 'am_start' }
        : displayed;
    result.splice(result.indexOf(displayed), 1, merged);
    result.splice(result.indexOf(am), 1);
    suppressed.add(am.id);
  }
  return result;
}

export interface AdbStartupSelection {
  /** Effective ADB runs to write, one per launch that no SDK run reported. */
  toWrite: AppStartupRun[];
  /** Raw ADB run ids that another row stands for. */
  suppressedIds: Set<number>;
}

/**
 * Decides which ADB startup runs to write once the SDK has had every chance to report the same launches (when the
 * session stops), so a recorded session holds exactly one row per launch and the SDK row whenever there is one:
 *
 * 1. `am start` and `Fully drawn` rows associated with a `Displayed` row fold into it (the live Profiler's
 *    `resolveAdbAssociations`); an untimed `am start` row folds into the one `Displayed` row of its command window.
 * 2. ADB rows match an SDK run one-to-one by identity where it is known: the cold process token, or the unique SDK
 *    launch inside an `am start -W` command window (the AM row is stamped when the shell returns, so its own
 *    timing can trail a short launch).
 * 3. The rest are grouped with the remaining SDK runs by timing (`groupStartupLaunches`): adb rows that join an
 *    SDK launch are dropped, and each adb-only launch keeps its best row (`Displayed` over `am start`).
 */
export function selectAdbStartupsToWrite(
  adbRuns: readonly AppStartupRun[],
  sdkRuns: readonly AppStartupRun[],
): AdbStartupSelection {
  const suppressedIds = new Set<number>();
  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } =
    resolveAdbAssociations(adbRuns);
  let rows: AppStartupRun[] = [];
  for (const run of adbRuns) {
    if (associatedAmToDisplayed.has(run.id) || associatedFullyDrawnToDisplayed.has(run.id)) {
      suppressedIds.add(run.id);
    } else {
      rows.push(effectiveById.get(run.id) ?? run);
    }
  }
  rows = foldUntimedAmRows(rows, suppressedIds);

  const linkedSdkIds = new Set<number>();
  const linkSdk = (row: AppStartupRun, candidates: readonly AppStartupRun[]): boolean => {
    const free = candidates.filter((sdk) => !linkedSdkIds.has(sdk.id));
    if (free.length !== 1 || candidates.length !== 1) return false;
    linkedSdkIds.add(free[0]!.id);
    suppressedIds.add(row.id);
    return true;
  };
  rows = rows.filter((row) => {
    const token = coldToken(row);
    if (
      token !== null &&
      linkSdk(
        row,
        sdkRuns.filter((sdk) => coldToken(sdk) === token),
      )
    )
      return false;
    if (isAmRow(row)) {
      const window = amCommandWindow(row);
      if (
        linkSdk(
          row,
          sdkRuns.filter((sdk) => liesWithin(window, sdk)),
        )
      )
        return false;
    }
    return true;
  });

  const unlinkedSdk = sdkRuns.filter((sdk) => !linkedSdkIds.has(sdk.id));
  const observations = [
    ...rows.map((run) => ({ ...startupObservationOf(run), run })),
    ...unlinkedSdk.map((run) => ({ ...startupObservationOf(run), run })),
  ];
  const toWrite: AppStartupRun[] = [];
  for (const launch of groupStartupLaunches(observations)) {
    const adbMembers = launch.map((member) => member.run).filter((run) => run.source !== 'sdk');
    if (adbMembers.length === 0) continue;
    const reportedBySdk = launch.some((member) => member.run.source === 'sdk');
    const best = reportedBySdk ? null : [...adbMembers].sort(compareRuns)[0]!;
    for (const run of adbMembers) {
      if (run === best) toWrite.push(run);
      else suppressedIds.add(run.id);
    }
  }
  toWrite.sort((a, b) => a.ts - b.ts || a.id - b.id);
  return { toWrite, suppressedIds };
}
