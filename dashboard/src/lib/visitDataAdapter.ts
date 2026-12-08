/**
 * Unified live & offline visit/flame data adapter (#138).
 *
 * - Live adapter: fetches `VisitFlameResponse` from `GET /api/screens/visits/:id/flame`
 *   (up to `MAX_REPORT_VISIT_SPANS` compact spans) and exposes `"Partial (N of M spans)"`
 *   when truncated.
 * - Snapshot adapter: pure `useMemo` / helpers over `ReportSnapshotV1` (`visits` + `tables`)
 *   performing client-side filtering (`kind`, `thread`, `thirdPartyOnly`, `minDurationMs`,
 *   `lib`, `includeBackground`) completely offline with zero network calls.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CompactReportSpan,
  ReportHttpSummary,
  ReportSnapshotV1,
  ReportTables,
  ReportVisitEntry,
  ReportVisitMethodStats,
  ReportVisitPerfetto,
  VisitFlameResponse,
} from '@lionscope/protocol/report';
import type { LoadStatus } from '../hooks/useScreenVisits.ts';
import { isSafeExportUrl } from './perfettoTimeline.ts';
import {
  DEFAULT_TIMELINE_FILTERS,
  type ScreenVisitListItem,
  type ScreenVisitSummaryResponse,
  type TimelineFilters,
  type TimelineSpanItem,
  type VisitHttpSummary,
  type VisitMethodStatsSummary,
} from './screenVisits.ts';

export type VisitDataMode = 'live' | 'snapshot';

export interface VisitDataCapabilities {
  readonly mode: VisitDataMode;
  readonly isOffline: boolean;
  readonly canOpenInNetwork: boolean;
  readonly canCapturePerfetto: boolean;
  readonly canExportPerfetto: boolean;
  readonly bodiesAvailable: boolean;
}

export interface VisitFlameState {
  readonly mode: VisitDataMode;
  readonly status: LoadStatus;
  readonly data: VisitFlameResponse | null;
  /** Compact spans matching the active `TimelineFilters`. */
  readonly filteredSpans: readonly CompactReportSpan[];
  /** Hydrated spans matching the active filters (for tables and `SpanInspectorPanel`). */
  readonly spans: readonly TimelineSpanItem[];
  /** All hydrated spans in the loaded visit payload (for parent navigation in inspector). */
  readonly allSpans: readonly TimelineSpanItem[];
  /** Total spans recorded for this visit before truncation or client-side filters. */
  readonly totalSpans: number;
  /** Total spans loaded for this visit before client-side filters. */
  readonly loadedSpans: number;
  /** True when `loadedSpans < totalSpans` or the server/snapshot marked spans truncated. */
  readonly truncated: boolean;
  /** Human-readable partial indicator (`"Partial (N of M spans)"`), or null when complete. */
  readonly partialLabel: string | null;
  readonly capabilities: VisitDataCapabilities;
  readonly error: string | null;
  readonly reload: () => void;
}

export type VisitFlameSource =
  | {
      readonly mode: 'live';
      readonly visitId: number | null;
      readonly enabled?: boolean;
      readonly refreshKey?: string;
      readonly bodiesAvailable?: boolean;
    }
  | {
      readonly mode: 'snapshot';
      readonly snapshot: ReportSnapshotV1 | null;
      readonly visitId: number | null;
    };

/** Builds the live per-visit flame endpoint URL (`GET /api/screens/visits/:id/flame`). */
export function buildFlameUrl(visitId: number): string {
  return `/api/screens/visits/${visitId}/flame`;
}

/**
 * Formats the partial-spans indicator shown when a visit's span list was capped.
 * Returns null when all spans for the visit are present.
 */
export function formatPartialSpansLabel(
  returnedSpans: number,
  totalSpans: number,
  truncated: boolean,
): string | null {
  if (!truncated && returnedSpans >= totalSpans) return null;
  const shown = Math.max(0, Math.min(returnedSpans, totalSpans));
  const total = Math.max(shown, totalSpans);
  return `Partial (${shown} of ${total} spans)`;
}

