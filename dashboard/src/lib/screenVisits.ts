/**
 * Client types and pure helpers for the ADR 0005 per-screen visit HTTP APIs:
 *   GET /api/screens/visits
 *   GET /api/screens/visits/:id/summary
 *   GET /api/screens/visits/:id/timeline
 */
import type {
  HttpExchange,
  HttpExchangeState,
  HttpFailure,
  ScreenRef,
  SdkSpanRef,
  SpanKind,
} from '@lionscope/protocol/wire';
import type {
  PerfettoSlowFramePhase,
  PerfettoThreadState,
  ScreenSummary,
  SpanAttribution,
} from '@lionscope/protocol/insights';

export type WindowParam = '1m' | '5m' | '10m';

export interface ScreenVisitListItem {
  id: number;
  sdkVisitId: number | null;
  screen: ScreenRef;
  enterTs: number;
  exitTs: number | null;
  enteredAt: string;
  exitedAt: string | null;
  enterMonoNs: string | null;
  exitMonoNs: string | null;
  durationMs: number | null;
  ongoing: boolean;
  approximate: boolean;
  legacySdk: boolean;
  headline: string;
  timeToReadyMs: number | null;
  timeToReadyConfidence: 'measured' | 'sampled' | 'approximate';
  blockedMs: number | null;
  jankPercent: number | null;
  requestCount: number;
  dbQueryCount: number;
  spanCount: number;
}

export interface ScreenVisitsResponse {
  total: number;
  returned: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  visits: ScreenVisitListItem[];
  permissions?: {
    networkBodies: boolean;
    storageRead: boolean;
  };
}

export interface VisitHttpSummary {
  id: number;
  startedAt?: string;
  method: string;
  url: string;
  host?: string;
  path?: string;
  state?: HttpExchangeState;
  status: number | null;
  headersMs?: number | null;
  durationMs: number | null;
  requestSize?: number | null;
  responseSize?: number | null;
  responseType?: string | null;
  mockId?: string | null;
  error?: HttpFailure | null;
  screen?: string | null;
  lib?: string;
  startup?: true;
}

export interface VisitMethodStatsSummary {
  truncated: boolean;
  calls?: number;
  probeNsPerCall?: number;
  untracked?: number;
  rows: {
    lib: string;
    library?: { displayName: string; isThirdParty: boolean; kind?: string };
    method?: string;
    count: number;
    totalMs: number | null;
    maxMs: number | null;
  }[];
}

export type PerfettoJankSource = 'frame_timeline' | 'sdk_frame_metrics' | 'sdk_only';
export type NormalizedThreadState = 'running' | 'runnable' | 'sleeping' | 'io_wait';
export type TimelineJankCategory = 'app' | 'surfaceflinger' | 'other';

export interface VisitSummaryPerfettoMeta {
  captureId: string;
  apiLevel: number;
  jankSource: PerfettoJankSource;
  exportUrl: string;
  exportNotice: string;
  vsyncPeriodMs: number | null;
  approximate: boolean;
  truncated: boolean;
  truncatedSections: readonly string[];
  window: {
    startOffsetMs: number;
    endOffsetMs: number;
  };
}

export interface TimelineJankFrame {
  token: string;
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  jankType: string;
  presentType: string;
  appJank: boolean;
  sfJank: boolean;
  category: TimelineJankCategory;
}

export interface TimelineCpuFramePhase {
  name: string;
  normalizedPhase: string;
  thread: 'ui' | 'render';
  startOffsetMs: number;
  durationMs: number;
}

export interface TimelineSlowCpuFrame {
  frameId: number;
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  phases: readonly TimelineCpuFramePhase[];
}

export interface TimelineThreadStateSegment {
  startOffsetMs: number;
  durationMs: number;
  state: NormalizedThreadState;
  rawState: string;
  blockedFunction?: string;
}

export interface TimelineGcEvent {
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  pauseMs: number | null;
  kind: string;
  freedBytes: number | null;
}

export interface TimelineGcWait {
  monoNs: string;
  startOffsetMs: number;
  durationMs: number;
  name: string;
}

export interface VisitTimelinePerfetto {
  captureId: string;
  apiLevel: number;
  jankSource: PerfettoJankSource;
  exportUrl: string;
  exportNotice: string;
  vsyncPeriodMs: number | null;
  approximate: boolean;
  truncated: boolean;
  truncatedSections: readonly string[];
  window: {
    startOffsetMs: number;
    endOffsetMs: number;
  };
  frameTimeline: {
    totalFrames: number;
    appJankFrames: number;
    surfaceFlingerJankFrames: number;
    otherJankFrames: number;
    truncated: boolean;
    jankFrames: readonly TimelineJankFrame[];
  } | null;
  cpuFrames: {
    totalFrames: number;
    slowCpuFrames: number;
    vsyncPeriodMs: number;
    vsyncPeriodEstimated: boolean;
    truncated: boolean;
    phases: readonly PerfettoSlowFramePhase[];
    slowFrames: readonly TimelineSlowCpuFrame[];
  } | null;
  threadState: {
    summary: PerfettoThreadState;
    truncated: boolean;
    segments: readonly TimelineThreadStateSegment[];
  } | null;
  gcEvents: readonly TimelineGcEvent[];
  gcEventsTruncated: boolean;
  gcWaits: readonly TimelineGcWait[];
  gcWaitsTruncated: boolean;
}

