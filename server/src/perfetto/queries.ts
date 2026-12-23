import { redactFreeText } from '@lionscope/protocol/insights';
import { sanitizeSingleLine } from '@lionscope/protocol/reports';
import { isValidPackageName } from '@lionscope/protocol';
import { evaluatePerfettoApiSupport } from './apiSupport.ts';
import { PerfettoError } from './errors.ts';

/** Max in-memory bytes for extracted rows of a single parsed capture (ADR 0005). */
export const MAX_PARSED_CAPTURE_BYTES = 8 * 1024 * 1024;

/** Per-section SQL `LIMIT`s enforced by `buildPerfettoQuerySql`. */
export const PERFETTO_SLICES_LIMIT = 20_000;
export const PERFETTO_THREAD_STATES_LIMIT = 20_000;
export const PERFETTO_FRAME_TIMELINE_LIMIT = 10_000;
export const PERFETTO_CPU_FRAMES_LIMIT = 10_000;
export const PERFETTO_GC_LIMIT = 2_000;
export const PERFETTO_GC_WAITS_LIMIT = 2_000;

export const SECTION_MARKER = '__lionscope_section__';

export interface QueryBuildOptions {
  packageName: string;
  /** Session app PID; preferred over package name because a relaunch produces two upids with the same name. */
  pid: number | null;
  apiLevel: number;
}

export interface PerfettoTargetProcess {
  readonly upid: number;
  readonly pid: number;
  readonly processName: string;
  readonly matchedByPid: boolean;
  readonly mainUtid: number | null;
}

export interface PerfettoClockBounds {
  readonly traceStartNs: string | null;
  readonly traceEndNs: string | null;
  readonly traceStartMonoNs: string | null;
  readonly traceEndMonoNs: string | null;
  readonly traceStartRealtimeNs: string | null;
  readonly traceEndRealtimeNs: string | null;
}

export interface PerfettoSliceRow {
  readonly id: number;
  readonly tsNs: string;
  readonly monoNs: string | null;
  readonly durNs: string;
  readonly depth: number;
  readonly parentId: number | null;
  readonly name: string;
  readonly utid: number;
  readonly tid: number;
  readonly threadName: string;
}

export interface PerfettoThreadStateRow {
  readonly tsNs: string;
  readonly monoNs: string | null;
  readonly durNs: string;
  readonly state: string;
  readonly ioWait: boolean | null;
  readonly blockedFunction: string | null;
}

export interface PerfettoFrameTimelineRow {
  readonly tsNs: string;
  readonly monoNs: string | null;
  readonly durNs: string;
  readonly token: string;
  readonly jankType: string;
  readonly presentType: string;
  readonly appJank: boolean;
  readonly sfJank: boolean;
}

export interface PerfettoCpuFrameRow {
  readonly frameId: number;
  readonly tsNs: string;
  readonly monoNs: string | null;
  readonly durNs: string;
  readonly doFrameId: number | null;
  readonly drawFrameId: number | null;
  readonly uiThreadUtid: number | null;
  readonly renderThreadUtid: number | null;
}

export interface PerfettoSurfaceFlingerCounter {
  readonly name: string;
  readonly minVal: number;
  readonly maxVal: number;
  readonly sampleCount: number;
}

export interface PerfettoGcEventRow {
  readonly gcTsNs: string;
  readonly monoNs: string | null;
  readonly gcDurNs: string;
  readonly gcType: string;
  readonly reclaimedMb: number | null;
  readonly gcRunningDurNs: string | null;
}

export interface PerfettoGcWaitRow {
  readonly tsNs: string;
  readonly monoNs: string | null;
  readonly durNs: string;
  readonly name: string;
}

const COMPOSE_LIMIT = 2000;
export interface ComposeSlice {
  monoNs: string | null;
  durNs: string;
  name: string;
  recomposition: boolean;
  skipped: boolean | null;
  recompositionCount: number | null;
}

