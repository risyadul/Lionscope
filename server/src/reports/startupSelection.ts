import type { AppStartupRun } from '@lionscope/protocol';
import { resolveAdbAssociations } from '@lionscope/protocol/insights';
import { buildStartupRecord } from './recordBuilders.ts';

/**
 * Whether a startup run is worth recording: every SDK report is (a launch the SDK reported without times, e.g.
 * a process started in the background, still counts and still makes it an SDK session); an adb run when it has
 * a TTID or TTFD, or is a confirmed `am start -W` launch (known launch state) that reported no timing (`WaitTime`
 * is never used as a TTID).
 */
export function isRecordableStartup(run: AppStartupRun): boolean {
  if (run.source === 'sdk' || run.ttidMs !== null || run.ttfdMs !== null) return true;
  return run.amStart !== null && run.type !== 'unknown';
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

export interface StartupLineReplacement {
  from: string;
  to: string;
}

/**
 * Corrections for startup lines already written, applied when the session finishes: a row is written once it
 * settles, but a same-source update can still arrive afterwards (a late calibrated `am start` result or
 * `Fully drawn` line the Profiler associates with a written `Displayed` row, or an SDK revision such as its TTFD).
 * Each written row is rebuilt from the run's current effective state in the retained store (`resolveAdbAssociations`,
 * as the Profiler shows it); rows whose line changed are returned. Runs no longer retained are left as written.
 */
export function reconcileWrittenStartups(
  writtenLines: ReadonlyMap<number, string>,
  retainedRuns: readonly AppStartupRun[],
  startedAt: number,
): StartupLineReplacement[] {
  if (writtenLines.size === 0) return [];
  const { effectiveById } = resolveAdbAssociations(retainedRuns);
  const replacements: StartupLineReplacement[] = [];
  for (const [id, from] of writtenLines) {
    const current = effectiveById.get(id);
    if (!current) continue;
    const to = `${JSON.stringify(buildStartupRecord(current, startedAt))}\n`;
    if (to !== from) replacements.push({ from, to });
  }
  return replacements;
}
