import type { ScreenRef } from '@lionscope/protocol';

export const MAX_SCREEN_VISITS = 2000;

/**
 * One stay on a screen (from enter to exit) within a profiling session.
 *
 * Tracks both mapped laptop timestamps and raw monotonic nanoseconds (`startMonoNs` / `endMonoNs`) when
 * reported by a Protocol 16 SDK so `SpanStore` can attribute spans to the visit whose `[enter, exit)`
 * monotonic interval contains their start. Visits created from messages without `monoNs` (older SDKs or
 * before a clock anchor arrived) keep wall-clock placement and are flagged `approximate: true`.
 */
export interface ScreenVisitRecord {
  /** Server-assigned monotonic visit id within the session (1, 2, …). */
  readonly id: number;
  /** SDK-assigned visit id (`screen.visit` on Protocol 16 links), or null when absent. */
  readonly sdkVisitId: number | null;
  /** SDK link generation that emitted this visit (scopes `sdkVisitId` across process restarts). */
  readonly linkId: number | null;
  readonly screen: ScreenRef;
  /** Enter timestamp on the laptop clock (epoch ms). */
  readonly start: number;
  /** Exit timestamp on the laptop clock (epoch ms), or null while still active. */
  readonly end: number | null;
  /** Enter monotonic timestamp (`System.nanoTime()` decimal string), or null without `monoNs`. */
  readonly startMonoNs: string | null;
  /** Exit monotonic timestamp (`System.nanoTime()` decimal string), or null while active or without `monoNs`. */
  readonly endMonoNs: string | null;
  /** True when the enter timestamp fell back to wall-clock ms without `monoNs` or a clock anchor. */
  readonly approximate: boolean;
  /** Non-normal close cause (omitted for normal screen transitions so recorded visit shapes stay unchanged). */
  readonly closeReason?: ScreenVisitCloseReason;
}

export type ScreenVisitCloseReason = 'app_stopped' | 'session_stopped';

export interface RecordScreenVisitInput {
  start: number;
  screen: ScreenRef | null;
  sdkVisitId?: number | null;
  linkId?: number | null;
  monoNs?: string | null;
  approximate?: boolean;
}

export interface ScreenVisitStoreOptions {
  windowMs: number;
  now: () => number;
  maxVisits?: number;
}

function sameScreen(a: ScreenRef, b: ScreenRef): boolean {
  return a.name === b.name && a.className === b.className && a.kind === b.kind;
}

function clampMonoNs(candidate: string, floor: string): string {
  return BigInt(candidate) >= BigInt(floor) ? candidate : floor;
}

/**
 * Windowed store of screen visits for one profiling session.
 *
 * Background transitions (`screen: null`) close the currently active visit without opening a new one, so
 * every stored visit represents an actual screen stay.
 */
export class ScreenVisitStore {
  private readonly maxVisits: number;
  private readonly closedListeners = new Set<(visit: ScreenVisitRecord) => void>();
  private entries: ScreenVisitRecord[] = [];
  private entryMonoBounds: { start: bigint | null; end: bigint | null }[] = [];
  private head = 0;
  private nextId = 1;

  constructor(private readonly options: ScreenVisitStoreOptions) {
    this.maxVisits = options.maxVisits ?? MAX_SCREEN_VISITS;
  }

  get size(): number {
    return this.entries.length - this.head;
  }

  /**
   * Record a screen transition: closes any open visit and, when `screen` is non-null, opens a new visit.
   * Repeating the already-open screen without a new `sdkVisitId` is a no-op and returns the open visit.
   */
  record(input: RecordScreenVisitInput): ScreenVisitRecord | null {
    const open = this.openVisit();
    const sdkVisitId = input.sdkVisitId ?? null;
    const linkId = input.linkId ?? null;
    const monoNs = input.monoNs ?? null;

