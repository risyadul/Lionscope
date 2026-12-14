import { constants as fsConstants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { AppStartupPhase, AppStartupRun } from '@lionscope/protocol';
import { APP_STARTUP_PHASE_LABELS } from '@lionscope/protocol/insights';
import {
  MAX_SESSION_BYTES,
  MAX_SESSION_STARTUPS,
  createTruncationMarker,
  parseRecordedSessionLine,
  type RecordedSessionHeader,
  type RecordedStartupRecord,
} from '@lionscope/protocol/reports';
import { errorMessage, log } from '../log.ts';
import { buildStartupRecord } from './recordBuilders.ts';
import { selectAdbStartupsToWrite } from './startupSelection.ts';

/**
 * Startup evidence sidecar (`<id>.startup-evidence.json`, outside the public `RecordedSessionV1` files).
 *
 * The recorder holds ADB startup rows until the session stops so the SDK's report of the same launch can replace
 * them. While it holds any, it keeps this sidecar up to date (through the writer queue, after the JSONL lines
 * queued before it) with those raw ADB rows and the SDK runs they are matched against. On stop the rows are
 * resolved, written to the JSONL and the sidecar is removed; after a crash, `recoverStartupEvidence` resolves the
 * same evidence and appends the rows, so an interrupted session keeps its startups (at most the last line lost).
 */
export const STARTUP_EVIDENCE_SUFFIX = '.startup-evidence.json';
const STARTUP_EVIDENCE_VERSION = 1;
/** Bound on each list in the sidecar (the recorder keeps at most this many of each). */
export const MAX_STARTUP_EVIDENCE_RUNS = 4 * MAX_SESSION_STARTUPS;
const MAX_STARTUP_EVIDENCE_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_TEXT_CHARS = 256;
const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
/** Recovered rows matching an existing row within this many ms (same source) are taken as already written. */
const SAME_ROW_AT_MS_TOLERANCE = 1;

export interface StartupEvidence {
  version: typeof STARTUP_EVIDENCE_VERSION;
  adb: AppStartupRun[];
  sdk: AppStartupRun[];
}

export function startupEvidencePath(dir: string, id: string): string {
  return path.join(dir, `${id}${STARTUP_EVIDENCE_SUFFIX}`);
}

/** The sidecar payload for the provisional ADB rows and the SDK runs to match them against, or null when none. */
export function buildStartupEvidence(
  adb: readonly AppStartupRun[],
  sdk: readonly AppStartupRun[],
): StartupEvidence | null {
  if (adb.length === 0) return null;
  const strip = (run: AppStartupRun): AppStartupRun => ({ ...run, milestones: [] });
  return {
    version: STARTUP_EVIDENCE_VERSION,
    adb: adb.slice(-MAX_STARTUP_EVIDENCE_RUNS).map(strip),
    sdk: sdk.slice(-MAX_STARTUP_EVIDENCE_RUNS).map(strip),
  };
}

// ---------------------------------------------------------------------------
// Parsing (the sidecar is local state, but it is still checked field by field before use)
// ---------------------------------------------------------------------------

const STARTUP_TYPES = new Set(['cold', 'warm', 'hot', 'unknown']);
const CLASSIFICATION_SOURCES = new Set([
  'unknown',
  'process_start',
  'sdk_lifecycle',
  'am_start',
  'application_start_info',
]);
const PHASE_KINDS = new Set(Object.keys(APP_STARTUP_PHASE_LABELS));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isNullableNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value);

function parseAmStart(value: unknown): AppStartupRun['amStart'] | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { launchState, thisTimeMs, totalTimeMs, waitTimeMs } = value;
  if (launchState !== null && !(typeof launchState === 'string' && STARTUP_TYPES.has(launchState))) {
    return undefined;
  }
  if (!isNullableNumber(thisTimeMs) || !isNullableNumber(totalTimeMs) || !isNullableNumber(waitTimeMs)) {
    return undefined;
  }
  return {
    launchState: launchState as NonNullable<AppStartupRun['amStart']>['launchState'],
    thisTimeMs,
    totalTimeMs,
    waitTimeMs,
  };
}