/** Resolves UI capabilities for live vs offline snapshot viewing. */
export function resolveVisitCapabilities(
  mode: VisitDataMode,
  perfetto?: ReportVisitPerfetto | null,
  bodiesAvailable = false,
): VisitDataCapabilities {
  if (mode === 'snapshot') {
    return {
      mode,
      isOffline: true,
      canOpenInNetwork: false,
      canCapturePerfetto: false,
      canExportPerfetto: false,
      bodiesAvailable: false,
    };
  }
  return {
    mode,
    isOffline: false,
    canOpenInNetwork: true,
    canCapturePerfetto: true,
    canExportPerfetto: isSafeExportUrl(perfetto?.exportUrl),
    bodiesAvailable,
  };
}

function safeIsoString(ts: number): string {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '';
}

/** Converts a `ReportHttpSummary` (`HttpExchange`) into a `VisitHttpSummary` for inspector views. */
export function httpExchangeToVisitSummary(http: ReportHttpSummary): VisitHttpSummary {
  let host: string | undefined;
  let path: string | undefined;
  try {
    const parsed = new URL(http.url);
    host = parsed.host;
    path = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep raw URL when relative or redacted beyond URL syntax.
  }
  return {
    id: http.id,
    startedAt: safeIsoString(http.ts),
    method: http.method,
    url: http.url,
    ...(host !== undefined ? { host } : {}),
    ...(path !== undefined ? { path } : {}),
    state: http.state,
    status: http.status,
    headersMs: http.headersMs,
    durationMs: http.durationMs,
    requestSize: http.requestSize,
    responseSize: http.responseSize,
    responseType: http.responseType,
    mockId: http.mockId,
    error: http.error,
    screen: http.screen,
    ...(http.lib !== undefined ? { lib: http.lib } : {}),
    ...(http.startup ? { startup: true as const } : {}),
  };
}

/**
 * Evaluates whether a `CompactReportSpan` matches `TimelineFilters`.
 * Mirrors `server/src/agent/screenSummaryService.ts` timeline filtering 1:1.
 */
export function matchesTimelineFilters(
  span: CompactReportSpan,
  tables: ReportTables,
  filters: TimelineFilters,
): boolean {
  if (!filters.includeBackground && !span.ownWork) return false;
  if (filters.kind !== 'all' && span.kind !== filters.kind) return false;

  if (filters.thread === 'main' && span.thread !== 'main') return false;
  if (filters.thread === 'background' && span.thread === 'main') return false;
  if (typeof filters.thread === 'number' && span.thread !== filters.thread) return false;

  const library = tables.libraries[span.libIdx];
  const thirdParty = library?.thirdParty ?? false;
  if (filters.thirdPartyOnly && !thirdParty) return false;

  if (filters.minDurationMs > 0 && span.durationMs < filters.minDurationMs) return false;

  const libNeedle = filters.lib.trim().toLowerCase();
  if (libNeedle.length > 0) {
    const lib = (library?.lib ?? '').toLowerCase();
    const displayName = (library?.displayName ?? '').toLowerCase();
    if (!lib.includes(libNeedle) && !displayName.includes(libNeedle)) {
      return false;
    }
  }

  return true;
}

/** Pure client-side filter over compact spans using shared interned `ReportTables`. */
export function filterCompactSpans(
  spans: readonly CompactReportSpan[],
  tables: ReportTables,
  filters: TimelineFilters,
): CompactReportSpan[] {
  const isDefault =
    filters.kind === 'all' &&
    filters.thread === 'all' &&
    !filters.thirdPartyOnly &&
    filters.minDurationMs <= 0 &&
    filters.lib.trim().length === 0 &&
    filters.includeBackground;
  if (isDefault) return [...spans];
  return spans.filter((span) => matchesTimelineFilters(span, tables, filters));
}

