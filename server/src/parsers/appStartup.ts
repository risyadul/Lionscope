import type { AmStartMetrics, AppStartupType, LogEntry } from '@lionscope/protocol';

/**
 * Parses `adb shell am start -W ...` output:
 *   Status: ok
 *   LaunchState: COLD
 *   Activity: com.example.shop/.MainActivity
 *   ThisTime: 412
 *   TotalTime: 412
 *   WaitTime: 430
 *   Complete
 */
export interface ParsedAmStart extends AmStartMetrics {
  status: string | null;
  warning: string | null;
  activity: string | null;
}

const LAUNCH_STATE = /^LaunchState:\s*(COLD|WARM|HOT)\b/im;
const STATUS_LINE = /^Status:\s*(\S+)/m;
const WARNING_LINE = /^Warning:\s*(.+)$/m;
const ACTIVITY_LINE = /^Activity:\s*(\S+)/m;
const THIS_TIME = /^ThisTime:\s*(\d+)/m;
const TOTAL_TIME = /^TotalTime:\s*(\d+)/m;
const WAIT_TIME = /^WaitTime:\s*(\d+)/m;
// Android ActivityManagerShellCommand.java non-launch warnings (START_DELIVERED_TO_TOP,
// START_RETURN_INTENT_TO_CALLER, START_SWITCHES_CANCELED). Genuine START_TASK_TO_FRONT
// ("its current task has been brought to the front") is kept.
const NON_LAUNCH_WARNING =
  /currently running top-most instance|should be handled by the caller|current activity is being kept for the user/i;

/** Normalizes `com.example.shop/.ui.MainActivity` → `com.example.shop.ui.MainActivity`. */
export function normalizeActivityName(packageName: string, raw: string): string {
  const slash = raw.indexOf('/');
  if (slash === -1) return raw.startsWith('.') ? `${packageName}${raw}` : raw;
  const pkg = raw.slice(0, slash);
  const cls = raw.slice(slash + 1);
  if (cls.startsWith('.')) return `${pkg}${cls}`;
  return cls;
}

export function parseAmStartOutput(output: string, packageName?: string): ParsedAmStart {
  const rawState = LAUNCH_STATE.exec(output)?.[1]?.toLowerCase();
  const launchState: AppStartupType | null =
    rawState === 'cold' || rawState === 'warm' || rawState === 'hot' ? rawState : null;
  const status = STATUS_LINE.exec(output)?.[1] ?? null;
  const warning = WARNING_LINE.exec(output)?.[1]?.trim() ?? null;
  const rawActivity = ACTIVITY_LINE.exec(output)?.[1] ?? null;
  const activity =
    rawActivity === null
      ? null
      : packageName !== undefined
        ? normalizeActivityName(packageName, rawActivity)
        : rawActivity;
  const num = (pattern: RegExp): number | null => {
    const match = pattern.exec(output)?.[1];
    return match === undefined ? null : Number(match);
  };
  return {
    status,
    warning,
    launchState,
    activity,
    thisTimeMs: num(THIS_TIME),
    totalTimeMs: num(TOTAL_TIME),
    waitTimeMs: num(WAIT_TIME),
  };
}

/**
 * Whether an `am start -W` result represents an actual completed launch worth recording:
 * excludes `Status: timeout` (or any non-`ok` status), non-launch ActivityManager warnings
 * (delivered to top-most instance, intent handled by caller, current activity kept for the user),
 * and outputs carrying neither a launch state nor any timing metric. Genuine task-to-front hot
 * launches are kept.
 */
export function isRecordedAmStart(parsed: ParsedAmStart): boolean {
  if (parsed.status !== null && parsed.status.toLowerCase() !== 'ok') return false;
  if (parsed.warning !== null && NON_LAUNCH_WARNING.test(parsed.warning)) return false;
  return (
    parsed.launchState !== null ||
    parsed.totalTimeMs !== null ||
    parsed.thisTimeMs !== null ||
    parsed.waitTimeMs !== null
  );
}

/**
 * Parses Android `TimeUtils.formatDuration` strings such as `+543ms`, `+1s234ms`, `+1m2s345ms`, `+2h1m3s4ms`.
 * Returns null if the string has no valid duration tokens.
 */
const DURATION_TOKEN = /(\d+)(ms|s|m|h|d)/g;
const DURATION_WHOLE = /^\+?(?:\d+(?:d|h|m|s|ms))+$/;

export function parseAndroidDurationMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!DURATION_WHOLE.test(trimmed)) return null;
  let total = 0;
  let matched = false;
  DURATION_TOKEN.lastIndex = 0;
  let match = DURATION_TOKEN.exec(trimmed);
  while (match !== null) {
    matched = true;
    const value = Number(match[1]);
    const unit = match[2];
    if (unit === 'ms') total += value;
    else if (unit === 's') total += value * 1000;
    else if (unit === 'm') total += value * 60_000;
    else if (unit === 'h') total += value * 3_600_000;
    else if (unit === 'd') total += value * 86_400_000;
    match = DURATION_TOKEN.exec(trimmed);
  }
  return matched && Number.isFinite(total) ? total : null;
}