export function composeSummary(rows: readonly ComposeSlice[]) {
  return {
    sliceCount: rows.length,
    recompositionSlices: rows.filter((r) => r.recomposition).length,
    skippedSlices: rows.filter((r) => r.skipped).length,
    durationMs: rows.reduce((sum, r) => sum + Number(r.durNs) / 1e6, 0),
  };
}

export interface ParsedSystemTrace {
  readonly composeSlices?: readonly ComposeSlice[];
  readonly target: PerfettoTargetProcess | null;
  readonly bounds: PerfettoClockBounds;
  readonly slices: readonly PerfettoSliceRow[];
  readonly threadStates: readonly PerfettoThreadStateRow[];
  readonly frameTimeline: readonly PerfettoFrameTimelineRow[];
  readonly cpuFrames: readonly PerfettoCpuFrameRow[];
  readonly vsyncPeriodNs: number | null;
  readonly vsyncSampleCount: number;
  readonly surfaceFlingerCounters: readonly PerfettoSurfaceFlingerCounter[];
  readonly gcEvents: readonly PerfettoGcEventRow[];
  readonly gcWaits: readonly PerfettoGcWaitRow[];
  readonly frameTimelineQueried: boolean;
  readonly estimatedBytes: number;
  readonly truncated: boolean;
}

function sectionSql(name: string): string {
  return `SELECT '${SECTION_MARKER}' AS __ls_marker, '${name}' AS section;`;
}

/**
 * Builds the version-tolerant PerfettoSQL script executed in one shot by `trace_processor_shell`.
 * - Resolves the app process by session PID first (falling back to package name only if absent).
 * - Skips `actual_frame_timeline_slice` on API 29–30 where FrameTimeline does not exist.
 * - Matches SurfaceFlinger counters with GLOB patterns (`HW_VSYNC*`, `*FrameMissed*`) to cover
 *   API 29 (`HW_VSYNC_0` / `FrameMissed`) and API 30+ (`HW_VSYNC_<display>` / `PrevFrameMissed`).
 */