function parseWindow(value: unknown): AppStartupRun['amWindow'] | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || !isFiniteNumber(value.before) || !isFiniteNumber(value.after)) return undefined;
  return { before: value.before, after: value.after };
}

function parsePhases(value: unknown): AppStartupPhase[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const phases: AppStartupPhase[] = [];
  for (const phase of value) {
    if (!isRecord(phase) || typeof phase.kind !== 'string' || !PHASE_KINDS.has(phase.kind)) return undefined;
    if (!isFiniteNumber(phase.startMs) || !isFiniteNumber(phase.durationMs)) return undefined;
    phases.push({
      kind: phase.kind as AppStartupPhase['kind'],
      startMs: phase.startMs,
      durationMs: phase.durationMs,
    });
  }
  return phases;
}

function parseRun(value: unknown, source: 'adb' | 'sdk'): AppStartupRun | null {
  if (!isRecord(value) || value.source !== source) return null;
  const amStart = parseAmStart(value.amStart);
  const amWindow = parseWindow(value.amWindow);
  const phases = parsePhases(value.phases);
  if (amStart === undefined || amWindow === undefined || phases === undefined) return null;
  const { id, ts, displayedTs, fullyDrawnTs, pid, processStartTicks, type, classificationSource, activity } =
    value;
  const { ttidMs, ttfdMs, displayedMs, displayedTotalMs, fullyDrawnLogMs } = value;
  if (!Number.isSafeInteger(id) || !isFiniteNumber(ts)) return null;
  if (
    ![displayedTs, fullyDrawnTs, pid, ttidMs, ttfdMs, displayedMs, displayedTotalMs, fullyDrawnLogMs].every(
      isNullableNumber,
    )
  ) {
    return null;
  }
  if (processStartTicks !== undefined && !isNullableNumber(processStartTicks)) return null;
  if (typeof type !== 'string' || !STARTUP_TYPES.has(type)) return null;
  if (typeof classificationSource !== 'string' || !CLASSIFICATION_SOURCES.has(classificationSource))
    return null;
  if (activity !== null && (typeof activity !== 'string' || activity.length > MAX_EVIDENCE_TEXT_CHARS))
    return null;
  return {
    id: id as number,
    ts,
    displayedTs: displayedTs as number | null,
    fullyDrawnTs: fullyDrawnTs as number | null,
    pid: pid as number | null,
    processStartTicks: (processStartTicks as number | null | undefined) ?? null,
    type: type as AppStartupRun['type'],
    classificationSource: classificationSource as AppStartupRun['classificationSource'],
    activity: activity as string | null,
    ttidMs: ttidMs as number | null,
    ttfdMs: ttfdMs as number | null,
    amStart,
    amWindow,
    displayedMs: displayedMs as number | null,
    displayedTotalMs: displayedTotalMs as number | null,
    fullyDrawnLogMs: fullyDrawnLogMs as number | null,
    source,
    phases,
    milestones: [],
  };
}