/** Hydrates one `CompactReportSpan` into a `TimelineSpanItem` for `SpanInspectorPanel` and tables. */
export function resolveCompactSpan(
  span: CompactReportSpan,
  tables: ReportTables,
  httpById?: ReadonlyMap<number, ReportHttpSummary>,
): TimelineSpanItem {
  const name = tables.labels[span.nameIdx] ?? '';
  const library = tables.libraries[span.libIdx];
  const linked = span.refHttp !== undefined ? httpById?.get(span.refHttp) : undefined;
  return {
    seqId: span.seqId,
    id: span.id,
    parent: span.parent,
    kind: span.kind,
    name,
    ...(span.labelHidden ? { labelHidden: true as const } : {}),
    lib: library?.lib ?? 'unknown',
    thirdParty: library?.thirdParty ?? false,
    ...(library?.kind !== undefined ? { libraryKind: library.kind } : {}),
    ...(library?.displayName !== undefined ? { libraryDisplayName: library.displayName } : {}),
    thread: span.thread,
    startNs: span.startNs,
    durNs: span.durNs,
    startOffsetMs: span.startOffsetMs,
    ts: span.ts,
    startedAt: safeIsoString(span.ts),
    durationMs: span.durationMs,
    selfMs: span.selfMs,
    attribution: span.attribution,
    ownWork: span.ownWork,
    confidence: span.confidence,
    carriedOver: span.carriedOver,
    approximate: span.approximate,
    ...(span.sectioned ? { sectioned: true as const } : {}),
    ...(span.startup ? { startup: true as const } : {}),
    ...(span.async ? { async: true as const } : {}),
    ...(span.refHttp !== undefined ? { ref: { http: span.refHttp } } : {}),
    ...(linked !== undefined ? { http: httpExchangeToVisitSummary(linked) } : {}),
  };
}

/** Hydrates compact `ReportVisitMethodStats` rows using interned `ReportTables`. */
export function resolveCompactMethodStats(
  stats: ReportVisitMethodStats | null | undefined,
  tables: ReportTables,
): VisitMethodStatsSummary | null {
  if (!stats) return null;
  return {
    truncated: stats.truncated,
    ...(stats.calls !== undefined ? { calls: stats.calls } : {}),
    ...(stats.probeNsPerCall !== undefined ? { probeNsPerCall: stats.probeNsPerCall } : {}),
    ...(stats.untracked !== undefined ? { untracked: stats.untracked } : {}),
    rows: stats.rows.map((row) => {
      const library = tables.libraries[row.libIdx];
      const method = row.methodIdx !== undefined ? tables.labels[row.methodIdx] : undefined;
      return {
        lib: library?.lib ?? 'unknown',
        ...(library
          ? {
              library: {
                displayName: library.displayName,
                isThirdParty: library.thirdParty,
                kind: library.kind,
              },
            }
          : {}),
        ...(method !== undefined ? { method } : {}),
        count: row.count,
        totalMs: row.totalMs,
        maxMs: row.maxMs,
      };
    }),
  };
}

/** Strips live-only export fields from a snapshot's Perfetto overlay defensively. */
function sanitizeOfflinePerfetto(perfetto: ReportVisitPerfetto | undefined): ReportVisitPerfetto | undefined {
  if (!perfetto) return undefined;
  const { exportUrl: _url, exportNotice: _notice, ...offlineSafe } = perfetto;
  return offlineSafe;
}

function collectLinkedHttp(
  entry: ReportVisitEntry,
  allHttp: readonly ReportHttpSummary[],
): ReportHttpSummary[] {
  const refIds = new Set<number>();
  for (const span of entry.spans) {
    if (span.refHttp !== undefined) refIds.add(span.refHttp);
  }
  if (refIds.size === 0) return [];
  return allHttp.filter((item) => refIds.has(item.id));
}

/**
 * Pure offline adapter: synthesizes a `VisitFlameResponse` from a `ReportSnapshotV1`
 * for the requested `visitId` (optionally filtered by `filters`), with zero network calls.
 */
export function buildSnapshotVisitFlame(
  snapshot: ReportSnapshotV1,
  visitId: number,
  filters?: TimelineFilters,
): VisitFlameResponse | null {
  const entry = snapshot.visits.find((v) => v.id === visitId);
  if (!entry) return null;

  const spans = filters ? filterCompactSpans(entry.spans, snapshot.tables, filters) : [...entry.spans];
  const truncated = entry.spansTruncated || entry.spans.length < entry.totalSpans;
  const linkedHttp = collectLinkedHttp(entry, snapshot.streams.http);
  const perfetto = sanitizeOfflinePerfetto(entry.perfetto);

  return {
    visit: {
      id: entry.id,
      sdkVisitId: entry.sdkVisitId,
      screen: entry.screen,
      enterTs: entry.enterTs,
      exitTs: entry.exitTs,
      enteredAt: safeIsoString(entry.enterTs),
      exitedAt: entry.exitTs !== null ? safeIsoString(entry.exitTs) : null,
      enterMonoNs: entry.enterMonoNs,
      exitMonoNs: entry.exitMonoNs,
      durationMs: entry.durationMs,
      ongoing: entry.ongoing,
      approximate: entry.approximate,
      legacySdk: entry.legacySdk,
    },
    ...(entry.legacySdk
      ? { note: 'Recorded with a pre-protocol-16 SDK; per-visit spans are unavailable.' }
      : {}),
    totalSpans: entry.totalSpans,
    returnedSpans: spans.length,
    truncated,
    threads: [...entry.threads],
    kinds: { ...entry.kinds },
    tables: snapshot.tables,
    spans,
    ...(entry.methodStats !== undefined ? { methodStats: entry.methodStats } : {}),
    ...(perfetto !== undefined ? { perfetto } : {}),
    ...(linkedHttp.length > 0 ? { http: linkedHttp } : {}),
    dbLabelsAvailable: !snapshot.privacy.dbLabelsMasked,
    ...(snapshot.privacy.dbLabelsMasked
      ? { dbLabelsNote: 'Database span labels were masked when this snapshot was captured.' }
      : {}),
  };
}