export function buildPerfettoQuerySql(options: QueryBuildOptions): string {
  if (!isValidPackageName(options.packageName)) {
    throw new PerfettoError('capture_failed', `Invalid package name for trace query: ${options.packageName}`);
  }
  const pid = options.pid;
  if (pid !== null && (!Number.isInteger(pid) || pid <= 0)) {
    throw new PerfettoError('capture_failed', `Invalid PID for trace query: ${String(pid)}`);
  }
  const support = evaluatePerfettoApiSupport(options.apiLevel);

  const procSelect =
    pid !== null
      ? [
          `SELECT upid, pid, name AS process_name, 1 AS matched_by_pid FROM process WHERE pid = ${pid}`,
          'UNION ALL',
          `SELECT upid, pid, name AS process_name, 0 AS matched_by_pid FROM process WHERE name = '${options.packageName}'`,
          'ORDER BY matched_by_pid DESC, upid DESC LIMIT 1',
        ].join('\n')
      : `SELECT upid, pid, name AS process_name, 0 AS matched_by_pid FROM process WHERE name = '${options.packageName}' ORDER BY upid DESC LIMIT 1`;

  const statements: string[] = [
    'INCLUDE PERFETTO MODULE slices.with_context;',
    'INCLUDE PERFETTO MODULE android.frames.timeline;',
    'INCLUDE PERFETTO MODULE android.garbage_collection;',
    ...(support.frameTimeline ? ['INCLUDE PERFETTO MODULE android.frames.jank_type;'] : []),
    `CREATE PERFETTO TABLE _ls_target_proc AS\n${procSelect};`,
    `CREATE PERFETTO TABLE _ls_target AS
SELECT
  p.upid,
  p.pid,
  p.process_name,
  p.matched_by_pid,
  (
    SELECT t.utid
    FROM thread t
    WHERE t.upid = p.upid
    ORDER BY (t.is_main_thread = 1) DESC, (t.tid = p.pid) DESC, t.utid ASC
    LIMIT 1
  ) AS main_utid
FROM _ls_target_proc p;`,

    sectionSql('target'),
    'SELECT upid, pid, process_name, matched_by_pid, main_utid FROM _ls_target;',

    sectionSql('bounds'),
    `SELECT
  trace_start() AS trace_start_ns,
  trace_end() AS trace_end_ns,
  to_monotonic(trace_start()) AS trace_start_mono_ns,
  to_monotonic(trace_end()) AS trace_end_mono_ns,
  to_realtime(trace_start()) AS trace_start_realtime_ns,
  to_realtime(trace_end()) AS trace_end_realtime_ns;`,

    sectionSql('compose_slices'),
    `SELECT to_monotonic(t.ts) AS mono_ns, t.dur, substr(t.name,1,200) AS name,
  coalesce(extract_arg(s.arg_set_id,'compose.recomposition_count'),extract_arg(s.arg_set_id,'recomposition_count')) AS recomposition_count,
  coalesce(extract_arg(s.arg_set_id,'compose.skipped'),extract_arg(s.arg_set_id,'skipped')) AS skipped
FROM thread_slice t JOIN slice s ON s.id=t.id
WHERE t.upid=(SELECT upid FROM _ls_target) AND t.dur>=0
 AND (t.name GLOB 'androidx.compose.*' OR t.name GLOB 'Compose:*'
 OR t.name GLOB 'Recomposer:*' OR t.name GLOB '*.* (*kt:*' OR t.name GLOB '*.* (*kt)')
ORDER BY t.ts LIMIT ${COMPOSE_LIMIT};`,

    sectionSql('slices'),
    `SELECT id, ts, to_monotonic(ts) AS mono_ns, dur, depth, parent_id, name, utid, tid, thread_name
FROM thread_slice
WHERE upid = (SELECT upid FROM _ls_target)
ORDER BY ts
LIMIT ${PERFETTO_SLICES_LIMIT};`,

    sectionSql('thread_states'),
    `SELECT ts, to_monotonic(ts) AS mono_ns, dur, state, io_wait, blocked_function
FROM thread_state
WHERE utid = (SELECT main_utid FROM _ls_target)
ORDER BY ts
LIMIT ${PERFETTO_THREAD_STATES_LIMIT};`,
  ];

  if (support.frameTimeline) {
    statements.push(
      sectionSql('frame_timeline'),
      `SELECT
  ts,
  to_monotonic(ts) AS mono_ns,
  dur,
  name AS token,
  jank_type,
  present_type,
  android_is_app_jank_type(jank_type) AS app_jank,
  android_is_sf_jank_type(jank_type) AS sf_jank
FROM actual_frame_timeline_slice
WHERE upid = (SELECT upid FROM _ls_target)
ORDER BY ts
LIMIT ${PERFETTO_FRAME_TIMELINE_LIMIT};`,
    );
  }

  statements.push(
    sectionSql('cpu_frames'),
    `SELECT
  frame_id,
  ts,
  to_monotonic(ts) AS mono_ns,
  dur,
  do_frame_id,
  draw_frame_id,
  ui_thread_utid,
  render_thread_utid
FROM android_frames
WHERE upid = (SELECT upid FROM _ls_target)
ORDER BY ts
LIMIT ${PERFETTO_CPU_FRAMES_LIMIT};`,

    sectionSql('vsync'),
    `WITH vsync_ticks AS (
  SELECT c.ts, c.ts - LAG(c.ts) OVER (PARTITION BY t.id ORDER BY c.ts) AS delta_ns
  FROM counter c
  JOIN counter_track t ON c.track_id = t.id
  WHERE t.name GLOB 'HW_VSYNC*' AND t.name NOT GLOB '*_on'
)
SELECT CAST(AVG(delta_ns) AS INT) AS vsync_period_ns, COUNT(*) AS sample_count
FROM vsync_ticks
WHERE delta_ns BETWEEN 4000000 AND 50000000;`,

    sectionSql('sf_counters'),
    `SELECT t.name, MIN(c.value) AS min_val, MAX(c.value) AS max_val, COUNT(*) AS sample_count
FROM counter c
JOIN counter_track t ON c.track_id = t.id
WHERE t.name GLOB '*FrameMissed*'
GROUP BY t.name
ORDER BY t.name;`,

    sectionSql('gc'),
    `SELECT
  gc_ts,
  to_monotonic(gc_ts) AS mono_ns,
  gc_dur,
  gc_type,
  reclaimed_mb,
  gc_running_dur
FROM android_garbage_collection_events
WHERE upid = (SELECT upid FROM _ls_target)
ORDER BY gc_ts
LIMIT ${PERFETTO_GC_LIMIT};`,

    sectionSql('gc_waits'),
    `SELECT ts, to_monotonic(ts) AS mono_ns, dur, name
FROM thread_slice
WHERE utid = (SELECT main_utid FROM _ls_target)
  AND (name GLOB 'WaitForGcToComplete*' OR name GLOB '*SuspendAll*' OR name GLOB 'Lock contention*')
ORDER BY ts
LIMIT ${PERFETTO_GC_WAITS_LIMIT};`,
  );

  return `${statements.join('\n')}\n`;
}

