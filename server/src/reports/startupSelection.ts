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
 * The current line for each written startup row, rebuilt from the observed runs (`resolveAdbAssociations`, as the
 * Profiler shows them): a written `am start` or `Fully drawn` row follows its association to the `Displayed`
 * launch it belongs to, so it gains that launch's merged classification and TTFD; an SDK row takes its latest
 * revision; a second written row of the same launch gets an empty line, which removes it. Rows whose launch is
 * no longer among `runs` are left out. `relatedIds` lists every run that makes up
 * a written row's launch (its `Displayed`, `am start` and `Fully drawn` rows), which the caller keeps.
 */
export function currentStartupLines(
  writtenIds: Iterable<number>,
  runs: readonly AppStartupRun[],
  startedAt: number,
): { lines: Map<number, string>; relatedIds: Set<number> } {
  const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } =
    resolveAdbAssociations(runs);
  const partnersOf = new Map<number, number[]>();
  for (const [partnerId, displayedId] of [...associatedAmToDisplayed, ...associatedFullyDrawnToDisplayed]) {
    partnersOf.set(displayedId, [...(partnersOf.get(displayedId) ?? []), partnerId]);
  }
  const lines = new Map<number, string>();
  const relatedIds = new Set<number>();
  const writtenLaunches = new Set<number>();
  for (const id of writtenIds) {
    const effectiveId = associatedAmToDisplayed.get(id) ?? associatedFullyDrawnToDisplayed.get(id) ?? id;
    const current = effectiveById.get(effectiveId);
    if (!current) continue;
    // Two written rows of one launch (its `Displayed` line came after both): the later one is removed.
    const line = writtenLaunches.has(effectiveId)
      ? ''
      : `${JSON.stringify(buildStartupRecord(current, startedAt))}\n`;
    writtenLaunches.add(effectiveId);
    lines.set(id, line);
    for (const related of [effectiveId, ...(partnersOf.get(effectiveId) ?? [])]) relatedIds.add(related);
  }
  return { lines, relatedIds };
}

/** Replacements turning each written line into its latest known line (`latestLines`), where they differ. */
export function startupLineReplacements(
  writtenLines: ReadonlyMap<number, string>,
  latestLines: ReadonlyMap<number, string>,
): StartupLineReplacement[] {
  const replacements: StartupLineReplacement[] = [];
  for (const [id, from] of writtenLines) {
    const to = latestLines.get(id);
    if (to !== undefined && to !== from) replacements.push({ from, to });
  }
  return replacements;
}