export interface ScreenVisitSummaryResponse extends ScreenSummary {
  visit: ScreenSummary['visit'] & {
    sdkVisitId: number | null;
    enteredAt: string;
    exitedAt: string | null;
    approximate: boolean;
  };
  requestsTotal: number;
  requestsTruncated: boolean;
  requests: VisitHttpSummary[];
  methodStats?: VisitMethodStatsSummary | null;
  perfetto?: VisitSummaryPerfettoMeta;
  bodiesAvailable: boolean;
  dbLabelsAvailable: boolean;
  dbLabelsNote?: string;
}

export interface TimelineSpanItem {
  seqId: number;
  id: number;
  parent: number | null;
  kind: SpanKind;
  name: string;
  labelHidden?: true;
  lib: string;
  thirdParty: boolean;
  libraryKind?: string;
  libraryDisplayName?: string;
  thread: 'main' | number;
  startNs: string;
  durNs: string;
  startOffsetMs: number | null;
  ts: number;
  startedAt: string;
  durationMs: number | null;
  selfMs: number | null;
  attribution: SpanAttribution;
  ownWork: boolean;
  confidence: 'measured' | 'sampled' | 'approximate';
  carriedOver: boolean;
  approximate: boolean;
  sectioned?: true;
  startup?: true;
  async?: true;
  ref?: SdkSpanRef;
  http?: VisitHttpSummary;
}

export interface ScreenVisitTimelineResponse {
  visit: {
    id: number;
    sdkVisitId: number | null;
    screen: ScreenRef;
    enterTs: number;
    exitTs: number | null;
    enteredAt: string;
    exitedAt: string | null;
    enterMonoNs: string | null;
    exitMonoNs: string | null;
    durationMs: number | null;
    ongoing: boolean;
    approximate: boolean;
  };
  note?: string;
  totalSpans: number;
  matchedSpans: number;
  returnedSpans: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  threads: ('main' | number)[];
  kinds: Partial<Record<SpanKind, number>>;
  spans: TimelineSpanItem[];
  perfetto?: VisitTimelinePerfetto;
  bodiesAvailable: boolean;
  dbLabelsAvailable: boolean;
  dbLabelsNote?: string;
}

export type ThreadFilterValue = 'all' | 'main' | 'background' | number;

export interface TimelineFilters {
  kind: 'all' | SpanKind;
  thread: ThreadFilterValue;
  thirdPartyOnly: boolean;
  minDurationMs: number;
  lib: string;
  includeBackground: boolean;
}

export const DEFAULT_TIMELINE_FILTERS: TimelineFilters = {
  kind: 'all',
  thread: 'all',
  thirdPartyOnly: false,
  minDurationMs: 0,
  lib: '',
  // Approved default #2: background spans shown by default with dashed style.
  includeBackground: true,
};

export interface SpanKindMeta {
  code: string;
  label: string;
  hueVar: string;
}

export const SPAN_KIND_META: Readonly<Record<SpanKind, SpanKindMeta>> = {
  lifecycle: { code: 'LC', label: 'Lifecycle', hueVar: 'var(--span-lifecycle)' },
  inflate: { code: 'INF', label: 'Inflate', hueVar: 'var(--span-inflate)' },
  compose: { code: 'CMP', label: 'Compose', hueVar: 'var(--span-compose)' },
  api: { code: 'API', label: 'API', hueVar: 'var(--span-api)' },
  db: { code: 'DB', label: 'DB', hueVar: 'var(--span-db)' },
  image: { code: 'IMG', label: 'Image', hueVar: 'var(--span-image)' },
  task: { code: 'TSK', label: 'Task', hueVar: 'var(--span-task)' },
  message: { code: 'MSG', label: 'Message', hueVar: 'var(--span-message)' },
  method: { code: 'MTH', label: 'Method', hueVar: 'var(--span-method)' },
  custom: { code: 'CST', label: 'Custom', hueVar: 'var(--span-custom)' },
};

export const FILTERABLE_SPAN_KINDS: readonly SpanKind[] = [
  'lifecycle',
  'inflate',
  'compose',
  'api',
  'db',
  'image',
  'task',
  'message',
  'method',
  'custom',
];