/** Parses RFC-4180 CSV text into rows of string cells (handling quoted fields, escaped quotes, and embedded newlines). */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        cell += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
      i += 1;
    } else if (ch === '\r') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
      i += text[i + 1] === '\n' ? 2 : 1;
    } else if (ch === '\n') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
      i += 1;
    } else {
      cell += ch;
      i += 1;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

type CsvRecord = Record<string, string>;

/** Splits multi-statement `trace_processor_shell --format csv` output by `__lionscope_section__` markers. */
export function splitCsvSections(csvOutput: string): Map<string, CsvRecord[]> {
  const allRows = parseCsvRows(csvOutput);
  const sections = new Map<string, CsvRecord[]>();
  let currentSection: string | null = null;
  let currentHeaders: string[] | null = null;
  let expectingMarkerRow = false;

  for (const row of allRows) {
    if (row.length === 1 && row[0] === '') continue;

    if (row.length === 2 && row[0] === '__ls_marker' && row[1] === 'section') {
      expectingMarkerRow = true;
      currentSection = null;
      currentHeaders = null;
      continue;
    }

    if (expectingMarkerRow) {
      expectingMarkerRow = false;
      if (row.length === 2 && row[0] === SECTION_MARKER && row[1]) {
        currentSection = row[1];
        if (!sections.has(currentSection)) sections.set(currentSection, []);
      }
      continue;
    }

    if (currentSection === null) continue;

    if (currentHeaders === null) {
      currentHeaders = row;
      continue;
    }

    const record: CsvRecord = {};
    for (let c = 0; c < currentHeaders.length; c++) {
      record[currentHeaders[c]!] = row[c] ?? '';
    }
    sections.get(currentSection)!.push(record);
  }

  return sections;
}

const NULL_CELL = new Set(['', '[NULL]', 'NULL', 'null']);

function nullableString(value: string | undefined): string | null {
  if (value === undefined || NULL_CELL.has(value)) return null;
  return value;
}

function nullableInt(value: string | undefined): number | null {
  const clean = nullableString(value);
  if (clean === null) return null;
  const parsed = Number(clean);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function nullableNumber(value: string | undefined): number | null {
  const clean = nullableString(value);
  if (clean === null) return null;
  const parsed = Number(clean);
  return Number.isFinite(parsed) ? parsed : null;
}

function nullableBool(value: string | undefined): boolean | null {
  const clean = nullableString(value);
  if (clean === null) return null;
  if (clean === '1' || clean === 'true') return true;
  if (clean === '0' || clean === 'false') return false;
  return null;
}

function decimalIntString(value: string | undefined): string | null {
  const clean = nullableString(value);
  if (clean === null) return null;
  return /^-?\d+$/.test(clean) ? clean : null;
}

function estimateRowBytes(row: object): number {
  return Buffer.byteLength(JSON.stringify(row), 'utf8') + 32;
}

/**
 * Parses the multi-section CSV output from `trace_processor_shell` into bounded in-memory rows
 * (at most `maxBytes`, defaulting to 8 MB per ADR 0005).
 */
export function parsePerfettoQueryOutput(
  csvOutput: string,
  options: { frameTimelineQueried: boolean; maxBytes?: number },
): ParsedSystemTrace {
  const maxBytes = options.maxBytes ?? MAX_PARSED_CAPTURE_BYTES;
  const sections = splitCsvSections(csvOutput);
  let estimatedBytes = 0;
  let truncated = false;

  const canKeep = (row: object): boolean => {
    const size = estimateRowBytes(row);
    if (estimatedBytes + size > maxBytes) {
      truncated = true;
      return false;
    }
    estimatedBytes += size;
    return true;
  };

  const targetRow = sections.get('target')?.[0];
  let target: PerfettoTargetProcess | null = null;
  if (targetRow) {
    const upid = nullableInt(targetRow.upid);
    const pid = nullableInt(targetRow.pid);
    if (upid !== null && pid !== null) {
      target = {
        upid,
        pid,
        processName: nullableString(targetRow.process_name) ?? '',
        matchedByPid: targetRow.matched_by_pid === '1',
        mainUtid: nullableInt(targetRow.main_utid),
      };
    }
  }

  const boundsRow = sections.get('bounds')?.[0];
  const bounds: PerfettoClockBounds = {
    traceStartNs: decimalIntString(boundsRow?.trace_start_ns),
    traceEndNs: decimalIntString(boundsRow?.trace_end_ns),
    traceStartMonoNs: decimalIntString(boundsRow?.trace_start_mono_ns),
    traceEndMonoNs: decimalIntString(boundsRow?.trace_end_mono_ns),
    traceStartRealtimeNs: decimalIntString(boundsRow?.trace_start_realtime_ns),
    traceEndRealtimeNs: decimalIntString(boundsRow?.trace_end_realtime_ns),
  };

  const composeSlices: ComposeSlice[] = [];
  const composeRows = sections.get('compose_slices') ?? [];
  if (composeRows.length >= COMPOSE_LIMIT) truncated = true;
  for (const row of composeRows.slice(0, COMPOSE_LIMIT)) {
    const durNs = decimalIntString(row.dur);
    if (!durNs || !Number.isSafeInteger(Number(durNs)) || Number(durNs) < 0) continue;
    const name = sanitizeSingleLine(redactFreeText((row.name ?? '').slice(0, 200)), 160);
    const recompositionCount = nullableInt(row.recomposition_count);
    const item: ComposeSlice = {
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      name,
      recomposition: /recompos/i.test(name) || (recompositionCount ?? 0) > 0,
      skipped: nullableBool(row.skipped),
      recompositionCount,
    };
    if (!canKeep(item)) break;
    composeSlices.push(item);
  }
  const slices: PerfettoSliceRow[] = [];
  for (const row of sections.get('slices') ?? []) {
    const id = nullableInt(row.id);
    const tsNs = decimalIntString(row.ts);
    const durNs = decimalIntString(row.dur);
    const utid = nullableInt(row.utid);
    if (id === null || tsNs === null || durNs === null || utid === null) continue;
    const item: PerfettoSliceRow = {
      id,
      tsNs,
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      depth: nullableInt(row.depth) ?? 0,
      parentId: nullableInt(row.parent_id),
      name: nullableString(row.name) ?? '',
      utid,
      tid: nullableInt(row.tid) ?? 0,
      threadName: nullableString(row.thread_name) ?? '',
    };
    if (!canKeep(item)) break;
    slices.push(item);
  }

  const threadStates: PerfettoThreadStateRow[] = [];
  for (const row of sections.get('thread_states') ?? []) {
    const tsNs = decimalIntString(row.ts);
    const durNs = decimalIntString(row.dur);
    if (tsNs === null || durNs === null) continue;
    const item: PerfettoThreadStateRow = {
      tsNs,
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      state: nullableString(row.state) ?? '',
      ioWait: nullableBool(row.io_wait),
      blockedFunction: nullableString(row.blocked_function),
    };
    if (!canKeep(item)) break;
    threadStates.push(item);
  }

  const frameTimeline: PerfettoFrameTimelineRow[] = [];
  for (const row of sections.get('frame_timeline') ?? []) {
    const tsNs = decimalIntString(row.ts);
    const durNs = decimalIntString(row.dur);
    if (tsNs === null || durNs === null) continue;
    const item: PerfettoFrameTimelineRow = {
      tsNs,
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      token: nullableString(row.token) ?? '',
      jankType: nullableString(row.jank_type) ?? '',
      presentType: nullableString(row.present_type) ?? '',
      appJank: nullableBool(row.app_jank) === true,
      sfJank: nullableBool(row.sf_jank) === true,
    };
    if (!canKeep(item)) break;
    frameTimeline.push(item);
  }

  const cpuFrames: PerfettoCpuFrameRow[] = [];
  for (const row of sections.get('cpu_frames') ?? []) {
    const frameId = nullableInt(row.frame_id);
    const tsNs = decimalIntString(row.ts);
    const durNs = decimalIntString(row.dur);
    if (frameId === null || tsNs === null || durNs === null) continue;
    const item: PerfettoCpuFrameRow = {
      frameId,
      tsNs,
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      doFrameId: nullableInt(row.do_frame_id),
      drawFrameId: nullableInt(row.draw_frame_id),
      uiThreadUtid: nullableInt(row.ui_thread_utid),
      renderThreadUtid: nullableInt(row.render_thread_utid),
    };
    if (!canKeep(item)) break;
    cpuFrames.push(item);
  }

  const vsyncRow = sections.get('vsync')?.[0];
  const vsyncPeriodNs = nullableInt(vsyncRow?.vsync_period_ns);
  const vsyncSampleCount = nullableInt(vsyncRow?.sample_count) ?? 0;

  const surfaceFlingerCounters: PerfettoSurfaceFlingerCounter[] = [];
  for (const row of sections.get('sf_counters') ?? []) {
    const name = nullableString(row.name);
    const minVal = nullableNumber(row.min_val);
    const maxVal = nullableNumber(row.max_val);
    if (name === null || minVal === null || maxVal === null) continue;
    const item: PerfettoSurfaceFlingerCounter = {
      name,
      minVal,
      maxVal,
      sampleCount: nullableInt(row.sample_count) ?? 0,
    };
    if (!canKeep(item)) break;
    surfaceFlingerCounters.push(item);
  }

  const gcEvents: PerfettoGcEventRow[] = [];
  for (const row of sections.get('gc') ?? []) {
    const gcTsNs = decimalIntString(row.gc_ts);
    const gcDurNs = decimalIntString(row.gc_dur);
    if (gcTsNs === null || gcDurNs === null) continue;
    const item: PerfettoGcEventRow = {
      gcTsNs,
      monoNs: decimalIntString(row.mono_ns),
      gcDurNs,
      gcType: nullableString(row.gc_type) ?? '',
      reclaimedMb: nullableNumber(row.reclaimed_mb),
      gcRunningDurNs: decimalIntString(row.gc_running_dur),
    };
    if (!canKeep(item)) break;
    gcEvents.push(item);
  }

  const gcWaits: PerfettoGcWaitRow[] = [];
  for (const row of sections.get('gc_waits') ?? []) {
    const tsNs = decimalIntString(row.ts);
    const durNs = decimalIntString(row.dur);
    if (tsNs === null || durNs === null) continue;
    const item: PerfettoGcWaitRow = {
      tsNs,
      monoNs: decimalIntString(row.mono_ns),
      durNs,
      name: nullableString(row.name) ?? '',
    };
    if (!canKeep(item)) break;
    gcWaits.push(item);
  }

  return {
    target,
    bounds,
    composeSlices,
    slices,
    threadStates,
    frameTimeline,
    cpuFrames,
    vsyncPeriodNs,
    vsyncSampleCount,
    surfaceFlingerCounters,
    gcEvents,
    gcWaits,
    frameTimelineQueried: options.frameTimelineQueried,
    estimatedBytes,
    truncated,
  };
}