/** Builds a `ScreenVisitListItem[]` from a `ReportSnapshotV1` for offline visit navigation. */
export function buildSnapshotVisitList(snapshot: ReportSnapshotV1): ScreenVisitListItem[] {
  return snapshot.visits.map((entry) => ({
    id: entry.id,
    sdkVisitId: entry.sdkVisitId,
    screen: entry.screen,
    enterTs: entry.enterTs,
    exitTs: entry.exitTs,
    enteredAt: safeIsoString(entry.enterTs),
    exitedAt: entry.exitTs !== null ? safeIsoString(entry.exitTs) : null,
    enterMonoNs: entry.enterMonoNs,
    exitMonoNs: entry.exitMonoNs,
    durationMs: entry.durationMs,
    ongoing: entry.ongoing,
    approximate: entry.approximate,
    legacySdk: entry.legacySdk,
    headline: entry.summary.headline,
    timeToReadyMs: entry.summary.timeToReady.ms,
    timeToReadyConfidence: entry.summary.timeToReady.confidence,
    blockedMs: entry.summary.mainThreadBlocked.blockedMs,
    jankPercent: entry.summary.jank.appJankPercent ?? entry.summary.jank.jankPercent,
    requestCount: entry.summary.network.requestCount,
    dbQueryCount: entry.summary.db.queryCount,
    spanCount: entry.totalSpans,
  }));
}

function wallStartInVisit(ts: number, enterTs: number, exitTs: number | null): boolean {
  if (ts < enterTs) return false;
  if (exitTs === null) return true;
  if (exitTs === enterTs) return ts === enterTs;
  return ts < exitTs;
}

function collectVisitSummaryHttp(snapshot: ReportSnapshotV1, entry: ReportVisitEntry): ReportHttpSummary[] {
  const visitLinkedIds = new Set<number>();
  for (const span of entry.spans) {
    if (span.refHttp !== undefined) visitLinkedIds.add(span.refHttp);
  }
  const allLinkedIds = new Set<number>();
  for (const visit of snapshot.visits) {
    for (const span of visit.spans) {
      if (span.refHttp !== undefined) allLinkedIds.add(span.refHttp);
    }
  }
  return snapshot.streams.http
    .filter(
      (item) =>
        visitLinkedIds.has(item.id) ||
        (!allLinkedIds.has(item.id) && wallStartInVisit(item.ts, entry.enterTs, entry.exitTs)),
    )
    .sort((a, b) => a.ts - b.ts || a.id - b.id);
}