export function windowLabelForMs(windowMs: number): WindowParam {
  if (windowMs <= 60_000) return '1m';
  if (windowMs <= 5 * 60_000) return '5m';
  return '10m';
}

export function buildVisitsUrl(options: {
  window?: WindowParam;
  screen?: string;
  limit?: number;
  cursor?: string | null;
}): string {
  const params = new URLSearchParams();
  if (options.window) params.set('window', options.window);
  if (options.screen) params.set('screen', options.screen);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor) params.set('cursor', options.cursor);
  const qs = params.toString();
  return qs ? `/api/screens/visits?${qs}` : '/api/screens/visits';
}

export function buildSummaryUrl(visitId: number): string {
  return `/api/screens/visits/${visitId}/summary?includeMethodStats=true`;
}

export function buildTimelineUrl(
  visitId: number,
  filters: TimelineFilters,
  options: { limit?: number; cursor?: string | null } = {},
): string {
  const params = new URLSearchParams();
  if (filters.kind !== 'all') params.set('kind', filters.kind);
  if (filters.thread !== 'all') params.set('thread', String(filters.thread));
  if (filters.thirdPartyOnly) params.set('thirdParty', 'true');
  if (filters.minDurationMs > 0) params.set('minDurationMs', String(filters.minDurationMs));
  const lib = filters.lib.trim();
  if (lib.length > 0) params.set('lib', lib);
  params.set('includeBackground', filters.includeBackground ? 'true' : 'false');
  params.set('limit', String(options.limit ?? 100));
  if (options.cursor) params.set('cursor', options.cursor);
  return `/api/screens/visits/${visitId}/timeline?${params.toString()}`;
}

export function shortLibraryName(lib: string | undefined | null): string {
  if (!lib || lib === 'app' || lib === 'unknown') return lib || 'app';
  const colon = lib.indexOf(':');
  if (colon > 0 && colon < lib.length - 1) return lib.slice(colon + 1);
  const parts = lib.split('.');
  return parts[parts.length - 1] || lib;
}

export function isHttpError(http: VisitHttpSummary | undefined): boolean {
  if (!http) return false;
  return Boolean(http.error) || (http.status !== null && http.status >= 400);
}

export function spanHueVar(span: Pick<TimelineSpanItem, 'kind' | 'http'>): string {
  if (span.kind === 'api' && isHttpError(span.http)) return 'var(--span-api-err)';
  return SPAN_KIND_META[span.kind].hueVar;
}