    if (input.screen === null) {
      this.close(input.start, monoNs);
      return null;
    }
    if (
      open &&
      open.sdkVisitId === null &&
      sdkVisitId !== null &&
      (linkId === null || open.linkId === linkId)
    ) {
      const priorIndex = this.entries.length - 2;
      const prior = priorIndex >= this.head ? this.entries[priorIndex] : undefined;
      const priorFloor = prior ? (prior.end ?? prior.start) : input.start;
      if (sameScreen(open.screen, input.screen)) {
        // Upgrade an open pre-welcome screen line (sdkVisitId === null) on the same link in place
        // when the v16 post-welcome resend or single-screen startup replay supplies its sdkVisitId
        // and monoNs, lowering start if the replay began earlier without overlapping any prior visit.
        const upgraded: ScreenVisitRecord = {
          ...open,
          start: Math.min(open.start, Math.max(input.start, priorFloor)),
          sdkVisitId,
          linkId,
          startMonoNs: monoNs ?? open.startMonoNs,
          approximate: input.approximate ?? monoNs === null,
        };
        this.entries[this.entries.length - 1] = upgraded;
        this.entryMonoBounds[this.entries.length - 1] = this.parseMonoBounds(upgraded);
        return upgraded;
      }
      // Multi-screen startup replay arriving after a pre-welcome placeholder on the same link:
      // discard the placeholder instead of closing it at 0 ms so replayed visits keep their real timestamps.
      this.entries.pop();
      this.entryMonoBounds.pop();
      if (this.nextId === open.id + 1) this.nextId -= 1;
    } else if (open && sameScreen(open.screen, input.screen)) {
      if (sdkVisitId === null || sdkVisitId === open.sdkVisitId) {
        return open;
      }
    }

    const last = this.last();
    const floor = last ? (last.end ?? last.start) : input.start;
    const start = Math.max(input.start, floor);
    this.close(start, monoNs);

    const visit: ScreenVisitRecord = {
      id: this.nextId++,
      sdkVisitId,
      linkId,
      screen: input.screen,
      start,
      end: null,
      startMonoNs: monoNs,
      endMonoNs: null,
      approximate: input.approximate ?? monoNs === null,
    };
    this.entries.push(visit);
    this.entryMonoBounds.push(this.parseMonoBounds(visit));
    this.prune(Math.max(this.options.now(), start));
    return visit;
  }

  /** Returns the open visit if it is a pre-welcome placeholder (`sdkVisitId === null`) for `linkId`. */
  openPlaceholderForLink(linkId: number | null): ScreenVisitRecord | null {
    const open = this.openVisit();
    if (!open || open.sdkVisitId !== null) return null;
    if (linkId !== null && open.linkId !== linkId) return null;
    return open;
  }

  /** Discards the open pre-welcome placeholder for `linkId` without closing it into history. */
  discardOpenPlaceholder(linkId: number | null): boolean {
    const open = this.openPlaceholderForLink(linkId);
    if (!open) return false;
    this.entries.pop();
    this.entryMonoBounds.pop();
    if (this.nextId === open.id + 1) this.nextId -= 1;
    return true;
  }

  subscribeClosed(listener: (visit: ScreenVisitRecord) => void): () => void {
    this.closedListeners.add(listener);
    return () => {
      this.closedListeners.delete(listener);
    };
  }

  /** Currently active open visit, or null when none is active. */
  currentOpen(): ScreenVisitRecord | null {
    return this.openVisit();
  }