/** Builds a `ScreenVisitSummaryResponse` from a `ReportSnapshotV1` for offline inspector tabs. */
export function buildSnapshotVisitSummary(
  snapshot: ReportSnapshotV1,
  visitId: number,
): ScreenVisitSummaryResponse | null {
  const entry = snapshot.visits.find((v) => v.id === visitId);
  if (!entry) return null;

  const visitHttp = collectVisitSummaryHttp(snapshot, entry).map(httpExchangeToVisitSummary);
  const methodStats = resolveCompactMethodStats(entry.methodStats, snapshot.tables);
  const perfetto = sanitizeOfflinePerfetto(entry.perfetto);

  return {
    ...entry.summary,
    visit: {
      ...entry.summary.visit,
      sdkVisitId: entry.sdkVisitId,
      enteredAt: safeIsoString(entry.enterTs),
      exitedAt: entry.exitTs !== null ? safeIsoString(entry.exitTs) : null,
      approximate: entry.approximate,
    },
    requestsTotal: visitHttp.length,
    requestsTruncated: false,
    requests: visitHttp,
    ...(methodStats !== null ? { methodStats } : {}),
    ...(perfetto !== undefined ? { perfetto } : {}),
    bodiesAvailable: false,
    dbLabelsAvailable: !snapshot.privacy.dbLabelsMasked,
    ...(snapshot.privacy.dbLabelsMasked
      ? { dbLabelsNote: 'Database span labels were masked when this snapshot was captured.' }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// React hooks: Live adapter, Offline Snapshot adapter, and unified hook
// ---------------------------------------------------------------------------

async function fetchFlameJson(url: string, signal: AbortSignal): Promise<VisitFlameResponse> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const abortPromise = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
      once: true,
    });
  });
  const response = await Promise.race([
    fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    }),
    abortPromise,
  ]);
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === 'string' && body.error.trim().length > 0) {
        message = body.error;
      }
    } catch {
      // Ignore non-JSON error payloads.
    }
    throw new Error(message);
  }
  return (await Promise.race([response.json(), abortPromise])) as VisitFlameResponse;
}

function hydrateFlameSpans(
  data: VisitFlameResponse,
  filters: TimelineFilters,
): {
  filteredSpans: CompactReportSpan[];
  spans: TimelineSpanItem[];
  allSpans: TimelineSpanItem[];
} {
  const httpById = new Map<number, ReportHttpSummary>();
  for (const item of data.http ?? []) {
    httpById.set(item.id, item);
  }
  const filteredSpans = filterCompactSpans(data.spans, data.tables, filters);
  const allSpans = data.spans.map((span) => resolveCompactSpan(span, data.tables, httpById));
  if (filteredSpans.length === data.spans.length) {
    return { filteredSpans, spans: allSpans, allSpans };
  }
  const allowedSeqIds = new Set(filteredSpans.map((s) => s.seqId));
  const spans = allSpans.filter((s) => allowedSeqIds.has(s.seqId));
  return { filteredSpans, spans, allSpans };
}

/**
 * Live adapter hook: fetches `VisitFlameResponse` from `GET /api/screens/visits/:id/flame`
 * and applies `TimelineFilters` client-side in `useMemo`.
 */
export function useLiveVisitFlame({
  visitId,
  enabled = true,
  filters = DEFAULT_TIMELINE_FILTERS,
  refreshKey = '',
  bodiesAvailable = false,
}: {
  visitId: number | null;
  enabled?: boolean;
  filters?: TimelineFilters;
  refreshKey?: string;
  bodiesAvailable?: boolean;
}): VisitFlameState {
  const [reloadTick, setReloadTick] = useState(0);
  const [result, setResult] = useState<{
    visitId: number;
    status: 'ready' | 'error';
    data: VisitFlameResponse | null;
    error: string | null;
  } | null>(null);
  const seqRef = useRef(0);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || visitId === null) return;

    const controller = new AbortController();
    const seq = ++seqRef.current;

    void fetchFlameJson(buildFlameUrl(visitId), controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setResult({ visitId, status: 'ready', data: res, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const message = err instanceof Error ? err.message : 'Could not load visit flame data';
        setResult((prev) =>
          prev !== null && prev.visitId === visitId && prev.data !== null
            ? { visitId, status: 'error', data: prev.data, error: message }
            : { visitId, status: 'error', data: null, error: message },
        );
      });

    return () => controller.abort();
  }, [enabled, visitId, refreshKey, reloadTick]);

  const activeResult = enabled && visitId !== null && result?.visitId === visitId ? result : null;
  const data = activeResult?.data ?? null;

  const hydrated = useMemo(() => (data ? hydrateFlameSpans(data, filters) : null), [data, filters]);

  const capabilities = useMemo(
    () => resolveVisitCapabilities('live', data?.perfetto, bodiesAvailable),
    [data?.perfetto, bodiesAvailable],
  );

  if (!enabled || visitId === null) {
    return {
      mode: 'live',
      status: 'idle',
      data: null,
      filteredSpans: [],
      spans: [],
      allSpans: [],
      totalSpans: 0,
      loadedSpans: 0,
      truncated: false,
      partialLabel: null,
      capabilities,
      error: null,
      reload,
    };
  }

  if (!activeResult) {
    return {
      mode: 'live',
      status: 'loading',
      data: null,
      filteredSpans: [],
      spans: [],
      allSpans: [],
      totalSpans: 0,
      loadedSpans: 0,
      truncated: false,
      partialLabel: null,
      capabilities,
      error: null,
      reload,
    };
  }

  const totalSpans = data?.totalSpans ?? 0;
  const loadedSpans = data ? data.returnedSpans : 0;
  const truncated = data ? data.truncated || loadedSpans < totalSpans : false;

  return {
    mode: 'live',
    status: activeResult.status,
    data,
    filteredSpans: hydrated?.filteredSpans ?? [],
    spans: hydrated?.spans ?? [],
    allSpans: hydrated?.allSpans ?? [],
    totalSpans,
    loadedSpans,
    truncated,
    partialLabel: data ? formatPartialSpansLabel(loadedSpans, totalSpans, truncated) : null,
    capabilities,
    error: activeResult.error,
    reload,
  };
}

