/**
 * One app launch per startup in a recorded session (ADR 0006 §5).
 *
 * The recorder resolves each launch at capture time, where it knows which raw rows belong together (process
 * tokens, `am start -W` command windows, logcat `Displayed` lines), and writes one row per launch. A session file
 * (`RecordedSessionV1`) keeps none of that identity, so these helpers can only use timing. They exist for files
 * written by development builds before that fix, which stored the `am start`, `Displayed` and SDK rows of a launch
 * side by side, and they must leave correctly recorded files alone:
 *
 * 1. Every SDK row is a launch of its own (the SDK reports each launch once); two SDK rows are never merged.
 * 2. ADB rows join when their start-to-first-frame intervals really overlap the group's first row (an untimed row
 *    counts as a point) and their launch types are compatible (equal, or one unknown).
 * 3. Each ADB group joins at most one SDK launch that it really overlaps: a compatible type first, then the larger
 *    overlap, then the earlier SDK launch. Rows of incompatible types join only when they overlap.
 * 4. Everything else is a launch of its own.
 *
 * Limits, both ways: rows of one launch that do not overlap stay apart and count twice (for example an `am start`
 * row stamped when a slow shell reply arrived after a short launch had drawn), and separate launches whose rows
 * overlap with compatible types count once (only adb rows, since SDK rows never merge). Files the current recorder
 * writes hold one row per launch, and their rows of separate launches do not overlap.
 */
import type { RecordedStartupSource, RecordedStartupType } from '../types.ts';

/** Clock jitter (ms) tolerated when the recorder matches raw rows of one launch at capture time. */
export const SAME_LAUNCH_TOLERANCE_MS = 50;

export interface StartupLaunchObservation {
  /** Launch start (ms) on a clock shared by every observation being grouped. */
  atMs: number;
  launchType: RecordedStartupType;
  source: RecordedStartupSource;
  ttidMs: number | null;
  ttfdMs: number | null;
}

interface Entry<T> {
  observation: T;
  index: number;
  startMs: number;
  endMs: number;
}

interface AdbGroup<T> {
  first: Entry<T>;
  members: Entry<T>[];
  startMs: number;
  endMs: number;
  launchType: RecordedStartupType;
}

interface Launch<T> {
  sdk: Entry<T> | null;
  adb: AdbGroup<T> | null;
}

function launchEndMs(observation: StartupLaunchObservation): number {
  const durationMs = observation.ttidMs ?? observation.ttfdMs ?? 0;
  return observation.atMs + (Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0);
}

function typesCompatible(a: RecordedStartupType, b: RecordedStartupType): boolean {
  return a === b || a === 'unknown' || b === 'unknown';
}

function byStart<T>(a: Entry<T>, b: Entry<T>): number {
  return a.startMs - b.startMs || a.index - b.index;
}

/**
 * Orders two observations of the same launch, best first: a measured TTID, then the SDK over ADB, then a known
 * launch type, then a measured TTFD. Returns 0 when neither is preferred.
 */