export function formatMsCompact(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  if (ms >= 1) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

export function formatClockIso(iso: string | null | undefined): string {
  if (!iso) return '';
  const tIndex = iso.indexOf('T');
  if (tIndex < 0) return iso;
  return iso.slice(tIndex + 1).replace('Z', '');
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function httpDisplayPath(http: VisitHttpSummary): string {
  if (http.path) return http.path;
  try {
    const parsed = new URL(http.url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return http.url;
  }
}

/** Converts a visit-level HTTP summary into a valid `HttpExchange` fallback when WS series lacks it. */
export function httpSummaryToExchange(http: VisitHttpSummary, fallbackTs: number): HttpExchange {
  const parsedTs = http.startedAt ? Date.parse(http.startedAt) : NaN;
  const ts = Number.isFinite(parsedTs) ? parsedTs : fallbackTs;
  const durationMs = http.durationMs;
  const state: HttpExchangeState =
    http.state ?? (http.error ? 'failed' : durationMs !== null ? 'complete' : 'pending');
  return {
    id: http.id,
    ts,
    endTs: durationMs !== null ? ts + durationMs : null,
    method: http.method,
    url: http.url,
    state,
    status: http.status,
    headersMs: http.headersMs ?? null,
    durationMs,
    requestSize: http.requestSize ?? null,
    responseSize: http.responseSize ?? null,
    responseType: http.responseType ?? null,
    mockId: http.mockId ?? null,
    error: http.error ?? null,
    screen: http.screen ?? null,
    ...(http.lib !== undefined ? { lib: http.lib } : {}),
    ...(http.startup ? { startup: true as const } : {}),
  };
}

export interface PlacedSpan {
  span: TimelineSpanItem;
  startMs: number;
  durMs: number;
  depth: number;
  row: number;
}

export interface ThreadSwimlane {
  thread: 'main' | number;
  label: string;
  subtitle: string;
  isMain: boolean;
  isApproxOnly: boolean;
  rowCount: number;
  placed: PlacedSpan[];
}

export interface TimelineLayout {
  axisDurationMs: number;
  visitDurationMs: number;
  ticksMs: number[];
  swimlanes: ThreadSwimlane[];
  orderedRows: PlacedSpan[];
}

function computeDepths(spans: readonly TimelineSpanItem[]): Map<number, number> {
  const byId = new Map<number, TimelineSpanItem>();
  for (const s of spans) byId.set(s.id, s);
  const memo = new Map<number, number>();
  const depthOf = (id: number, visiting: Set<number>): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const span = byId.get(id);
    if (!span || span.parent === null || span.parent === id || visiting.has(id)) {
      memo.set(id, 0);
      return 0;
    }
    const parent = byId.get(span.parent);
    if (!parent || parent.thread !== span.thread) {
      memo.set(id, 0);
      return 0;
    }
    visiting.add(id);
    const d = Math.min(8, depthOf(parent.id, visiting) + 1);
    visiting.delete(id);
    memo.set(id, d);
    return d;
  };
  for (const s of spans) depthOf(s.id, new Set());
  return memo;
}

/**
 * Computes multi-thread Gantt swimlanes and an indented span table order from paged timeline spans.
 * Main thread is pinned first; overlapping spans within a thread never collide on the same row.
 */
export function buildTimelineLayout(
  spans: readonly TimelineSpanItem[],
  visitDurationMs: number | null,
): TimelineLayout {
  const baseVisitDur = Math.max(1, visitDurationMs ?? 0);
  let maxEndMs = baseVisitDur;
  for (const s of spans) {
    const start = Math.max(0, s.startOffsetMs ?? 0);
    const dur = Math.max(0, s.durationMs ?? 0);
    if (start + dur > maxEndMs) maxEndMs = start + dur;
  }
  // Keep a small right margin when carried-over spans extend beyond exit.
  const axisDurationMs = maxEndMs > baseVisitDur ? Math.ceil(maxEndMs * 1.03) : Math.max(10, baseVisitDur);

  // Pick 5–6 readable ticks without colliding with the right-hand Exit label.
  const rawStep = axisDurationMs / 6;
  const niceSteps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 300, 500, 1000, 2000, 5000, 10000];
  const step = niceSteps.find((c) => c >= rawStep) ?? Math.ceil(rawStep / 1000) * 1000;
  const ticksMs: number[] = [];
  for (let t = 0; t < axisDurationMs * 0.88; t += step) {
    ticksMs.push(t);
  }
  if (ticksMs.length === 0) ticksMs.push(0);

  const depths = computeDepths(spans);
  const byThread = new Map<'main' | number, TimelineSpanItem[]>();
  for (const s of spans) {
    const list = byThread.get(s.thread);
    if (list) list.push(s);
    else byThread.set(s.thread, [s]);
  }

  const orderedThreads = [...byThread.keys()].sort((a, b) => {
    if (a === 'main') return -1;
    if (b === 'main') return 1;
    return a - b;
  });

  const swimlanes: ThreadSwimlane[] = [];
  const orderedRows: PlacedSpan[] = [];

  for (const thread of orderedThreads) {
    const laneSpans = byThread.get(thread) ?? [];
    const rowEnds: number[] = [];
    const placed: PlacedSpan[] = [];

    for (const span of laneSpans) {
      const startMs = Math.max(0, span.startOffsetMs ?? 0);
      const durMs = Math.max(0, span.durationMs ?? 0);
      const endMs = startMs + durMs;
      const depth = depths.get(span.id) ?? 0;

      // Start looking at the span's nesting depth so children stack directly beneath parents.
      let row = depth;
      while (row < rowEnds.length && rowEnds[row]! > startMs + 0.01) {
        row += 1;
      }
      while (rowEnds.length <= row) rowEnds.push(-1);
      rowEnds[row] = Math.max(endMs, startMs + axisDurationMs * 0.018);

      const item: PlacedSpan = { span, startMs, durMs, depth, row };
      placed.push(item);
      orderedRows.push(item);
    }

    const isMain = thread === 'main';
    const isApproxOnly = !isMain && laneSpans.every((s) => !s.ownWork);
    const hasCausal = laneSpans.some((s) => s.attribution === 'causal');
    const primaryLib = laneSpans.find((s) => s.lib !== 'app')?.lib;
    const libHint = primaryLib ? shortLibraryName(primaryLib) : null;
    const subtitle = isMain
      ? 'UI thread · own work'
      : isApproxOnly
        ? `${libHint ? `${libHint} · ` : ''}during visit (approx)`
        : `${libHint ? `${libHint} · ` : ''}${hasCausal ? 'causal' : 'background'}`;

    swimlanes.push({
      thread,
      label: isMain ? 'main' : `tid ${thread}`,
      subtitle,
      isMain,
      isApproxOnly,
      rowCount: Math.max(1, rowEnds.length),
      placed,
    });
  }

  return {
    axisDurationMs,
    visitDurationMs: baseVisitDur,
    ticksMs,
    swimlanes,
    orderedRows,
  };
}
