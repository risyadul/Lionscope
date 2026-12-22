import { MAX_STARTUP_RUNS } from '@lionscope/protocol';
import type {
  AmStartMetrics,
  AppStartupClassificationSource,
  AppStartupMilestone,
  AppStartupPhase,
  AppStartupRun,
  AppStartupSource,
  AppStartupType,
  LogEntry,
  ServerMessage,
  TimelineEvent,
} from '@lionscope/protocol';
import { capAppStartupRuns, resolveAdbAssociations } from '@lionscope/protocol/insights';
import { normalizeActivityName, parseStartupLogLine } from '../parsers/appStartup.ts';

export interface AmStartLaunchInput {
  /** Host epoch ms captured immediately BEFORE running `am start -W`. */
  startedAt?: number;
  /** Host epoch ms captured immediately AFTER `am start -W` returned. */
  ts: number;
  /** Must be explicitly `true` (millisecond clock calibration + `-v epoch` logcat) to allow read-time AM association. */
  clockReliable?: boolean;
  activity: string;
  launchState: AppStartupType | null;
  thisTimeMs: number | null;
  totalTimeMs: number | null;
  waitTimeMs: number | null;
  forcedCold: boolean;
}

export interface SdkStartupInput {
  pid: number;
  /** `/proc/self/stat` field 22 reported by the SDK itself (never copied from ADB). */
  processStartTicks?: number | null;
  /** Random 64-bit per-process id reported by the SDK for tokenless PID-reuse deduplication. */
  processInstanceId?: string | null;
  /** Monotonic per-run revision counter (1, 2, …) so stale out-of-order reports never overwrite newer state. */
  revision?: number | null;
  runId: number;
  ts: number;
  launchType: AppStartupType;
  classificationSource: 'application_start_info' | 'sdk_lifecycle';
  activity: string;
  ttidMs: number | null;
  ttfdMs: number | null;
  phases: AppStartupPhase[];
  milestones: AppStartupMilestone[];
}

export interface AppStartupsOptions {
  packageName: string;
  emit: (message: ServerMessage) => void;
  /** Called on first emission and whenever a run updates its TTID/TTFD marker (upserted by `startupRunId`). */
  onMilestone?: (event: TimelineEvent) => void;
  /** Called when a correction clears TTID/TTFD or when AM / Fully drawn association suppresses a duplicate marker. */
  onMilestoneRemoved?: (kind: 'startup_ttid' | 'startup_ttfd', startupRunId: number) => void;
}

interface AdbProcessGeneration {
  pid: number;
  /** Host timestamp when this generation was first observed (Start proc, pidof, reuse, or stat). */
  observedAt: number;
  /** Host timestamp when this generation was observed dead or superseded by a newer process; null if still active. */
  endedAt: number | null;
  /** When `noteProcessDied(pid)` is called without a timestamp, blocks rows with `id >= endedBeforeNextId`. */
  endedBeforeNextId: number | null;
  /** Exact `/proc/<pid>/stat` field 22 owned by this generation; null until observed post-boundary. */
  procStartTime: number | null;
  /** Earliest host timestamp when `/proc/<pid>/stat` observed `procStartTime` on this generation. */
  firstStatSampledAt: number | null;
  /** Latest host timestamp when `/proc/<pid>/stat` observed `procStartTime` on this generation. */
  lastStatSampledAt: number | null;
  /** True once ADB `Start proc` was observed for this generation. */
  startProcSeen: boolean;
  /** True ONLY when `Start proc` had an activity/top-activity hosting type (not service/broadcast/provider). */
  startProcIsActivity: boolean;
  /** Normalized Activity component from an activity-hosted `Start proc`, null otherwise. */
  startProcActivity: string | null;
  /** Timestamp of the `Start proc` line, when observed. */
  startProcTs: number | null;
  /**
   * Entry id of the first eligible `Displayed` line that consumed this activity generation's cold-claim
   * opportunity (even if its component mismatched and stayed `unknown`, or if it was later evicted).
   */
  firstDisplayClaimedId: number | null;
  firstDisplayClaimedTs: number | null;
}

interface TrackedRun {
  run: AppStartupRun;
  /** Owning ADB process generation for syncing `pid`/`processStartTicks` and `Start proc` classification. */
  adbGen: AdbProcessGeneration | null;
  /** Deduplication key for SDK rows: `(pid, processInstanceId, runId)` (or fallback when instanceId absent). */
  sdkKey: string | null;
  /** Highest SDK revision applied to this row, null on ADB rows or messages without revision. */
  sdkRevision: number | null;
  /** Last emitted marker signatures so upserts and removals fire only on actual state changes. */
  lastTtidMarkerKey: string | null;
  lastTtfdMarkerKey: string | null;
}

type MarkerAction =
  | { type: 'upsert'; event: TimelineEvent }
  | { type: 'remove'; kind: 'startup_ttid' | 'startup_ttfd'; startupRunId: number };

const CLASSIFICATION_RANK: Readonly<Record<AppStartupClassificationSource, number>> = {
  unknown: 0,
  process_start: 1,
  sdk_lifecycle: 2,
  am_start: 3,
  application_start_info: 4,
};

/**
 * Heuristic upper bound between an activity-hosted `Start proc` line and the implied origin of its initial
 * cold `Displayed` line (documented in docs/features/startup.md).
 */
