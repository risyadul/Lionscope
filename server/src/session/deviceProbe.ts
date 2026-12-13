import type { ShellSession } from '../adb/shellSession.ts';
import type { LegacyLogClock } from '../parsers/logcat.ts';
import {
  parseCpuList,
  parseDeviceEpochReading,
  parseLegacyLogClock,
  parsePositiveInt,
  type DeviceClockPrecision,
} from '../parsers/shellValues.ts';

/** First API level whose logcat has `-v epoch` and `--pid`. */
export const LOGCAT_EPOCH_API = 24;

export interface DeviceFacts {
  clkTck: number;
  /** All CPUs the kernel can bring online (not just the ones online right now). */
  cores: number;
  /** True when CPU core count was measured from sysfs/nproc rather than defaulted. */
  coresMeasured: boolean;
  /** Android SDK API level (`ro.build.version.sdk`), or null when the probe failed. */
  apiLevel: number | null;
  /** laptop clock − device clock, in ms. */
  clockOffsetMs: number;
  /** clockOffsetMs was measured (false: the probe failed and it is a guess of 0). */
  clockMeasured: boolean;
  /** Precision of `clockOffsetMs` (`'ms'` from `date +%s%3N`, `'sec'` from whole-second fallback, or null if unmeasured). */
  clockPrecision: DeviceClockPrecision | null;
  /**
   * The device's logcat predates `-v epoch` / `--pid` (API < 24): its lines come as `-v threadtime` and are
   * dated with this clock. Null: the modern dialect.
   */
  legacyLogClock: LegacyLogClock | null;
}

export const DEFAULT_DEVICE_FACTS: DeviceFacts = {
  clkTck: 100,
  cores: 1,
  coresMeasured: false,
  apiLevel: null,
  clockOffsetMs: 0,
  clockMeasured: false,
  clockPrecision: null,
  legacyLogClock: null,
};
const PROBE_TIMEOUT_MS = 3000;

/**
 * Read CLK_TCK, the CPU count and the device clock offset. Each probe is independent: a failure is
 * reported through `onError` and that value keeps its default.
 */
export async function probeDevice(
  shell: ShellSession,
  now: () => number,
  onError: (error: unknown) => void,
): Promise<DeviceFacts> {
  const facts = { ...DEFAULT_DEVICE_FACTS };
  const attempt = async (probe: () => Promise<void>): Promise<void> => {
    try {
      await probe();
    } catch (error) {
      onError(error);
    }
  };

  await attempt(async () => {
    facts.clkTck = parsePositiveInt(await shell.run('getconf CLK_TCK', PROBE_TIMEOUT_MS)) ?? facts.clkTck;
  });
  await attempt(async () => {
    const possible = parseCpuList(await shell.run('cat /sys/devices/system/cpu/possible', PROBE_TIMEOUT_MS));
    const measuredCores = possible ?? parsePositiveInt(await shell.run('nproc --all', PROBE_TIMEOUT_MS));
    if (measuredCores !== null) {
      facts.cores = measuredCores;
      facts.coresMeasured = true;
    }
  });
  await attempt(async () => {
    const before = now();
    const reading = parseDeviceEpochReading(await shell.run('date +%s%3N', PROBE_TIMEOUT_MS));
    const after = now();
    if (reading === null) return;
    facts.clockOffsetMs = Math.round((before + after) / 2 - reading.epochMs);
    facts.clockMeasured = true;
    facts.clockPrecision = reading.precision;
  });
  await attempt(async () => {
    const apiLevel = parsePositiveInt(await shell.run('getprop ro.build.version.sdk', PROBE_TIMEOUT_MS));
    facts.apiLevel = apiLevel;
    if (apiLevel === null || apiLevel >= LOGCAT_EPOCH_API) return;
    // Legacy logcat even when its clock can't be read: lines dated as UTC are better than none.
    const probeMs = now() - facts.clockOffsetMs;
    facts.legacyLogClock = { utcOffsetMs: 0, probeMs };
    const clock = parseLegacyLogClock(await shell.run('date "+%s %Y-%m-%d %H:%M:%S"', PROBE_TIMEOUT_MS));
    if (clock) facts.legacyLogClock = clock;
  });
  return facts;
}
