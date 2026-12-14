import type { AppStartupRun } from '@lionscope/protocol';
import { resolveAdbAssociations } from '@lionscope/protocol/insights';
import {
  compareLaunchObservations,
  isSameLaunch,
  type StartupLaunchObservation,
} from '@lionscope/protocol/reports';

/** Per-recording state for writing one startup row per app launch. */
export interface StartupSelectionState {
  /** Raw run ids already written or deliberately skipped (later updates of them are ignored). */
  readonly recordedStartupIds: Set<number>;
  /** Runs still waiting out their settle delay, by raw run id. */
  readonly pendingStartups: ReadonlyMap<number, { run: AppStartupRun }>;
  /** Launches already written to this session (laptop-clock `atMs`). */
  readonly writtenStartupLaunches: StartupLaunchObservation[];
}

export function startupObservationOf(run: AppStartupRun): StartupLaunchObservation {
  return {
    atMs: run.ts,
    launchType: run.type,
    source: run.source,
    ttidMs: run.ttidMs,
    ttfdMs: run.ttfdMs,
  };
}

/** Same-launch precedence (`compareLaunchObservations`), then the logcat `Displayed` row over an `am start` row. */
function compareRuns(a: AppStartupRun, b: AppStartupRun): number {
  const byObservation = compareLaunchObservations(startupObservationOf(a), startupObservationOf(b));
  if (byObservation !== 0) return byObservation;
  return (a.displayedMs !== null ? 0 : 1) - (b.displayedMs !== null ? 0 : 1);
}

/**
 * Decides which settled startup runs to write so a recorded session holds exactly one row per app launch, using
 * the live Profiler's read-time resolution over every retained raw row (`allRuns`):
 *
 * - an `am start -W` or `Fully drawn` row associated with a logcat `Displayed` row is folded into that row (which
 *   is written with the merged classification and TTFD) and never written itself;
 * - observations of one launch (overlapping start-to-first-frame intervals) are written once, preferring the SDK
 *   row with a TTID, else the ADB row: a run loses to a better same-launch run still settling, and is skipped
 *   when its launch was already written (an SDK row arriving after its ADB row was written is then dropped).
 *
 * Marks every skipped run in `recordedStartupIds` and every written launch in `writtenStartupLaunches`.
 * Returns the effective runs to write, best first.
 */
export function selectStartupsToWrite(
  state: StartupSelectionState,
  released: readonly AppStartupRun[],
  allRuns: readonly AppStartupRun[],
): AppStartupRun[] {
  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } =
    resolveAdbAssociations(allRuns);
  const isFolded = (run: AppStartupRun): boolean =>
    associatedAmToDisplayed.has(run.id) || associatedFullyDrawnToDisplayed.has(run.id);
  const effective = (run: AppStartupRun): AppStartupRun => effectiveById.get(run.id) ?? run;

  const releasedIds = new Set(released.map((run) => run.id));
  const stillSettling = [...state.pendingStartups.values()]
    .map((entry) => entry.run)
    .filter((run) => !releasedIds.has(run.id) && !isFolded(run))
    .map(effective);

  const candidates: AppStartupRun[] = [];
  for (const run of released) {
    if (isFolded(run)) state.recordedStartupIds.add(run.id);
    else candidates.push(effective(run));
  }
  candidates.sort(compareRuns);

  const toWrite: AppStartupRun[] = [];
  for (const run of candidates) {
    const observation = startupObservationOf(run);
    const alreadyWritten = state.writtenStartupLaunches.some((written) => isSameLaunch(written, observation));
    const betterSettling = stillSettling.some(
      (other) => isSameLaunch(startupObservationOf(other), observation) && compareRuns(other, run) < 0,
    );
    if (alreadyWritten || betterSettling) {
      state.recordedStartupIds.add(run.id);
      continue;
    }
    state.writtenStartupLaunches.push(observation);
    toWrite.push(run);
  }
  return toWrite;
}
