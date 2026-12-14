/**
 * One app launch per startup (ADR 0006 §5).
 *
 * Lionscope can see the same launch up to three times: the `am start -W` result and the logcat `Displayed` line
 * (both ADB) and the SDK's own report. Each observation spans the launch from its start to its first frame, so two
 * observations of one launch overlap in time while two separate launches do not (a launch must draw before the
 * next one starts). These pure helpers group overlapping observations into launches and keep one per launch with
 * the precedence the live Profiler uses: the SDK's in-app timing when it has a TTID, else the ADB timing. They
 * never merge fields across rows, so ADB and SDK clocks are never mixed within one startup.
 */
import type { RecordedStartupSource, RecordedStartupType } from '../types.ts';

/** Gap (ms) still treated as the same launch, absorbing host/device clock jitter between sources. */
export const SAME_LAUNCH_TOLERANCE_MS = 50;

export interface StartupLaunchObservation {
  /** Launch start (ms) on a clock shared by every observation being grouped. */
  atMs: number;
  launchType: RecordedStartupType;
  source: RecordedStartupSource;
  ttidMs: number | null;
  ttfdMs: number | null;
}

function launchEndMs(observation: StartupLaunchObservation): number {
  const durationMs = observation.ttidMs ?? observation.ttfdMs ?? 0;
  return observation.atMs + (Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0);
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

/** True when two observations overlap in time (within `SAME_LAUNCH_TOLERANCE_MS`), i.e. describe one launch. */
export function isSameLaunch(a: StartupLaunchObservation, b: StartupLaunchObservation): boolean {
  return (
    a.atMs <= launchEndMs(b) + SAME_LAUNCH_TOLERANCE_MS && b.atMs <= launchEndMs(a) + SAME_LAUNCH_TOLERANCE_MS
  );
}

/** Groups observations into launches (start order; each group's observations keep their input order). */
export function groupStartupLaunches<T extends StartupLaunchObservation>(observations: readonly T[]): T[][] {
  const ordered = observations
    .map((observation, index) => ({ observation, index }))
    .sort((x, y) => x.observation.atMs - y.observation.atMs || x.index - y.index);

  const groups: { members: { observation: T; index: number }[]; endMs: number }[] = [];
  for (const entry of ordered) {
    const last = groups[groups.length - 1];
    if (last && entry.observation.atMs <= last.endMs + SAME_LAUNCH_TOLERANCE_MS) {
      last.members.push(entry);
      last.endMs = Math.max(last.endMs, launchEndMs(entry.observation));
    } else {
      groups.push({ members: [entry], endMs: launchEndMs(entry.observation) });
    }
  }
  return groups.map((group) =>
    group.members.sort((x, y) => x.index - y.index).map((member) => member.observation),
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
