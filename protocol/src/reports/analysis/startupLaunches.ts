/**
 * One app launch per startup (ADR 0006 §5).
 *
 * Lionscope can see the same launch up to three times: the `am start -W` result and the logcat `Displayed` line
 * (both ADB) and the SDK's own report. These pure helpers group such observations into launches and keep one per
 * launch with the precedence the live Profiler uses: the SDK's in-app timing when it has a TTID, else the ADB
 * timing. They never merge fields across rows, so ADB and SDK clocks are never mixed within one startup.
 *
 * Recorded sessions (`RecordedSessionV1`) carry no raw ids, so grouping works from timing alone:
 *
 * 1. Every SDK observation is a launch of its own. The SDK reports each launch once (revisions are merged before
 *    recording), so two SDK rows are never merged, however close they are.
 * 2. ADB observations of one launch are grouped first: a row joins a group when its type is compatible and it
 *    overlaps the group's first row (within `SAME_LAUNCH_TOLERANCE_MS`), or, for an `am start` row stamped when
 *    the shell returned, when it has the same TTID (within `ADB_SAME_DURATION_TOLERANCE_MS`) and starts at most
 *    `SHORT_START_LATE_MS` after that row's first frame. Comparing with the first row keeps a group from creeping
 *    across later launches.
 * 3. Each ADB group joins at most one SDK launch and each SDK launch takes at most one ADB group: the pairs that
 *    overlap most go first (compatible launch types before others).
 * 4. Short starts (mostly hot): an ADB group left over joins the latest SDK launch that started before it when
 *    that launch has the same type, has no ADB group yet, and ended at most `SHORT_START_LATE_MS` before the group
 *    started. This covers `am start` rows stamped after a slow shell reply, without widening the overlap tolerance.
 * 5. Anything left is a launch of its own. Ambiguous imports therefore err towards counting a launch twice rather
 *    than merging two launches into one.
 */
import type { RecordedStartupSource, RecordedStartupType } from '../types.ts';

/** Gap (ms) still treated as an overlap, absorbing host/device clock jitter between sources. */
export const SAME_LAUNCH_TOLERANCE_MS = 50;
/** Longest delay (ms) between a short launch's first frame and a late-stamped ADB row of that launch. */
export const SHORT_START_LATE_MS = 500;
/** `am start` TotalTime and logcat `Displayed` come from the same integer milliseconds (plus rounding). */
export const ADB_SAME_DURATION_TOLERANCE_MS = 3;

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

function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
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

function joinsAdbGroup<T extends StartupLaunchObservation>(group: AdbGroup<T>, entry: Entry<T>): boolean {
  const first = group.first;
  if (!typesCompatible(group.launchType, entry.observation.launchType)) return false;
  if (overlapMs(first.startMs, first.endMs, entry.startMs, entry.endMs) >= -SAME_LAUNCH_TOLERANCE_MS)
    return true;
  const a = first.observation.ttidMs;
  const b = entry.observation.ttidMs;
  if (a === null || b === null || Math.abs(a - b) > ADB_SAME_DURATION_TOLERANCE_MS) return false;
  const lateMs = entry.startMs - first.endMs;
  return lateMs >= 0 && lateMs <= SHORT_START_LATE_MS;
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
  const paired = new Map<Entry<T>, AdbGroup<T>>();
  const taken = new Set<AdbGroup<T>>();

  const candidates: { sdk: Entry<T>; group: AdbGroup<T>; compatible: boolean; overlap: number }[] = [];
  for (const sdk of sdkEntries) {
    for (const group of groups) {
      const overlap = overlapMs(sdk.startMs, sdk.endMs, group.startMs, group.endMs);
      if (overlap < -SAME_LAUNCH_TOLERANCE_MS) continue;
      candidates.push({
        sdk,
        group,
        compatible: typesCompatible(sdk.observation.launchType, group.launchType),
        overlap,
      });
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.compatible) - Number(a.compatible) ||
      b.overlap - a.overlap ||
      a.sdk.startMs - b.sdk.startMs ||
      a.group.startMs - b.group.startMs,
  );
  for (const { sdk, group } of candidates) {
    if (paired.has(sdk) || taken.has(group)) continue;
    paired.set(sdk, group);
    taken.add(group);
  }

  // Short starts: an ADB row stamped after a slow shell reply lands just after its SDK launch ended.
  const sortedSdk = [...sdkEntries].sort(byStart);
  for (const group of groups) {
    if (taken.has(group) || group.launchType === 'unknown') continue;
    let latest: Entry<T> | undefined;
    for (const sdk of sortedSdk) {
      if (sdk.startMs <= group.startMs) latest = sdk;
    }
    if (!latest || paired.has(latest) || latest.observation.launchType !== group.launchType) continue;
    const lateMs = group.startMs - latest.endMs;
    if (lateMs < -SAME_LAUNCH_TOLERANCE_MS || lateMs > SHORT_START_LATE_MS) continue;
    paired.set(latest, group);
    taken.add(group);
  }
  return paired;
}

/** True when two observations overlap in time (within `SAME_LAUNCH_TOLERANCE_MS`). */
export function isSameLaunch(a: StartupLaunchObservation, b: StartupLaunchObservation): boolean {
  return overlapMs(a.atMs, launchEndMs(a), b.atMs, launchEndMs(b)) >= -SAME_LAUNCH_TOLERANCE_MS;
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