const NOOP_RELOAD = () => {};

/**
 * Offline snapshot adapter hook: pure `useMemo` over `ReportSnapshotV1` (`visits` + `tables`),
 * performing client-side filtering completely offline with zero network calls.
 */
export function useSnapshotVisitFlame({
  snapshot,
  visitId,
  filters = DEFAULT_TIMELINE_FILTERS,
}: {
  snapshot: ReportSnapshotV1 | null;
  visitId: number | null;
  filters?: TimelineFilters;
}): VisitFlameState {
  const rawFlame = useMemo(
    () => (snapshot !== null && visitId !== null ? buildSnapshotVisitFlame(snapshot, visitId) : null),
    [snapshot, visitId],
  );

  const hydrated = useMemo(
    () => (rawFlame ? hydrateFlameSpans(rawFlame, filters) : null),
    [rawFlame, filters],
  );

  return useMemo<VisitFlameState>(() => {
    const capabilities = resolveVisitCapabilities('snapshot', rawFlame?.perfetto, false);
    if (snapshot === null || visitId === null) {
      return {
        mode: 'snapshot',
        status: 'idle',
        data: null,
        filteredSpans: [],
        spans: [],
        allSpans: [],
        totalSpans: 0,
        loadedSpans: 0,
        truncated: false,
        partialLabel: null,
        capabilities,
        error: null,
        reload: NOOP_RELOAD,
      };
    }
    if (rawFlame === null) {
      return {
        mode: 'snapshot',
        status: 'error',
        data: null,
        filteredSpans: [],
        spans: [],
        allSpans: [],
        totalSpans: 0,
        loadedSpans: 0,
        truncated: false,
        partialLabel: null,
        capabilities,
        error: `Visit #${visitId} was not found in this report snapshot.`,
        reload: NOOP_RELOAD,
      };
    }
    const totalSpans = rawFlame.totalSpans;
    const loadedSpans = rawFlame.returnedSpans;
    const truncated = rawFlame.truncated || loadedSpans < totalSpans;
    return {
      mode: 'snapshot',
      status: 'ready',
      data: rawFlame,
      filteredSpans: hydrated?.filteredSpans ?? [],
      spans: hydrated?.spans ?? [],
      allSpans: hydrated?.allSpans ?? [],
      totalSpans,
      loadedSpans,
      truncated,
      partialLabel: formatPartialSpansLabel(loadedSpans, totalSpans, truncated),
      capabilities,
      error: null,
      reload: NOOP_RELOAD,
    };
  }, [snapshot, visitId, rawFlame, hydrated]);
}

/** Unified adapter hook switching cleanly between live HTTP `/flame` and offline `ReportSnapshotV1`. */
export function useVisitFlame(
  source: VisitFlameSource,
  filters: TimelineFilters = DEFAULT_TIMELINE_FILTERS,
): VisitFlameState {
  const liveState = useLiveVisitFlame({
    visitId: source.mode === 'live' ? source.visitId : null,
    enabled: source.mode === 'live' && (source.enabled ?? true),
    filters,
    refreshKey: source.mode === 'live' ? (source.refreshKey ?? '') : '',
    bodiesAvailable: source.mode === 'live' ? (source.bodiesAvailable ?? false) : false,
  });

  const snapshotState = useSnapshotVisitFlame({
    snapshot: source.mode === 'snapshot' ? source.snapshot : null,
    visitId: source.mode === 'snapshot' ? source.visitId : null,
    filters,
  });

  return source.mode === 'live' ? liveState : snapshotState;
}