/** Parses a sidecar payload; any malformed entry rejects the whole file. */
export function parseStartupEvidence(value: unknown): StartupEvidence | null {
  if (!isRecord(value) || value.version !== STARTUP_EVIDENCE_VERSION) return null;
  const { adb, sdk } = value;
  if (!Array.isArray(adb) || !Array.isArray(sdk)) return null;
  if (adb.length > MAX_STARTUP_EVIDENCE_RUNS || sdk.length > MAX_STARTUP_EVIDENCE_RUNS) return null;
  const adbRuns = adb.map((run) => parseRun(run, 'adb'));
  const sdkRuns = sdk.map((run) => parseRun(run, 'sdk'));
  if (adbRuns.some((run) => run === null) || sdkRuns.some((run) => run === null)) return null;
  return {
    version: STARTUP_EVIDENCE_VERSION,
    adb: adbRuns as AppStartupRun[],
    sdk: sdkRuns as AppStartupRun[],
  };
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

async function readEvidence(filePath: string): Promise<StartupEvidence | null> {
  const handle = await open(filePath, fsConstants.O_RDONLY | NOFOLLOW_FLAG).catch(() => null);
  if (!handle) return null;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_STARTUP_EVIDENCE_BYTES) return null;
    return parseStartupEvidence(JSON.parse(await handle.readFile({ encoding: 'utf8' })));
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isAlreadyRecorded(
  record: RecordedStartupRecord,
  existing: readonly RecordedStartupRecord[],
): boolean {
  return existing.some(
    (row) =>
      row.source === record.source &&
      Math.abs(row.atMs - record.atMs) <= SAME_ROW_AT_MS_TOLERANCE &&
      (record.source === 'sdk' || row.ttidMs === record.ttidMs),
  );
}

/**
 * Appends the startups a crashed recording still held as evidence (`<id>.startup-evidence.json`) to its JSONL:
 * the SDK runs and the ADB rows `selectAdbStartupsToWrite` keeps, skipping rows already in the file (so running
 * it twice is harmless), within the session's startup and byte bounds, after dropping a torn last line. Removes
 * the sidecar afterwards. Returns the number of startup rows appended.
 */
export async function recoverStartupEvidence(dir: string, header: RecordedSessionHeader): Promise<number> {
  const evidencePath = startupEvidencePath(dir, header.id);
  const evidence = await readEvidence(evidencePath);
  if (!evidence) {
    await unlink(evidencePath).catch(() => undefined);
    return 0;
  }

  const jsonlPath = path.join(dir, `${header.id}.jsonl`);
  const handle = await open(jsonlPath, fsConstants.O_RDWR | NOFOLLOW_FLAG);
  let appended = 0;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_SESSION_BYTES) return 0;
    let text = await handle.readFile({ encoding: 'utf8' });
    const lastNewline = text.lastIndexOf('\n');
    if (text.length > 0 && lastNewline !== text.length - 1) {
      // A torn last line (the process died mid-write): drop it so appended lines stay valid.
      text = text.slice(0, lastNewline + 1);
      await handle.truncate(Buffer.byteLength(text, 'utf8'));
    }

    const existing: RecordedStartupRecord[] = [];
    let hasStartupTruncation = false;
    text.split('\n').forEach((line, index) => {
      if (line.length === 0) return;
      const parsed = parseRecordedSessionLine(line, index + 1);
      if (!parsed.ok) return;
      if (parsed.value.type === 'startup') existing.push(parsed.value);
      if (parsed.value.type === 'truncated' && parsed.value.reason === 'max_startups')
        hasStartupTruncation = true;
    });

    const { toWrite } = selectAdbStartupsToWrite(evidence.adb, evidence.sdk);
    const candidates = [...evidence.sdk, ...toWrite]
      .map((run) => buildStartupRecord(run, header.startedAt))
      .sort((a, b) => a.atMs - b.atMs);

    let bytes = Buffer.byteLength(text, 'utf8');
    let count = existing.length;
    let out = '';
    for (const record of candidates) {
      if (isAlreadyRecorded(record, existing)) continue;
      if (count >= MAX_SESSION_STARTUPS) {
        if (!hasStartupTruncation) {
          const marker = `${JSON.stringify(createTruncationMarker('max_startups', Math.max(0, record.atMs)))}\n`;
          if (bytes + Buffer.byteLength(marker, 'utf8') <= MAX_SESSION_BYTES) {
            out += marker;
            bytes += Buffer.byteLength(marker, 'utf8');
          }
          hasStartupTruncation = true;
        }
        break;
      }
      const line = `${JSON.stringify(record)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (bytes + lineBytes > MAX_SESSION_BYTES) break;
      if (!parseRecordedSessionLine(line.slice(0, -1), 1).ok) continue;
      out += line;
      bytes += lineBytes;
      count += 1;
      existing.push(record);
      appended += 1;
    }
    if (out.length > 0) await handle.write(out, Buffer.byteLength(text, 'utf8'), 'utf8');
  } catch (error) {
    log.warn(`Failed to recover startups of interrupted session ${header.id}: ${errorMessage(error)}`);
    return appended;
  } finally {
    await handle.close().catch(() => undefined);
  }
  await unlink(evidencePath).catch(() => undefined);
  return appended;
}