export type StartupLogEvent =
  | {
      kind: 'process_start';
      ts: number;
      pid: number;
      /** Hosting reason from `Start proc ... for <reason>` (lowercased), e.g. `top-activity`, `service`, `broadcast`. */
      hostingType: string | null;
      /** True only when `hostingType` indicates an Activity launch (`activity`, `top-activity`, `pre-top-activity`, `next-top-activity`). */
      isActivityLaunch: boolean;
      activity: string | null;
    }
  | {
      kind: 'displayed';
      ts: number;
      activity: string;
      displayedMs: number;
      totalMs: number | null;
    }
  | {
      kind: 'fully_drawn';
      ts: number;
      activity: string;
      fullyDrawnMs: number;
    };

/**
 * `ActivityTaskManager` (API 29+) and `ActivityManager` (API 23-28):
 * - `Displayed com.example.shop/.MainActivity: +420ms`
 * - `Displayed com.example.shop/.MainActivity for user 0: +420ms (total +1s200ms)`
 * - `Fully drawn com.example.shop/.MainActivity: +1s54ms`
 * - `Fully drawn com.example.shop/.MainActivity for user 0: +1s54ms`
 * - `Start proc 12345:com.example.shop/u0a123 for pre-top-activity {com.example.shop/com.example.shop.MainActivity}`
 */
const STARTUP_TAGS: ReadonlySet<string> = new Set(['ActivityTaskManager', 'ActivityManager']);
const ACTIVITY_HOSTING_TYPES: ReadonlySet<string> = new Set([
  'activity',
  'top-activity',
  'pre-top-activity',
  'next-top-activity',
]);
const DISPLAYED_LINE =
  /^Displayed\s+([A-Za-z0-9_.]+)\/([^\s:]+)(?:\s+for user \d+)?:\s*(\+[0-9dhms]+)(?:\s+\(total\s+(\+[0-9dhms]+)\))?/;
const FULLY_DRAWN_LINE = /^Fully drawn\s+([A-Za-z0-9_.]+)\/([^\s:]+)(?:\s+for user \d+)?:\s*(\+[0-9dhms]+)/;
const START_PROC_LINE =
  /^Start proc\s+(\d+):([A-Za-z0-9_.:]+)\/\S+(?:\s+for\s+([a-z0-9_-]+(?:\s+provider)?)(?:\s+\{([^}]+)\}|\s+(\S+))?)?/i;

/** Parses one system logcat entry for startup events belonging to `packageName` (main process only). */
export function parseStartupLogLine(entry: LogEntry, packageName: string): StartupLogEvent | null {
  if (!STARTUP_TAGS.has(entry.tag)) return null;
  const msg = entry.message;

  const displayed = DISPLAYED_LINE.exec(msg);
  if (displayed) {
    const [, pkg, rawCls, rawDur, rawTotal] = displayed;
    if (pkg !== packageName || !rawCls || !rawDur) return null;
    const displayedMs = parseAndroidDurationMs(rawDur);
    if (displayedMs === null) return null;
    const totalMs = rawTotal ? parseAndroidDurationMs(rawTotal) : null;
    return {
      kind: 'displayed',
      ts: entry.ts,
      activity: normalizeActivityName(packageName, `${pkg}/${rawCls}`),
      displayedMs,
      totalMs,
    };
  }

  const fullyDrawn = FULLY_DRAWN_LINE.exec(msg);
  if (fullyDrawn) {
    const [, pkg, rawCls, rawDur] = fullyDrawn;
    if (pkg !== packageName || !rawCls || !rawDur) return null;
    const fullyDrawnMs = parseAndroidDurationMs(rawDur);
    if (fullyDrawnMs === null) return null;
    return {
      kind: 'fully_drawn',
      ts: entry.ts,
      activity: normalizeActivityName(packageName, `${pkg}/${rawCls}`),
      fullyDrawnMs,
    };
  }

  const startProc = START_PROC_LINE.exec(msg);
  if (startProc) {
    const [, rawPid, procName, rawHosting, bracedComponent, unbracedComponent] = startProc;
    // Main process only (consistent with docs/limitations.md).
    if (procName !== packageName || !rawPid) return null;
    const pid = Number(rawPid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const hostingType = rawHosting ? rawHosting.toLowerCase() : null;
    const isActivityLaunch = hostingType !== null && ACTIVITY_HOSTING_TYPES.has(hostingType);
    const component = bracedComponent ?? unbracedComponent ?? null;
    const activity =
      isActivityLaunch && component && component.startsWith(`${packageName}/`)
        ? normalizeActivityName(packageName, component)
        : null;
    return { kind: 'process_start', ts: entry.ts, pid, hostingType, isActivityLaunch, activity };
  }

  return null;
}