  /** Close the currently active visit (on background, link drop, or session stop). */
  close(
    end: number,
    endMonoNs: string | null = null,
    closeReason?: ScreenVisitCloseReason,
  ): ScreenVisitRecord | null {
    const index = this.entries.length - 1;
    if (index < this.head) return null;
    const open = this.entries[index];
    if (!open || open.end !== null) return null;
    const closed: ScreenVisitRecord = {
      ...open,
      end: Math.max(end, open.start),
      endMonoNs:
        open.startMonoNs !== null && endMonoNs !== null ? clampMonoNs(endMonoNs, open.startMonoNs) : null,
      ...(closeReason !== undefined ? { closeReason } : {}),
    };
    this.entries[index] = closed;
    this.entryMonoBounds[index] = this.parseMonoBounds(closed);
    if (this.closedListeners.size > 0) {
      for (const listener of this.closedListeners) {
        try {
          listener(closed);
        } catch {
          // Store subscribers must never break visit tracking.
        }
      }
    }
    this.prune(Math.max(this.options.now(), closed.end ?? closed.start));
    return closed;
  }

  /** All visits within the retention window (including any currently open visit), oldest first. */
  list(): ScreenVisitRecord[] {
    this.prune(this.options.now());
    return this.entries.slice(this.head);
  }

  /** Look up one visit by its server-assigned `id`. */
  get(id: number): ScreenVisitRecord | null {
    this.prune(this.options.now());
    for (let i = this.entries.length - 1; i >= this.head; i -= 1) {
      const entry = this.entries[i];
      if (entry && entry.id === id) return entry;
    }
    return null;
  }

  /** Look up the newest visit matching an SDK visit id (scoped to `linkId` when given). */
  findBySdkVisit(sdkVisitId: number, linkId?: number | null): ScreenVisitRecord | null {
    this.prune(this.options.now());
    for (let i = this.entries.length - 1; i >= this.head; i -= 1) {
      const entry = this.entries[i];
      if (!entry) continue;
      if (entry.sdkVisitId !== sdkVisitId) continue;
      if (linkId !== undefined && linkId !== null && entry.linkId !== linkId) continue;
      return entry;
    }
    return null;
  }

  /**
   * Look up the visit whose `[startMonoNs, endMonoNs)` monotonic interval contains `monoNs` (scoped to
   * `linkId` when given). When a closed visit has no `endMonoNs`, `laptopTs` prevents matching spans that
   * started after its wall-clock `end`. Returns null when no visit's monotonic interval contains `monoNs`.
   */
  findByMonoNs(monoNs: string | bigint, linkId?: number | null, laptopTs?: number): ScreenVisitRecord | null {
    this.prune(this.options.now());
    const target = typeof monoNs === 'bigint' ? monoNs : BigInt(monoNs);
    for (let i = this.entries.length - 1; i >= this.head; i -= 1) {
      const entry = this.entries[i];
      const bounds = this.entryMonoBounds[i];
      if (!entry || !bounds || bounds.start === null) continue;
      if (linkId !== undefined && linkId !== null && entry.linkId !== linkId) continue;
      if (target < bounds.start) continue;
      if (bounds.end !== null) {
        if (target >= bounds.end) continue;
      } else if (entry.end !== null && laptopTs !== undefined && laptopTs >= entry.end) {
        continue;
      }
      return entry;
    }
    return null;
  }

  private parseMonoBounds(visit: Pick<ScreenVisitRecord, 'startMonoNs' | 'endMonoNs'>): {
    start: bigint | null;
    end: bigint | null;
  } {
    return {
      start: visit.startMonoNs !== null ? BigInt(visit.startMonoNs) : null,
      end: visit.endMonoNs !== null ? BigInt(visit.endMonoNs) : null,
    };
  }

  private last(): ScreenVisitRecord | undefined {
    return this.size > 0 ? this.entries.at(-1) : undefined;
  }

  private openVisit(): ScreenVisitRecord | null {
    const last = this.last();
    return last && last.end === null ? last : null;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.options.windowMs;
    while (this.head < this.entries.length) {
      const entry = this.entries[this.head];
      if (!entry) break;
      const expired = entry.end !== null && entry.end < cutoff;
      const overCap = this.size > this.maxVisits;
      if (!expired && !overCap) break;
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.entryMonoBounds = this.entryMonoBounds.slice(this.head);
      this.head = 0;
    }
  }
}