const START_PROC_COLD_WINDOW_MS = 10_000;
const MAX_TRACKED_GENS = 64;
const MAX_EVICTED_SDK_KEYS = 256;

function formatMarkerDetail(
  source: AppStartupSource,
  type: AppStartupType,
  kind: 'TTID' | 'TTFD',
  ms: number,
): string {
  const src = source.toUpperCase();
  const prefix = type === 'unknown' ? '' : `${type.toUpperCase()} `;
  return `${src} ${prefix}${kind} ${Math.round(ms)} ms`;
}

/**
 * Stores raw single-source app startup observations during a profiling session (up to `MAX_STARTUP_RUNS`):
 *
 * - Never merges ADB and SDK rows, AM and Displayed rows, or Fully drawn and Displayed rows in the store.
 *   AM ↔ Displayed, Fully drawn ↔ Displayed, and 1:1 ADB ↔ SDK cold linking are all resolved in pure
 *   read-time helpers (`resolveAdbAssociations`, `summarizeAppStartups`) over ALL retained rows.
 * - At the `MAX_STARTUP_RUNS` cap, associated ADB units (Displayed + its associated AM/Fully drawn partner)
 *   are evicted together as one unit via `capAppStartupRuns`, and evicted SDK deduplication keys are kept
 *   in a bounded history (`MAX_EVICTED_SDK_KEYS`) so reconnect replays of evicted runs are ignored.
 * - SDK deduplication is keyed on `(pid, processInstanceId, runId)` (so tokenless processes never collide
 *   on PID reuse), with monotonic per-run `revision` guarding against stale out-of-order updates. ADB cold
 *   linking still strictly requires equal kernel `processStartTicks`.
 * - Each activity-hosted `Start proc` generation consumes its cold-claim opportunity on its first eligible
 *   `Displayed` line even if the component does not match (redirecting launchers stay `unknown` unless AM
 *   independently classifies them, and a later revisit cannot steal the cold claim). Buffered `Start proc`
 *   boundaries arriving after `Displayed` or after a stat sample reconcile classification and reassign any
 *   token whose first sample timestamp is at or after the new boundary (clearing contradicted tokens from
 *   both generations so neither can falsely link).
 */
export class AppStartups {
  private readonly entries: TrackedRun[] = [];
  private readonly listeners = new Set<(run: AppStartupRun) => void>();
  private readonly adbGens: AdbProcessGeneration[] = [];
  /** Bounded FIFO set of contradicted `${pid}:${token}` keys (pruned alongside `adbGens`). */
  private readonly contradictedTokens = new Set<string>();
  /** Bounded FIFO set of evicted SDK deduplication keys so reconnect replays are ignored. */
  private readonly evictedSdkKeys = new Set<string>();
  private nextId = 1;
  private currentAdbGen: AdbProcessGeneration | null = null;

  constructor(private readonly options: AppStartupsOptions) {}

