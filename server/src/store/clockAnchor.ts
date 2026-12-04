import type { ClockAnchor } from '@lionscope/protocol';

const NS_PER_MS = 1_000_000n;
const NS_PER_MS_NUM = 1_000_000;

/**
 * Converts a signed nanosecond delta (`bigint`) to floating-point milliseconds without losing precision
 * when raw monotonic timestamps exceed `Number.MAX_SAFE_INTEGER` (2^53 - 1).
 */
export function nsDeltaToMs(deltaNs: bigint): number {
  const wholeMs = deltaNs / NS_PER_MS;
  const remNs = deltaNs % NS_PER_MS;
  return Number(wholeMs) + Number(remNs) / NS_PER_MS_NUM;
}

/** Converts a non-negative nanosecond duration (decimal string or `bigint`) to milliseconds. */
export function nsDurationToMs(durNs: string | bigint): number {
  const value = typeof durNs === 'bigint' ? durNs : BigInt(durNs);
  return nsDeltaToMs(value);
}

interface ParsedAnchor {
  readonly monoNs: bigint;
  readonly monoNsText: string;
  readonly wallMs: number;
}

function parseAnchor(anchor: ClockAnchor): ParsedAnchor {
  return {
    monoNs: BigInt(anchor.monoNs),
    monoNsText: anchor.monoNs,
    wallMs: anchor.wallMs,
  };
}

/** Result of mapping an SDK message timestamp onto the server's laptop clock. */
export interface MappedTimestamp {
  /** Laptop epoch milliseconds (`deviceWallMs + clockOffsetMs`). */
  readonly ts: number;
  /** Device wall-clock epoch milliseconds. */
  readonly deviceWallMs: number;
  /** Source monotonic nanosecond string when mapped from `monoNs`, else null. */
  readonly monoNs: string | null;
  /**
   * True when the message had no `monoNs` (or no clock anchor was available), so placement fell back to
   * wall-clock ms + the session's adb clock offset.
   */
  readonly approximate: boolean;
}

/**
 * Maps device `CLOCK_MONOTONIC` nanosecond timestamps (`System.nanoTime()`) to device wall-clock ms
 * and then to laptop epoch ms using back-to-back `{monoNs, wallMs}` anchors carried on Protocol 16
 * `hello`, `heartbeat` and `spans` messages plus the session's `clockOffsetMs` (`laptop - device`).
 *
 * Messages without `monoNs` (or before any anchor arrives) keep wall-ms placement and are flagged
 * `approximate: true`.
 */
export class ClockAnchorMapper {
  private latest: ParsedAnchor | null = null;

  constructor(private readonly clockOffsetMs: () => number) {}

  /**
   * Record a fresh back-to-back `{monoNs, wallMs}` anchor from `hello`, `heartbeat`, or `spans`.
   * Ignores anchors whose `monoNs` is older than the current anchor; returns true when updated.
   */
  update(anchor: ClockAnchor): boolean {
    const parsed = parseAnchor(anchor);
    if (this.latest !== null && parsed.monoNs < this.latest.monoNs) return false;
    this.latest = parsed;
    return true;
  }

  /** Forget the current anchor (e.g. when a new SDK link connects without one). */
  clear(): void {
    this.latest = null;
  }

  hasAnchor(): boolean {
    return this.latest !== null;
  }

  /** The most recent `{monoNs, wallMs}` anchor, or null before any v16 anchor has arrived. */
  current(): ClockAnchor | null {
    return this.latest ? { monoNs: this.latest.monoNsText, wallMs: this.latest.wallMs } : null;
  }

  /**
   * Map a monotonic nanosecond timestamp to device wall time and laptop time using `anchorOverride`
   * (such as a `spans` batch's own anchor) or the latest stored anchor. Returns null without an anchor.
   */
  mapMonoNs(monoNs: string | bigint, anchorOverride?: ClockAnchor): MappedTimestamp | null {
    const anchor = anchorOverride ? parseAnchor(anchorOverride) : this.latest;
    if (!anchor) return null;
    const monoValue = typeof monoNs === 'bigint' ? monoNs : BigInt(monoNs);
    const monoText = typeof monoNs === 'string' ? monoNs : monoNs.toString();
    const deviceWallMs = anchor.wallMs + nsDeltaToMs(monoValue - anchor.monoNs);
    return {
      ts: deviceWallMs + this.clockOffsetMs(),
      deviceWallMs,
      monoNs: monoText,
      approximate: false,
    };
  }

  /**
   * Map a message carrying wall-clock `wallMs` and an optional `monoNs`. Uses the monotonic anchor path
   * (`approximate: false`) when both `monoNs` and an anchor are present; otherwise preserves wall-ms
   * placement (`approximate: true`) while keeping any raw `monoNs` for interval matching once anchors arrive.
   */
  mapTimestamp(wallMs: number, monoNs?: string | null, anchorOverride?: ClockAnchor): MappedTimestamp {
    if (monoNs !== undefined && monoNs !== null) {
      const exact = this.mapMonoNs(monoNs, anchorOverride);
      if (exact) return exact;
    }
    return {
      ts: wallMs + this.clockOffsetMs(),
      deviceWallMs: wallMs,
      monoNs: monoNs ?? null,
      approximate: true,
    };
  }

  /**
   * Approximate monotonic nanoseconds corresponding to a device wall-clock timestamp, or null without
   * an anchor (useful for aligning wall-clock boundaries when no monotonic timestamp was recorded).
   */
  wallMsToMonoNs(deviceWallMs: number, anchorOverride?: ClockAnchor): string | null {
    const anchor = anchorOverride ? parseAnchor(anchorOverride) : this.latest;
    if (!anchor) return null;
    const deltaNs = BigInt(Math.round((deviceWallMs - anchor.wallMs) * NS_PER_MS_NUM));
    const mono = anchor.monoNs + deltaNs;
    return mono >= 0n ? mono.toString() : null;
  }

  /** Approximate monotonic nanoseconds corresponding to a laptop timestamp, or null without an anchor. */
  laptopMsToMonoNs(laptopMs: number, anchorOverride?: ClockAnchor): string | null {
    return this.wallMsToMonoNs(laptopMs - this.clockOffsetMs(), anchorOverride);
  }
}
