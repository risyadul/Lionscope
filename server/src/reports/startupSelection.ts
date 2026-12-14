import type { AppStartupRun } from '@lionscope/protocol';
import { resolveAdbAssociations } from '@lionscope/protocol/insights';

/**
 * Whether a startup run is worth recording: it has a TTID or TTFD, or it is a confirmed `am start -W` launch
 * (known launch state) that reported no timing, which still counts as one launch with no times (`WaitTime` is
 * never used as a TTID).
 */
export function isRecordableStartup(run: AppStartupRun): boolean {
  if (run.ttidMs !== null || run.ttfdMs !== null) return true;
  return run.source === 'adb' && run.amStart !== null && run.type !== 'unknown';
}

/**
 * The adb row to record for a settled adb run, or null when another adb row of the same launch stands for it,
 * using the live Profiler's own association over the retained rows (`resolveAdbAssociations`: an `am start -W`
 * or `Fully drawn` row joins the one `Displayed` row it matches on the same clock):
 *
 * - an associated `am start` or `Fully drawn` row is never recorded: its `Displayed` row is, carrying the merged
 *   classification and TTFD;
 * - a `Displayed` row is recorded as that merged row, unless a partner was already recorded on its own (it
 *   settled before the `Displayed` line arrived), which then stands for the launch.
 *
 * SDK rows are never matched with adb rows: Reports measures a session by one source (ADR 0006).
 */
export function resolveAdbStartupRow(
  run: AppStartupRun,
  retainedRuns: readonly AppStartupRun[],
  isRecorded: (id: number) => boolean,
): AppStartupRun | null {
  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } = resolveAdbAssociations(
    retainedRuns.some((other) => other.id === run.id) ? retainedRuns : [...retainedRuns, run],
  );
  if (associatedAmToDisplayed.has(run.id) || associatedFullyDrawnToDisplayed.has(run.id)) return null;
  const partners = [...associatedAmToDisplayed, ...associatedFullyDrawnToDisplayed]
    .filter(([, displayedId]) => displayedId === run.id)
    .map(([partnerId]) => partnerId);
  if (partners.some(isRecorded)) return null;
  return effectiveById.get(run.id) ?? run;
}