  subscribe(listener: (run: AppStartupRun) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Oldest first; shallow copies. Pure read with no side effects. */
  list(): AppStartupRun[] {
    return this.entries.map((entry) => this.cloneRun(entry.run));
  }

  /**
   * Notes an ADB process observation from `pidof`, `/proc/<pid>/stat` reuse, or logcat `Start proc`.
   * - On `fromStartProc`: reassigns any token for `pid` whose earliest sample timestamp is at/after `ts`
   *   (clearing it from the earlier generation and its rows), drops uncorroborated pre-boundary polls
   *   without blacklisting their token, and reconciles any retained `Displayed` rows arriving before the
   *   buffered `Start proc`.
   * - On `reused`: never discards an already-observed activity `Start proc` waiting for its post-boundary stat.
   */
  noteProcessStart(
    pid: number,
    ts: number,
    reused = false,
    procStartTime: number | null = null,
    fromStartProc = false,
    startProcIsActivity = false,
    startProcActivity: string | null = null,
  ): void {
    const cur = this.currentAdbGen;

    if (fromStartProc) {
      // Order B: an uncorroborated poll already sampled /proc/<pid>/stat AT/AFTER this buffered Start proc -> promote it.
      if (
        cur &&
        cur.pid === pid &&
        !cur.startProcSeen &&
        !this.genHasRows(cur) &&
        cur.procStartTime !== null &&
        cur.firstStatSampledAt !== null &&
        cur.firstStatSampledAt >= ts
      ) {
        cur.observedAt = Math.min(cur.observedAt, ts);
        cur.startProcSeen = true;
        cur.startProcIsActivity = startProcIsActivity;
        cur.startProcActivity = startProcActivity;
        cur.startProcTs = ts;
        this.reconcileStartProcClassifications();
        this.pruneEmptyPollOnlyGens(pid);
        return;
      }

      // Sequence 3A: if an earlier generation for this PID acquired a token whose EARLIEST stat sample was
      // taken at or after this buffered Start proc boundary `ts`, that token belongs to THIS new generation:
      // clear it from the earlier generation (and its ADB rows) and reassign it to the new generation.
      let reassignedToken: number | null = null;
      let reassignedFirstAt: number | null = null;
      let reassignedLastAt: number | null = null;
      for (let i = this.adbGens.length - 1; i >= 0; i -= 1) {
        const gen = this.adbGens[i]!;
        if (gen.pid !== pid) continue;
        if (gen.procStartTime !== null && gen.firstStatSampledAt !== null && gen.firstStatSampledAt >= ts) {
          if (reassignedToken === null) {
            reassignedToken = gen.procStartTime;
            reassignedFirstAt = gen.firstStatSampledAt;
            reassignedLastAt = gen.lastStatSampledAt ?? gen.firstStatSampledAt;
          }
          this.clearTokenFromGen(gen);
        }
      }

      // Sequence 3B: drop uncorroborated poll-only generations (no Start proc, no rows) for this PID
      // WITHOUT blacklisting their token, so a valid post-Start proc poll of the same token is accepted.
      this.pruneEmptyPollOnlyGens(pid);

      this.openAdbGeneration(
        pid,
        ts,
        reassignedToken,
        reassignedFirstAt,
        reassignedLastAt,
        true,
        startProcIsActivity,
        startProcActivity,
        ts,
      );
      this.reconcileStartProcClassifications();
      // After rebinding any Displayed rows that arrived before this buffered Start proc, discard any
      // poll-only generations that no longer own a row so their pre-boundary token cannot cause a false contradiction.
      this.pruneEmptyPollOnlyGens(pid);
      return;
    }

    if (reused) {
      // Order A/B: Start proc already opened a tokenless generation for this PID -> attach the fresh reuse token
      // WITHOUT discarding the already-observed activity Start proc.
      if (
        cur &&
        cur.pid === pid &&
        cur.procStartTime === null &&
        cur.startProcSeen &&
        procStartTime !== null
      ) {
        this.tryAttachStatToGen(cur, procStartTime, ts);
        return;
      }
      this.openAdbGeneration(
        pid,
        ts,
        procStartTime,
        procStartTime !== null ? ts : null,
        procStartTime !== null ? ts : null,
        false,
        false,
        null,
        null,
      );
      return;
    }

    if (procStartTime !== null) {
      const byToken = this.findAdbGenByToken(pid, procStartTime);
      if (byToken) {
        this.currentAdbGen = byToken;
        return;
      }
    }

    if (cur && cur.pid === pid) {
      if (procStartTime !== null) {
        if (cur.procStartTime === null) {
          this.tryAttachStatToGen(cur, procStartTime, ts);
          return;
        }
        if (cur.procStartTime !== procStartTime) {
          this.openAdbGeneration(pid, ts, procStartTime, ts, ts, false, false, null, null);
          return;
        }
      }
      return;
    }

    this.openAdbGeneration(
      pid,
      ts,
      procStartTime,
      procStartTime !== null ? ts : null,
      procStartTime !== null ? ts : null,
      false,
      false,
      null,
      null,
    );
  }

  /**
   * Records `/proc/<pid>/stat` field 22 sampled at `sampleTs` by `cpuTick`.
   * - If `currentAdbGen` for `pid` is awaiting a post-`Start proc` stat sample, attaches `procStartTime`
   *   when `sampleTs >= startProcTs` (upserting tokenless ADB rows of that generation). If another earlier
   *   generation already owns `(pid, procStartTime)` from before `startProcTs`, ownership is contradicted
   *   and the token is cleared from both generations so neither can falsely link.
   */
  noteProcStartTime(pid: number, procStartTime: number, sampleTs?: number): void {
    const cur = this.currentAdbGen;
    const effectiveSampleTs = sampleTs ?? cur?.startProcTs ?? 0;

    if (cur && cur.pid === pid) {
      if (cur.procStartTime === null) {
        this.tryAttachStatToGen(cur, procStartTime, effectiveSampleTs);
        return;
      }
      if (cur.procStartTime === procStartTime) {
        if (cur.firstStatSampledAt === null || effectiveSampleTs < cur.firstStatSampledAt) {
          cur.firstStatSampledAt = effectiveSampleTs;
        }
        if (cur.lastStatSampledAt === null || effectiveSampleTs > cur.lastStatSampledAt) {
          cur.lastStatSampledAt = effectiveSampleTs;
        }
        return;
      }
      // Different startTime for same PID -> PID reuse -> open new generation.
      this.openAdbGeneration(
        pid,
        effectiveSampleTs,
        procStartTime,
        effectiveSampleTs,
        effectiveSampleTs,
        false,
        false,
        null,
        null,
      );
      return;
    }

    const byToken = this.findAdbGenByToken(pid, procStartTime);
    if (byToken) {
      this.currentAdbGen = byToken;
      return;
    }
    if (this.contradictedTokens.has(this.tokenKey(pid, procStartTime))) return;
    this.openAdbGeneration(
      pid,
      effectiveSampleTs,
      procStartTime,
      effectiveSampleTs,
      effectiveSampleTs,
      false,
      false,
      null,
      null,
    );
  }

  /** Notes that `pid` is gone at `ts`; closes its active interval so later displays cannot bind to the dead PID. */
  noteProcessDied(pid: number, ts?: number): void {
    for (let i = this.adbGens.length - 1; i >= 0; i -= 1) {
      const gen = this.adbGens[i]!;
      if (gen.pid !== pid || gen.endedAt !== null || gen.endedBeforeNextId !== null) continue;
      if (ts !== undefined) gen.endedAt = ts;
      else gen.endedBeforeNextId = this.nextId;
      break;
    }
    if (this.currentAdbGen?.pid === pid) this.currentAdbGen = null;
  }

  /** Parses a batch of logcat entries for startup events (`Start proc`, `Displayed`, `Fully drawn`). */
  addLogs(entries: readonly LogEntry[]): void {
    for (const entry of entries) this.ingestLogEntry(entry);
  }

  /** Parses one logcat entry; returns the created ADB run if it carried a display/fully-drawn event. */
  ingestLogEntry(entry: LogEntry): AppStartupRun | null {
    const parsed = parseStartupLogLine(entry, this.options.packageName);
    if (!parsed) return null;
    switch (parsed.kind) {
      case 'process_start':
        this.noteProcessStart(
          parsed.pid,
          parsed.ts,
          false,
          null,
          true,
          parsed.isActivityLaunch,
          parsed.activity,
        );
        return null;
      case 'displayed':
        return this.recordDisplayed(parsed.ts, parsed.activity, parsed.displayedMs, parsed.totalMs);
      case 'fully_drawn':
        return this.recordFullyDrawn(parsed.ts, parsed.activity, parsed.fullyDrawnMs);
    }
  }

  /**
   * Stores a raw `am start -W` observation as its own ADB row (AM ↔ Displayed association is computed purely
   * at read time over all retained rows).
   * - Requires `clockReliable === true` explicitly (omitted counts as `false`) to record `amWindow`.
   * - `WaitTime` alone never becomes `ttidMs` (kept in `amStart.waitTimeMs` with `ttidMs: null`, no marker).
   */
  addAmStart(input: AmStartLaunchInput): AppStartupRun {
    const activity = normalizeActivityName(this.options.packageName, input.activity);
    const launchType: AppStartupType = input.forcedCold ? 'cold' : (input.launchState ?? 'unknown');
    const classificationSource: AppStartupClassificationSource =
      launchType === 'unknown' ? 'unknown' : 'am_start';
    // WaitTime includes shell/transition overhead and must never be reported as TTID.
    const ttidMs = input.totalTimeMs ?? input.thisTimeMs;
    const amStart: AmStartMetrics = {
      launchState: launchType === 'unknown' ? null : launchType,
      thisTimeMs: input.thisTimeMs,
      totalTimeMs: input.totalTimeMs,
      waitTimeMs: input.waitTimeMs,
    };
    const amWindow =
      input.clockReliable === true &&
      input.startedAt !== undefined &&
      input.startedAt <= input.ts &&
      input.totalTimeMs !== null
        ? { before: input.startedAt, after: input.ts }
        : null;

    const startTs =
      ttidMs !== null
        ? input.ts - ttidMs
        : (input.startedAt ?? (input.waitTimeMs !== null ? input.ts - input.waitTimeMs : input.ts));
    const displayedTs = ttidMs !== null ? input.ts : null;
    const run: AppStartupRun = {
      id: this.nextId++,
      ts: startTs,
      displayedTs,
      fullyDrawnTs: null,
      pid: null,
      processStartTicks: null,
      type: launchType,
      classificationSource,
      activity,
      ttidMs,
      ttfdMs: null,
      amStart,
      amWindow,
      displayedMs: null,
      displayedTotalMs: null,
      fullyDrawnLogMs: null,
      source: 'adb',
      phases: [],
      milestones: [],
    };
    const tracked: TrackedRun = {
      run,
      adbGen: null,
      sdkKey: null,
      sdkRevision: null,
      lastTtidMarkerKey: null,
      lastTtfdMarkerKey: null,
    };
    return this.appendAndPublish(tracked);
  }

  /**
   * Records an SDK v15 `appStartup` message as its own `source: 'sdk'` row, keyed by
   * `(pid, processInstanceId, runId)` (or `(pid, processStartTicks, runId)` if an older test omits
   * `processInstanceId`). Replays of already-evicted SDK keys are ignored; once a key has a numbered
   * `revision`, both lower revisions and unnumbered updates are ignored (senders that consistently omit
   * `revision` continue updating in place).
   */
  addSdkStartup(input: SdkStartupInput): AppStartupRun | null {
    const token = input.processStartTicks ?? null;
    const sdkKey = this.sdkDedupKey(input.pid, input.processInstanceId ?? null, token, input.runId);
    if (this.evictedSdkKeys.has(sdkKey)) return null;

    const existing = this.entries.find((entry) => entry.sdkKey === sdkKey);
    if (existing) {
      const incomingRev = input.revision ?? null;
      if (existing.sdkRevision !== null && (incomingRev === null || incomingRev < existing.sdkRevision)) {
        return this.cloneRun(existing.run);
      }
      if (incomingRev !== null) existing.sdkRevision = incomingRev;
      const { run } = existing;
      run.ts = input.ts;
      run.displayedTs = input.ttidMs !== null ? input.ts + input.ttidMs : null;
      run.fullyDrawnTs = input.ttfdMs !== null ? input.ts + input.ttfdMs : null;
      run.activity = input.activity;
      run.ttidMs = input.ttidMs;
      run.ttfdMs = input.ttfdMs;
      run.phases = input.phases.map((phase) => ({ ...phase }));
      run.milestones = input.milestones.map((milestone) => ({ ...milestone }));
      this.upgradeClassification(run, input.launchType, input.classificationSource);
      return this.publish(existing);
    }

    const displayedTs = input.ttidMs !== null ? input.ts + input.ttidMs : null;
    const fullyDrawnTs = input.ttfdMs !== null ? input.ts + input.ttfdMs : null;
    const run: AppStartupRun = {
      id: this.nextId++,
      ts: input.ts,
      displayedTs,
      fullyDrawnTs,
      pid: input.pid,
      processStartTicks: token,
      type: input.launchType,
      classificationSource: input.classificationSource,
      activity: input.activity,
      ttidMs: input.ttidMs,
      ttfdMs: input.ttfdMs,
      amStart: null,
      amWindow: null,
      displayedMs: null,
      displayedTotalMs: null,
      fullyDrawnLogMs: null,
      source: 'sdk',
      phases: input.phases.map((phase) => ({ ...phase })),
      milestones: input.milestones.map((milestone) => ({ ...milestone })),
    };
    const tracked: TrackedRun = {
      run,
      adbGen: null,
      sdkKey,
      sdkRevision: input.revision ?? null,
      lastTtidMarkerKey: null,
      lastTtfdMarkerKey: null,
    };
    return this.appendAndPublish(tracked);
  }

  private recordDisplayed(
    ts: number,
    activity: string,
    displayedMs: number,
    totalMs: number | null,
  ): AppStartupRun {
    const ttidMs = totalMs ?? displayedMs;
    const startTs = ts - ttidMs;
    const cur = this.currentAdbGen;

    const run: AppStartupRun = {
      id: this.nextId++,
      ts: startTs,
      displayedTs: ts,
      fullyDrawnTs: null,
      pid: cur?.pid ?? null,
      processStartTicks: cur?.procStartTime ?? null,
      type: 'unknown',
      classificationSource: 'unknown',
      activity,
      ttidMs,
      ttfdMs: null,
      amStart: null,
      amWindow: null,
      displayedMs,
      displayedTotalMs: totalMs,
      fullyDrawnLogMs: null,
      source: 'adb',
      phases: [],
      milestones: [],
    };
    const tracked: TrackedRun = {
      run,
      adbGen: cur,
      sdkKey: null,
      sdkRevision: null,
      lastTtidMarkerKey: null,
      lastTtfdMarkerKey: null,
    };
    return this.appendAndPublish(tracked, true);
  }

  /**
   * Stores a raw ADB `Fully drawn` observation (association with a unique matching ADB `Displayed` row is
   * computed purely at read time in `resolveAdbAssociations`, independent of arrival order).
   */
  private recordFullyDrawn(ts: number, activity: string, fullyDrawnMs: number): AppStartupRun {
    const impliedOrigin = ts - fullyDrawnMs;
    const run: AppStartupRun = {
      id: this.nextId++,
      ts: impliedOrigin,
      displayedTs: null,
      fullyDrawnTs: ts,
      pid: null,
      processStartTicks: null,
      type: 'unknown',
      classificationSource: 'unknown',
      activity,
      ttidMs: null,
      ttfdMs: fullyDrawnMs,
      amStart: null,
      amWindow: null,
      displayedMs: null,
      displayedTotalMs: null,
      fullyDrawnLogMs: fullyDrawnMs,
      source: 'adb',
      phases: [],
      milestones: [],
    };
    const tracked: TrackedRun = {
      run,
      adbGen: null,
      sdkKey: null,
      sdkRevision: null,
      lastTtidMarkerKey: null,
      lastTtfdMarkerKey: null,
    };
    return this.appendAndPublish(tracked);
  }

  /**
   * Reconciles `Start proc` ownership and cold classification across retained `Displayed` rows:
   * - Binds any retained `Displayed` row that arrived BEFORE its buffered `Start proc` boundary (`startProcTs <= displayedTs`).
   * - Consumes an activity-hosted `Start proc` generation's cold-claim opportunity on its FIRST eligible
   *   `Displayed` line even when the component mismatches (redirecting launcher), so a later revisit to the
   *   original component can never steal the cold claim.
   */
  private reconcileStartProcClassifications(suppressEmitForId?: number, deferEmit = false): TrackedRun[] {
    const startProcGens = this.adbGens
      .filter((gen) => gen.startProcSeen && gen.startProcTs !== null)
      .sort((a, b) => a.startProcTs! - b.startProcTs!);
    if (startProcGens.length === 0) return [];

    const displayedEntries = this.entries
      .filter(
        (entry) =>
          entry.run.source === 'adb' && entry.run.displayedMs !== null && entry.run.displayedTs !== null,
      )
      .sort((a, b) => a.run.displayedTs! - b.run.displayedTs! || a.run.id - b.run.id);
    if (displayedEntries.length === 0) return [];

    const changed: TrackedRun[] = [];

    // 1. Bind retained Displayed rows to the latest Start proc boundary whose active interval covers their
    //    displayedTs, without overriding a newer observed PID generation whose token is still pending.
    for (const entry of displayedEntries) {
      const dTs = entry.run.displayedTs!;
      let latestSp: AdbProcessGeneration | null = null;
      for (const sp of startProcGens) {
        if (sp.startProcTs! > dTs) break;
        if (sp.endedAt !== null && dTs > sp.endedAt) continue;
        if (sp.endedBeforeNextId !== null && entry.run.id >= sp.endedBeforeNextId) continue;
        latestSp = sp;
      }
      if (!latestSp || entry.adbGen === latestSp) continue;
      const prevGen = entry.adbGen;
      const canRebind =
        prevGen === null ||
        (prevGen.startProcTs !== null && prevGen.startProcTs < latestSp.startProcTs!) ||
        (!prevGen.startProcSeen &&
          (prevGen.pid === latestSp.pid || prevGen.observedAt <= latestSp.startProcTs!));
      if (canRebind) {
        entry.adbGen = latestSp;
      }
    }

    // 2. For each Start proc generation, consume its first-display opportunity and sync pid/token/classification.
    for (const sp of startProcGens) {
      const bound = displayedEntries.filter((entry) => entry.adbGen === sp);
      if (bound.length === 0) continue;

      if (sp.startProcIsActivity) {
        const eligible = bound.filter(
          (entry) =>
            entry.run.displayedTs! >= sp.startProcTs! &&
            entry.run.ts <= sp.startProcTs! + START_PROC_COLD_WINDOW_MS,
        );
        const first = eligible[0];
        if (
          first &&
          (sp.firstDisplayClaimedId === null ||
            (sp.firstDisplayClaimedTs !== null && first.run.displayedTs! < sp.firstDisplayClaimedTs))
        ) {
          sp.firstDisplayClaimedId = first.run.id;
          sp.firstDisplayClaimedTs = first.run.displayedTs!;
        }
      }

      for (const entry of bound) {
        const isMatchedCold =
          sp.startProcIsActivity &&
          sp.firstDisplayClaimedId === entry.run.id &&
          sp.startProcActivity !== null &&
          sp.startProcActivity === entry.run.activity;
        const desiredType: AppStartupType = isMatchedCold ? 'cold' : 'unknown';
        const desiredSource: AppStartupClassificationSource = isMatchedCold ? 'process_start' : 'unknown';
        const desiredPid = sp.pid;
        const desiredTicks = sp.procStartTime;

        const updated =
          entry.run.type !== desiredType ||
          entry.run.classificationSource !== desiredSource ||
          entry.run.pid !== desiredPid ||
          entry.run.processStartTicks !== desiredTicks;
        if (updated) {
          entry.run.type = desiredType;
          entry.run.classificationSource = desiredSource;
          entry.run.pid = desiredPid;
          entry.run.processStartTicks = desiredTicks;
          changed.push(entry);
        }
      }
    }

    const deferred = changed.filter((entry) => entry.run.id !== suppressEmitForId);
    if (deferEmit) return deferred;
    let emittedAny = false;
    for (const entry of deferred) {
      const copy = this.cloneRun(entry.run);
      this.options.emit({ type: 'appStartup', run: copy });
      this.notifyListeners(copy);
      emittedAny = true;
    }
    if (emittedAny) this.reconcileMarkers();
    return [];
  }

  private tryAttachStatToGen(gen: AdbProcessGeneration, procStartTime: number, sampleTs: number): void {
    const tKey = this.tokenKey(gen.pid, procStartTime);
    if (this.contradictedTokens.has(tKey)) return;
    if (gen.startProcTs !== null && sampleTs < gen.startProcTs) return;

    // Discard poll-only generations for this PID that no longer own any row before checking contradictions.
    this.pruneEmptyPollOnlyGens(gen.pid, gen);

    // Check whether another retained generation for the same PID already holds this token.
    for (const other of this.adbGens) {
      if (other === gen || other.pid !== gen.pid || other.procStartTime !== procStartTime) continue;
      if (
        gen.startProcTs !== null &&
        other.firstStatSampledAt !== null &&
        other.firstStatSampledAt >= gen.startProcTs
      ) {
        // The earlier generation only ever sampled this token at/after `gen`'s boundary -> reassign.
        this.clearTokenFromGen(other);
      } else {
        // Contradicted ownership: observed before AND after a process boundary -> clear from both.
        this.clearTokenFromGen(other);
        this.recordContradictedToken(tKey);
        return;
      }
    }

    gen.procStartTime = procStartTime;
    gen.firstStatSampledAt = sampleTs;
    gen.lastStatSampledAt = sampleTs;
    for (const entry of this.entries) {
      if (
        entry.adbGen === gen &&
        entry.run.source === 'adb' &&
        entry.run.processStartTicks !== procStartTime
      ) {
        entry.run.processStartTicks = procStartTime;
        const copy = this.cloneRun(entry.run);
        this.options.emit({ type: 'appStartup', run: copy });
        this.notifyListeners(copy);
      }
    }
  }

  private clearTokenFromGen(gen: AdbProcessGeneration): void {
    gen.procStartTime = null;
    gen.firstStatSampledAt = null;
    gen.lastStatSampledAt = null;
    for (const entry of this.entries) {
      if (entry.adbGen === gen && entry.run.source === 'adb' && entry.run.processStartTicks !== null) {
        entry.run.processStartTicks = null;
        const copy = this.cloneRun(entry.run);
        this.options.emit({ type: 'appStartup', run: copy });
        this.notifyListeners(copy);
      }
    }
  }

  private genHasRows(gen: AdbProcessGeneration): boolean {
    return this.entries.some((entry) => entry.adbGen === gen);
  }

  private pruneEmptyPollOnlyGens(pid: number, keep?: AdbProcessGeneration): void {
    for (let i = this.adbGens.length - 1; i >= 0; i -= 1) {
      const gen = this.adbGens[i]!;
      if (gen === keep || gen === this.currentAdbGen) continue;
      if (gen.pid === pid && !gen.startProcSeen && !this.genHasRows(gen)) {
        this.adbGens.splice(i, 1);
      }
    }
  }

  private tokenKey(pid: number, token: number): string {
    return `${pid}:${token}`;
  }

  private recordContradictedToken(key: string): void {
    this.contradictedTokens.add(key);
    while (this.contradictedTokens.size > MAX_TRACKED_GENS) {
      const oldest = this.contradictedTokens.values().next().value;
      if (oldest === undefined) break;
      this.contradictedTokens.delete(oldest);
    }
  }

  private sdkDedupKey(
    pid: number,
    processInstanceId: string | null,
    processStartTicks: number | null,
    runId: number,
  ): string {
    if (processInstanceId !== null && processInstanceId !== '') {
      return `inst:${pid}:${processInstanceId}:${runId}`;
    }
    return `ticks:${pid}:${processStartTicks ?? 'none'}:${runId}`;
  }

  private recordEvictedSdkKey(key: string): void {
    this.evictedSdkKeys.add(key);
    while (this.evictedSdkKeys.size > MAX_EVICTED_SDK_KEYS) {
      const oldest = this.evictedSdkKeys.values().next().value;
      if (oldest === undefined) break;
      this.evictedSdkKeys.delete(oldest);
    }
  }

  private findAdbGenByToken(pid: number, procStartTime: number): AdbProcessGeneration | undefined {
    if (this.contradictedTokens.has(this.tokenKey(pid, procStartTime))) return undefined;
    for (let i = this.adbGens.length - 1; i >= 0; i -= 1) {
      const gen = this.adbGens[i]!;
      if (gen.pid === pid && gen.procStartTime === procStartTime) return gen;
    }
    return undefined;
  }

  private openAdbGeneration(
    pid: number,
    observedAt: number,
    procStartTime: number | null,
    firstStatSampledAt: number | null,
    lastStatSampledAt: number | null,
    startProcSeen: boolean,
    startProcIsActivity: boolean,
    startProcActivity: string | null,
    startProcTs: number | null,
  ): AdbProcessGeneration {
    const prev = this.currentAdbGen;
    if (prev && prev.endedAt === null && observedAt >= prev.observedAt) {
      prev.endedAt = observedAt;
    }
    const gen: AdbProcessGeneration = {
      pid,
      observedAt,
      endedAt: null,
      endedBeforeNextId: null,
      procStartTime,
      firstStatSampledAt,
      lastStatSampledAt,
      startProcSeen,
      startProcIsActivity,
      startProcActivity,
      startProcTs,
      firstDisplayClaimedId: null,
      firstDisplayClaimedTs: null,
    };
    this.adbGens.push(gen);
    if (this.adbGens.length > MAX_TRACKED_GENS) {
      this.adbGens.splice(0, this.adbGens.length - MAX_TRACKED_GENS);
    }
    if (!prev || !this.adbGens.includes(prev) || prev.pid === pid || observedAt >= prev.observedAt) {
      this.currentAdbGen = gen;
    }
    return gen;
  }

  private upgradeClassification(
    run: AppStartupRun,
    candidateType: AppStartupType,
    candidateSource: AppStartupClassificationSource,
  ): void {
    if (candidateType === 'unknown') return;
    if (
      run.type === 'unknown' ||
      CLASSIFICATION_RANK[candidateSource] >= CLASSIFICATION_RANK[run.classificationSource]
    ) {
      run.type = candidateType;
      run.classificationSource = candidateSource;
    }
  }

  /**
   * Appends `entry`, reconciles `Start proc` classification if requested, computes final markers for any
   * evicted unit over the complete observation set, applies the atomic cap eviction to `this.entries`
   * BEFORE emitting any message (so a resyncing client taking a snapshot inside a broadcast never sees a
   * 51-row intermediate state), and then broadcasts authoritative removals (`appStartupRemoved`), only
   * retained `appStartup` rows (never an evicted row), and finalized marker updates.
   */
  private appendAndPublish(entry: TrackedRun, reconcileStartProc = false): AppStartupRun {
    this.entries.push(entry);
    const deferredChanged = reconcileStartProc
      ? this.reconcileStartProcClassifications(entry.run.id, true)
      : [];
    const copy = this.cloneRun(entry.run);
    const { evictedIds, evictedActions } = this.evictIfOverCap();

    if (evictedIds.size > 0) {
      this.options.emit({ type: 'appStartupRemoved', ids: [...evictedIds] });
    }
    if (!evictedIds.has(entry.run.id)) {
      this.options.emit({ type: 'appStartup', run: copy });
      this.notifyListeners(copy);
    }
    for (const changed of deferredChanged) {
      if (!evictedIds.has(changed.run.id)) {
        const changedCopy = this.cloneRun(changed.run);
        this.options.emit({ type: 'appStartup', run: changedCopy });
        this.notifyListeners(changedCopy);
      }
    }
    this.applyMarkerActions(evictedActions);
    this.reconcileMarkers();
    return copy;
  }

  /**
   * Enforces `MAX_STARTUP_RUNS` while evicting associated ADB units (Displayed + AM / Fully drawn partner)
   * together as one unit. Finalizes marker actions for evicted units over the complete observation set
   * before removing rows, and returns those actions to emit AFTER `this.entries` is in its final capped state.
   */
  private evictIfOverCap(): { evictedIds: Set<number>; evictedActions: MarkerAction[] } {
    if (this.entries.length <= MAX_STARTUP_RUNS) {
      return { evictedIds: new Set<number>(), evictedActions: [] };
    }

    const { evicted } = capAppStartupRuns(
      this.entries.map((item) => item.run),
      MAX_STARTUP_RUNS,
    );
    if (evicted.length === 0) {
      return { evictedIds: new Set<number>(), evictedActions: [] };
    }

    const evictedIds = new Set(evicted.map((run) => run.id));
    const evictedActions = this.collectMarkerActions(evictedIds);
    for (let i = 0; i < this.entries.length;) {
      const candidate = this.entries[i]!;
      if (evictedIds.has(candidate.run.id)) {
        if (candidate.sdkKey !== null) this.recordEvictedSdkKey(candidate.sdkKey);
        this.entries.splice(i, 1);
      } else {
        i += 1;
      }
    }
    return { evictedIds, evictedActions };
  }

  private cloneRun(run: AppStartupRun): AppStartupRun {
    return {
      ...run,
      amStart: run.amStart ? { ...run.amStart } : null,
      amWindow: run.amWindow ? { ...run.amWindow } : null,
      phases: [...run.phases],
      milestones: [...run.milestones],
    };
  }

  private publish(entry: TrackedRun): AppStartupRun {
    const copy = this.cloneRun(entry.run);
    this.options.emit({ type: 'appStartup', run: copy });
    this.notifyListeners(copy);
    this.reconcileMarkers();
    return copy;
  }

  private notifyListeners(run: AppStartupRun): void {
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(run);
      } catch {
        // Store subscribers must never break startup tracking.
      }
    }
  }

  /**
   * Reconciles TTID and TTFD timeline markers across all retained entries using `resolveAdbAssociations`
   * so an AM or Fully drawn row associated with a Displayed row produces one marker (never two) regardless
   * of arrival order, and cleared/suppressed markers are removed.
   */
  private reconcileMarkers(onlyIds?: ReadonlySet<number>): void {
    this.applyMarkerActions(this.collectMarkerActions(onlyIds));
  }

  private collectMarkerActions(onlyIds?: ReadonlySet<number>): MarkerAction[] {
    const { associatedAmToDisplayed, associatedFullyDrawnToDisplayed, effectiveById } =
      resolveAdbAssociations(this.entries.map((entry) => entry.run));
    const actions: MarkerAction[] = [];
    for (const entry of this.entries) {
      if (onlyIds && !onlyIds.has(entry.run.id)) continue;
      const suppressed =
        associatedAmToDisplayed.has(entry.run.id) || associatedFullyDrawnToDisplayed.has(entry.run.id);
      const effective = suppressed ? null : (effectiveById.get(entry.run.id) ?? entry.run);

      if (effective !== null && effective.displayedTs !== null && effective.ttidMs !== null) {
        const detail = formatMarkerDetail(effective.source, effective.type, 'TTID', effective.ttidMs);
        const key = `${effective.displayedTs}|${effective.pid ?? ''}|${effective.source}|${detail}`;
        if (entry.lastTtidMarkerKey !== key) {
          entry.lastTtidMarkerKey = key;
          actions.push({
            type: 'upsert',
            event: {
              ts: effective.displayedTs,
              kind: 'startup_ttid',
              pid: effective.pid,
              source: effective.source,
              detail,
              startupRunId: entry.run.id,
            },
          });
        }
      } else if (entry.lastTtidMarkerKey !== null) {
        entry.lastTtidMarkerKey = null;
        actions.push({ type: 'remove', kind: 'startup_ttid', startupRunId: entry.run.id });
      }

      if (effective !== null && effective.fullyDrawnTs !== null && effective.ttfdMs !== null) {
        const detail = formatMarkerDetail(effective.source, effective.type, 'TTFD', effective.ttfdMs);
        const key = `${effective.fullyDrawnTs}|${effective.pid ?? ''}|${effective.source}|${detail}`;
        if (entry.lastTtfdMarkerKey !== key) {
          entry.lastTtfdMarkerKey = key;
          actions.push({
            type: 'upsert',
            event: {
              ts: effective.fullyDrawnTs,
              kind: 'startup_ttfd',
              pid: effective.pid,
              source: effective.source,
              detail,
              startupRunId: entry.run.id,
            },
          });
        }
      } else if (entry.lastTtfdMarkerKey !== null) {
        entry.lastTtfdMarkerKey = null;
        actions.push({ type: 'remove', kind: 'startup_ttfd', startupRunId: entry.run.id });
      }
    }
    return actions;
  }

  private applyMarkerActions(actions: readonly MarkerAction[]): void {
    for (const action of actions) {
      if (action.type === 'upsert') {
        this.options.onMilestone?.(action.event);
      } else {
        this.options.onMilestoneRemoved?.(action.kind, action.startupRunId);
      }
    }
  }
}