export function compareLaunchObservations(a: StartupLaunchObservation, b: StartupLaunchObservation): number {
  const rank = (o: StartupLaunchObservation): number[] => [
    o.ttidMs !== null ? 0 : 1,
    o.source === 'sdk' ? 0 : 1,
    o.launchType !== 'unknown' ? 0 : 1,
    o.ttfdMs !== null ? 0 : 1,
  ];
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i += 1) {
    const diff = ra[i]! - rb[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Real overlap of two launch intervals; a zero-length (untimed) row overlaps an interval that contains it. */
function overlaps<T>(a: Entry<T>, b: Entry<T>): boolean {
  if (a.startMs === a.endMs) return a.startMs >= b.startMs && a.startMs <= b.endMs;
  if (b.startMs === b.endMs) return b.startMs >= a.startMs && b.startMs <= a.endMs;
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

function joinsAdbGroup<T extends StartupLaunchObservation>(group: AdbGroup<T>, entry: Entry<T>): boolean {
  return typesCompatible(group.launchType, entry.observation.launchType) && overlaps(group.first, entry);
}

function groupAdbEntries<T extends StartupLaunchObservation>(entries: readonly Entry<T>[]): AdbGroup<T>[] {
  const groups: AdbGroup<T>[] = [];
  for (const entry of [...entries].sort(byStart)) {
    let target: AdbGroup<T> | undefined;
    for (let i = groups.length - 1; i >= 0 && !target; i -= 1) {
      if (joinsAdbGroup(groups[i]!, entry)) target = groups[i];
    }
    if (target) {
      target.members.push(entry);
      target.startMs = Math.min(target.startMs, entry.startMs);
      target.endMs = Math.max(target.endMs, entry.endMs);
      if (target.launchType === 'unknown') target.launchType = entry.observation.launchType;
    } else {
      groups.push({
        first: entry,
        members: [entry],
        startMs: entry.startMs,
        endMs: entry.endMs,
        launchType: entry.observation.launchType,
      });
    }
  }
  return groups;
}

function pairAdbGroupsWithSdk<T extends StartupLaunchObservation>(
  sdkEntries: readonly Entry<T>[],
  groups: readonly AdbGroup<T>[],
): Map<Entry<T>, AdbGroup<T>> {
  const candidates: { sdk: Entry<T>; group: AdbGroup<T>; compatible: boolean; overlap: number }[] = [];
  for (const sdk of sdkEntries) {
    for (const group of groups) {
      const span: Entry<T> = { ...group.first, startMs: group.startMs, endMs: group.endMs };
      if (!overlaps(sdk, span)) continue;
      candidates.push({
        sdk,
        group,
        compatible: typesCompatible(sdk.observation.launchType, group.launchType),
        overlap: Math.min(sdk.endMs, group.endMs) - Math.max(sdk.startMs, group.startMs),
      });
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.compatible) - Number(a.compatible) ||
      b.overlap - a.overlap ||
      a.sdk.startMs - b.sdk.startMs ||
      a.sdk.index - b.sdk.index ||
      a.group.startMs - b.group.startMs,
  );
  const paired = new Map<Entry<T>, AdbGroup<T>>();
  const taken = new Set<AdbGroup<T>>();
  for (const { sdk, group } of candidates) {
    if (paired.has(sdk) || taken.has(group)) continue;
    paired.set(sdk, group);
    taken.add(group);
  }
  return paired;
}

/** Groups observations into launches (see the module comment), in launch start order; members keep input order. */
export function groupStartupLaunches<T extends StartupLaunchObservation>(observations: readonly T[]): T[][] {
  const entries: Entry<T>[] = observations.map((observation, index) => ({
    observation,
    index,
    startMs: observation.atMs,
    endMs: launchEndMs(observation),
  }));
  const sdkEntries = entries.filter((entry) => entry.observation.source === 'sdk');
  const groups = groupAdbEntries(entries.filter((entry) => entry.observation.source !== 'sdk'));
  const paired = pairAdbGroupsWithSdk(sdkEntries, groups);
  const pairedGroups = new Set(paired.values());

  const launches: Launch<T>[] = [
    ...sdkEntries.map((sdk) => ({ sdk, adb: paired.get(sdk) ?? null })),
    ...groups.filter((group) => !pairedGroups.has(group)).map((adb) => ({ sdk: null, adb })),
  ];
  const membersOf = (launch: Launch<T>): Entry<T>[] => [
    ...(launch.sdk ? [launch.sdk] : []),
    ...(launch.adb?.members ?? []),
  ];
  const startOf = (launch: Launch<T>): number => Math.min(...membersOf(launch).map((entry) => entry.startMs));
  const firstIndexOf = (launch: Launch<T>): number =>
    Math.min(...membersOf(launch).map((entry) => entry.index));
  return launches
    .sort((a, b) => startOf(a) - startOf(b) || firstIndexOf(a) - firstIndexOf(b))
    .map((launch) =>
      membersOf(launch)
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.observation),
    );
}

/** The preferred observation of one launch (the earliest input wins a tie). */
export function pickLaunchObservation<T extends StartupLaunchObservation>(launch: readonly T[]): T {
  let best = launch[0]!;
  for (const candidate of launch.slice(1)) {
    if (compareLaunchObservations(candidate, best) < 0) best = candidate;
  }
  return best;
}

/** Keeps exactly one observation per app launch, in launch start order. */
export function resolveStartupLaunches<T extends StartupLaunchObservation>(observations: readonly T[]): T[] {
  return groupStartupLaunches(observations).map((launch) => pickLaunchObservation(launch));
}
