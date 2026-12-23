/**
 * Shared read service for per-screen-visit listings, summaries, and paged timelines (ADR 0005).
 *
 * Used by both the HTTP routes (`/api/screens/visits…`) and the MCP/CLI agent tools
 * (`get_screen_summary`, `get_screen_timeline`, and `get_summary`'s `recentVisits`).
 * Delegates every summary calculation and span self-time derivation to
 * `@lionscope/protocol/insights` (`summarizeScreenVisit`, `computeSpanSelfTime`) so summary
 * rules live in one place.
 *
 * Performance: listing visits and computing recent-visit headlines pre-buckets spans and
 * timestamped snapshot streams in a single O(S + N log V) pass before calling
 * `summarizeScreenVisit` on each visit's scoped slice, keeping work linear in the store size
 * rather than O(visits × spans).
 *
 * Permission enforcement:
 * - Screen visit/summary/timeline reads need no new permission.
 * - HTTP request/response bodies inside them follow `networkBodies`.
 * - Database span labels (`kind: 'db'`) follow `storageRead`.
 */
import {
  DEVICE_PROTOCOL_V16,
  MONO_NS_PATTERN,
  type ClockAnchor,
  type FrameBreakdownSample,
  type FrameSample,
  type HttpExchange,
  type InflateSample,
  type SdkSpan,
  type Snapshot,
  type SpanKind,
  type StallSample,
} from '@lionscope/protocol';
import {
  APP_LIBRARY_LABEL,
  computeSpanSelfTime,
  isAsyncSpan,
  isThirdPartyLibrary,
  nsToMs,
  parseMonoNs,
  summarizeScreenVisit,
  type MethodStatsInput,
  type ScreenSummary,
  type SpanAttribution,
  type SummaryEnvironment,
} from '@lionscope/protocol/insights';
import { isEmulatorSerial } from '../emulator/screenGateway.ts';
import { mergePerfettoForVisit, type MergedVisitPerfetto } from '../perfetto/merge.ts';
import type { StoredMethodStats } from '../store/methodStatsStore.ts';
import type { ScreenVisitRecord } from '../store/screenVisits.ts';
import type { StoredSpan } from '../store/spanStore.ts';
import { BODIES_HIDDEN, BODIES_UNTRUSTED, bodyView, exchangeView } from './networkTools.ts';
import { sessionView } from './statusTools.ts';
import {
  UNTRUSTED_NOTE,
  type AgentContext,
  type AgentEmulators,
  type AgentSessions,
  type AgentSystemTrace,
} from './tool.ts';
import { iso, latestTimestamp, round, WINDOWS, type TimeWindow, type WindowLabel } from './views.ts';

export const DB_LABEL_HIDDEN = '[hidden: storage read disabled]';
export const DB_LABELS_HIDDEN_NOTE =
  'Database labels are hidden: enable Storage read in Permissions or run `lionscope permissions --allow-storage-read`, and check client restrictions.';

export const DEFAULT_VISIT_LIST_LIMIT = 50;
export const MAX_VISIT_LIST_LIMIT = 200;
export const DEFAULT_TIMELINE_LIMIT = 100;
export const MAX_TIMELINE_LIMIT = 500;
export const MAX_SUMMARY_REQUESTS = 50;
export const RECENT_VISITS_IN_SUMMARY = 10;

const VISIT_CURSOR_PATTERN = /^v:([1-9]\d*)$/;
const TIMELINE_CURSOR_PATTERN = /^t:(0|[1-9]\d{0,18}):(0|[1-9]\d{0,18}):([1-9]\d*)$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface TimelineCursor {
  readonly startNs: string;
  readonly durNs: string;
  readonly seqId: number;
}

export interface ScreenSummaryDeps {
  sessions: Pick<
    AgentSessions,
    | 'getSessionState'
    | 'getSnapshot'
    | 'getSdkEverLinked'
    | 'getScreenVisits'
    | 'getScreenVisit'
    | 'getSpans'
    | 'getSpansForVisit'
    | 'getSpansDropped'
    | 'getMethodStatsForVisit'
    | 'getHttpExchange'
  > & {
    getClockAnchor?: () => ClockAnchor | null;
    getClockOffsetMs?: () => number;
  };
  emulators: Pick<AgentEmulators, 'getEmulators'>;
  systemTrace?: Pick<AgentSystemTrace, 'listCaptures'>;
  now: () => number;
  networkBodies: boolean;
  storageRead: boolean;
}

/** Whether Storage read permission is enabled for this agent context (server setting AND client restriction). */
export function storageReadAllowed(
  ctx: Pick<AgentContext, 'permissions' | 'storage' | 'storageRead'>,
): boolean {
  if (ctx.storageRead === false) return false;
  if (ctx.permissions) return ctx.permissions().storageRead;
  if (ctx.storage) return ctx.storage.consent !== 'off';
  return true;
}

export function depsFromAgentContext(ctx: AgentContext): ScreenSummaryDeps {
  return {
    sessions: ctx.sessions,
    emulators: ctx.emulators,
    ...(ctx.systemTrace ? { systemTrace: ctx.systemTrace } : {}),
    now: ctx.now,
    networkBodies: ctx.networkBodies,
    storageRead: storageReadAllowed(ctx),
  };
}

/** Encodes a keyset visit cursor pointing at the last returned `visit.id` (newest-first listing). */
export function encodeVisitCursor(lastVisitId: number): string {
  return Buffer.from(`v:${lastVisitId}`, 'utf8').toString('base64url');
}

/** Decodes and strictly validates a visit keyset cursor; returns the `lastVisitId` or null when malformed. */
export function decodeVisitCursor(cursor: string): number | null {
  if (cursor.length === 0 || cursor.length > 128 || !BASE64URL_PATTERN.test(cursor)) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const match = VISIT_CURSOR_PATTERN.exec(decoded);
  if (!match?.[1]) return null;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return encodeVisitCursor(id) === cursor ? id : null;
}

/** Encodes a keyset timeline cursor pointing at the last returned span's `(startNs, durNs, seqId)`. */
export function encodeTimelineCursor(cursor: TimelineCursor): string {
  return Buffer.from(`t:${cursor.startNs}:${cursor.durNs}:${cursor.seqId}`, 'utf8').toString('base64url');
}

/** Decodes and strictly validates a timeline keyset cursor; returns null when malformed. */
export function decodeTimelineCursor(cursor: string): TimelineCursor | null {
  if (cursor.length === 0 || cursor.length > 128 || !BASE64URL_PATTERN.test(cursor)) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const match = TIMELINE_CURSOR_PATTERN.exec(decoded);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const startNs = match[1];
  const durNs = match[2];
  const seqId = Number(match[3]);
  if (
    !MONO_NS_PATTERN.test(startNs) ||
    !MONO_NS_PATTERN.test(durNs) ||
    parseMonoNs(startNs) === null ||
    parseMonoNs(durNs) === null ||
    !Number.isSafeInteger(seqId) ||
    seqId < 1
  ) {
    return null;
  }
  const parsed: TimelineCursor = { startNs, durNs, seqId };
  return encodeTimelineCursor(parsed) === cursor ? parsed : null;
}

function isLiveStatus(status: string): boolean {
  return status === 'running' || status === 'waiting_for_process';
}

function referenceNowTs(deps: ScreenSummaryDeps, snapshot: Snapshot, floorTs = 0): number {
  const { status } = deps.sessions.getSessionState();
  if (isLiveStatus(status)) return Math.max(floorTs, deps.now());
  const latest = latestTimestamp(snapshot);
  return Math.max(floorTs, latest > 0 ? latest : deps.now());
}

function overlapsWindow(visit: ScreenVisitRecord, fromTs: number, toTs: number): boolean {
  return visit.start <= toTs && (visit.end === null || visit.end >= fromTs);
}

function matchesScreenQuery(visit: ScreenVisitRecord, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return false;
  return (
    visit.screen.name.toLowerCase().includes(needle) || visit.screen.className.toLowerCase().includes(needle)
  );
}

function wallStartInVisit(ts: number, enterTs: number, exitTs: number | null): boolean {
  if (ts < enterTs) return false;
  if (exitTs === null) return true;
  if (exitTs === enterTs) return ts === enterTs;
  return ts < exitTs;
}

function wallSampleInVisit(ts: number, enterTs: number, exitTs: number | null, endTs: number): boolean {
  if (exitTs !== null) return wallStartInVisit(ts, enterTs, exitTs);
  return ts >= enterTs && ts <= endTs;
}

/**
 * Converts a stored server span into the wire `SdkSpan` expected by `summarizeScreenVisit` and
 * `computeSpanSelfTime`, preserving server visit attribution and redacting DB labels when Storage
 * read is disabled. Pass `contextOnly = true` for cross-visit ancestor/child spans included solely
 * for self-time / nested-inflation resolution so `attributeSpansToVisit` never attributes them to
 * this visit.
 */
function toSdkSpan(
  span: StoredSpan,
  visit: ScreenVisitRecord,
  storageRead: boolean,
  contextOnly = false,
): SdkSpan {
  let mappedVisit: number | undefined;
  if (contextOnly) {
    mappedVisit = 0;
  } else if (span.sdkVisitId !== undefined) {
    // Causal span: bind to its resolved server visit id (0 when unresolved so interval fallback never matches).
    mappedVisit = span.visitId ?? 0;
  } else if (
    visit.endMonoNs === null &&
    visit.end !== null &&
    span.visitId !== visit.id &&
    span.ts >= visit.end
  ) {
    // Visit closed without an endMonoNs: SpanStore already excluded this span by wall clock.
    mappedVisit = 0;
  }
  return {
    id: span.id,
    ...(span.parent !== undefined ? { parent: span.parent } : {}),
    ...(mappedVisit !== undefined ? { visit: mappedVisit } : {}),
    ...(span.sectioned ? { sectioned: true as const } : {}),
    ...(span.startup ? { startup: true as const } : {}),
    ...(span.async ? { async: true as const } : {}),
    kind: span.kind,
    name: span.kind === 'db' && !storageRead ? DB_LABEL_HIDDEN : span.name,
    ...(span.lib !== undefined ? { lib: span.lib } : {}),
    thread: span.thread,
    startNs: span.startNs,
    durNs: span.durNs,
    ...(!contextOnly && span.ref !== undefined ? { ref: span.ref } : {}),
  };
}

function toMethodStatsInput(stats: StoredMethodStats | null, visitId: number): MethodStatsInput | null {
  if (!stats) return null;
  return {
    visit: visitId,
    truncated: stats.truncated,
    rows: stats.rows.map((row) => ({
      lib: row.lib,
      ...(row.method !== undefined ? { method: row.method } : {}),
      count: row.count,
      totalNs: row.totalNs,
      maxNs: row.maxNs,
    })),
    ...(stats.calls !== undefined ? { calls: stats.calls } : {}),
    ...(stats.probeNsPerCall !== undefined ? { probeNsPerCall: stats.probeNsPerCall } : {}),
    ...(stats.untracked !== undefined ? { untracked: stats.untracked } : {}),
  };
}

function buildEnvironment(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
  hasLinkSpans: boolean,
  methodStats: StoredMethodStats | null,
  perfettoApiLevel: number | null,
): SummaryEnvironment {
  const session = deps.sessions.getSessionState();
  const sdk = session.sdk;
  const serial = session.serial;
  const isEmulator = serial !== null ? isEmulatorSerial(serial) : false;
  const emulatorRenderer =
    serial !== null
      ? (deps.emulators.getEmulators().find((candidate) => candidate.serial === serial)?.renderer ?? null)
      : null;

  let protocolVersion: number | null;
  if (sdk?.connected && sdk.protocolVersion != null) {
    protocolVersion = sdk.protocolVersion;
  } else if (
    visit.sdkVisitId !== null ||
    visit.startMonoNs !== null ||
    hasLinkSpans ||
    methodStats !== null
  ) {
    protocolVersion = DEVICE_PROTOCOL_V16;
  } else {
    // Visits originate from SDK `screen` messages; absent protocol-16 fields means pre-v16 SDK input.
    protocolVersion = DEVICE_PROTOCOL_V16 - 1;
  }

  return {
    apiLevel: sdk?.apiLevel ?? perfettoApiLevel ?? null,
    isEmulator,
    emulatorRenderer,
    packageName: session.packageName,
    protocolVersion,
  };
}

function resolvePerfettoForVisit(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
  nowTs: number,
): MergedVisitPerfetto | null {
  const captures = deps.systemTrace?.listCaptures();
  if (!captures || captures.length === 0) return null;
  const session = deps.sessions.getSessionState();
  return mergePerfettoForVisit({
    visit,
    nowTs,
    captures,
    sessionSerial: session.serial,
    sessionPackageName: session.packageName,
    sessionPid: session.pid,
    clockAnchor: deps.sessions.getClockAnchor?.() ?? null,
    clockOffsetMs: deps.sessions.getClockOffsetMs?.() ?? 0,
  });
}

/** Pre-bucketed inputs for a set of visits, built in one O(S + N log V) pass over the session stores. */
interface VisitBucket {
  readonly visitSpans: StoredSpan[];
  readonly contextSpans: StoredSpan[];
  readonly stalls: StallSample[];
  readonly inflates: InflateSample[];
  readonly http: HttpExchange[];
  readonly breakdown: FrameBreakdownSample[];
  readonly frames: FrameSample[];
}

interface BatchIndex {
  readonly buckets: Map<number, VisitBucket>;
  readonly linkHasSpans: Set<number>;
  readonly anySpans: boolean;
  readonly hasAnyHttp: boolean;
}

function emptyBucket(): VisitBucket {
  return {
    visitSpans: [],
    contextSpans: [],
    stalls: [],
    inflates: [],
    http: [],
    breakdown: [],
    frames: [],
  };
}

/**
 * Binary search for the index of the last visit whose `start <= ts` in `visits` sorted by `start` ascending.
 * Returns -1 when `ts` precedes every visit.
 */
function findLastVisitStartingAtOrBefore(visits: readonly ScreenVisitRecord[], ts: number): number {
  let lo = 0;
  let hi = visits.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (visits[mid]!.start <= ts) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Pre-buckets spans and timestamped snapshot streams for `targetVisits` in O(S + N log V) so computing
 * summaries for `V` visits across `S` spans and `N` samples stays linear in store size while producing
 * the exact same output as passing all same-link spans and the full snapshot to `summarizeScreenVisit`:
 * - Every cross-visit direct child of any span in a target visit (carried-over or not) is attached as a
 *   context-only span (`visit: 0`) so `computeSpanSelfTime` subtracts cross-visit children identically.
 * - Every cross-visit ancestor chain of any span in a target visit is walked to its root and attached as
 *   context-only spans so `hasInflateAncestor` sees arbitrarily deep cross-visit inflate ancestors.
 */
function buildBatchIndex(
  targetVisits: readonly ScreenVisitRecord[],
  allSpans: readonly StoredSpan[],
  snapshot: Snapshot,
  nowTs: number,
): BatchIndex {
  const buckets = new Map<number, VisitBucket>();
  for (const visit of targetVisits) {
    buckets.set(visit.id, emptyBucket());
  }

  const linkHasSpans = new Set<number>();
  const spanLinkedHttpByLink = new Map<number, Set<number>>();
  const anySpanLinkedHttp = new Set<number>();

  // Integer-keyed per-link maps avoid allocating `${linkId}:${id}` strings across 50 000 spans.
  const byLinkAndId = new Map<number, Map<number, StoredSpan>>();
  const targetSpanVisitByLink = new Map<number, Map<number, number>>();
  const visitSpanIds = new Map<number, Set<number>>();
  const contextSpanIds = new Map<number, Set<number>>();

  const addContextSpan = (visitId: number, span: StoredSpan): void => {
    if (visitSpanIds.get(visitId)?.has(span.id)) return;
    let seen = contextSpanIds.get(visitId);
    if (!seen) {
      seen = new Set<number>();
      contextSpanIds.set(visitId, seen);
    }
    if (seen.has(span.id)) return;
    seen.add(span.id);
    buckets.get(visitId)!.contextSpans.push(span);
  };

  for (const span of allSpans) {
    linkHasSpans.add(span.linkId);
    let linkById = byLinkAndId.get(span.linkId);
    if (!linkById) {
      linkById = new Map<number, StoredSpan>();
      byLinkAndId.set(span.linkId, linkById);
    }
    linkById.set(span.id, span);

    if (span.ref?.http !== undefined) {
      anySpanLinkedHttp.add(span.ref.http);
      let set = spanLinkedHttpByLink.get(span.linkId);
      if (!set) {
        set = new Set<number>();
        spanLinkedHttpByLink.set(span.linkId, set);
      }
      set.add(span.ref.http);
    }

    if (span.visitId === null) continue;
    const bucket = buckets.get(span.visitId);
    if (!bucket) continue;
    bucket.visitSpans.push(span);

    let idSet = visitSpanIds.get(span.visitId);
    if (!idSet) {
      idSet = new Set<number>();
      visitSpanIds.set(span.visitId, idSet);
    }
    idSet.add(span.id);

    let targetById = targetSpanVisitByLink.get(span.linkId);
    if (!targetById) {
      targetById = new Map<number, number>();
      targetSpanVisitByLink.set(span.linkId, targetById);
    }
    targetById.set(span.id, span.visitId);
  }

  // 1. Attach every cross-visit direct child whose parent sits in a target visit (carried-over or not),
  //    so `computeSpanSelfTime` reduces the parent's self time identically to the unbucketed span graph.
  if (targetSpanVisitByLink.size > 0) {
    for (const span of allSpans) {
      if (span.parent === undefined || span.parent === span.id) continue;
      const parentVisitId = targetSpanVisitByLink.get(span.linkId)?.get(span.parent);
      if (parentVisitId !== undefined && parentVisitId !== span.visitId) {
        addContextSpan(parentVisitId, span);
      }
    }
  }

  // 2. Walk the complete ancestor chain for every span in a target visit whose parent lies outside the visit,
  //    so multi-level cross-visit chains (e.g. an inflate grandparent) are preserved for `hasInflateAncestor`.
  for (const [visitId, bucket] of buckets) {
    const idSet = visitSpanIds.get(visitId);
    const walkedAncestors = new Set<number>();
    for (const span of bucket.visitSpans) {
      const linkById = byLinkAndId.get(span.linkId);
      if (!linkById) continue;
      let ancestorId = span.parent;
      while (ancestorId !== undefined) {
        if (idSet?.has(ancestorId) || walkedAncestors.has(ancestorId)) break;
        walkedAncestors.add(ancestorId);
        const ancestor = linkById.get(ancestorId);
        if (!ancestor) break;
        addContextSpan(visitId, ancestor);
        ancestorId = ancestor.parent;
      }
    }
  }

  const http = snapshot.http ?? [];
  const hasAnyHttp = http.length > 0;

  if (targetVisits.length === 0) {
    return { buckets, linkHasSpans, anySpans: allSpans.length > 0, hasAnyHttp };
  }

  // Sort visits by start ascending and precompute prefix max end so overlapping visits stay exact in O(log V).
  const sortedVisits = [...targetVisits].sort((a, b) => a.start - b.start || a.id - b.id);
  const prefixMaxEnd = new Array<number>(sortedVisits.length);
  let maxEnd = -Infinity;
  for (let i = 0; i < sortedVisits.length; i += 1) {
    const end = sortedVisits[i]!.end ?? Infinity;
    if (end > maxEnd) maxEnd = end;
    prefixMaxEnd[i] = maxEnd;
  }

  // Assign wall-start streams (`stalls`, `inflates`) in O(N log V).
  const assignStartInVisit = <T extends { ts: number }>(
    items: readonly T[],
    target: (bucket: VisitBucket) => T[],
  ) => {
    for (const item of items) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, item.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= item.ts) {
        const visit = sortedVisits[idx]!;
        if (wallStartInVisit(item.ts, visit.start, visit.end)) {
          target(buckets.get(visit.id)!).push(item);
        }
        idx -= 1;
      }
    }
  };

  assignStartInVisit(snapshot.stalls ?? [], (b) => b.stalls);
  assignStartInVisit(snapshot.inflates ?? [], (b) => b.inflates);

  // Assign frame streams (`breakdown`, `frames`: matches `wallSampleInVisit` in `screenSummary.ts`).
  const assignSampleInVisit = <T extends { ts: number }>(
    items: readonly T[],
    target: (bucket: VisitBucket) => T[],
  ) => {
    for (const item of items) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, item.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= item.ts) {
        const visit = sortedVisits[idx]!;
        if (wallSampleInVisit(item.ts, visit.start, visit.end, Math.max(nowTs, visit.start))) {
          target(buckets.get(visit.id)!).push(item);
        }
        idx -= 1;
      }
    }
  };

  assignSampleInVisit(snapshot.breakdown ?? [], (b) => b.breakdown);
  assignSampleInVisit(snapshot.frames ?? [], (b) => b.frames);

  // Assign HTTP exchanges: span-linked via each visit's `api` spans, plus unlinked exchanges by wall clock.
  if (hasAnyHttp) {
    const httpById = new Map<number, HttpExchange>();
    for (const exchange of http) httpById.set(exchange.id, exchange);

    const addedByVisit = new Map<number, Set<number>>();
    for (const [visitId, bucket] of buckets) {
      let added: Set<number> | null = null;
      for (const span of bucket.visitSpans) {
        if (span.kind !== 'api') continue;
        const httpId = span.ref?.http;
        if (httpId === undefined) continue;
        const exchange = httpById.get(httpId);
        if (!exchange) continue;
        if (!added) {
          added = new Set<number>();
          addedByVisit.set(visitId, added);
        }
        if (!added.has(exchange.id)) {
          added.add(exchange.id);
          bucket.http.push(exchange);
        }
      }
    }

    for (const exchange of http) {
      let idx = findLastVisitStartingAtOrBefore(sortedVisits, exchange.ts);
      while (idx >= 0 && prefixMaxEnd[idx]! >= exchange.ts) {
        const visit = sortedVisits[idx]!;
        if (wallStartInVisit(exchange.ts, visit.start, visit.end)) {
          const linkedForVisitLink =
            visit.linkId === null ? anySpanLinkedHttp : spanLinkedHttpByLink.get(visit.linkId);
          const ownedByAnySpan = linkedForVisitLink?.has(exchange.id) === true;
          if (!ownedByAnySpan && !addedByVisit.get(visit.id)?.has(exchange.id)) {
            buckets.get(visit.id)!.http.push(exchange);
          }
        }
        idx -= 1;
      }
    }
  }

  return { buckets, linkHasSpans, anySpans: allSpans.length > 0, hasAnyHttp };
}

function summarizeBucketedVisit(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
  snapshot: Snapshot,
  index: BatchIndex,
  nowTs: number,
  options: { topLibrariesLimit?: number } = {},
): {
  summary: ScreenSummary;
  bucket: VisitBucket;
  methodStats: StoredMethodStats | null;
  mergedPerfetto: MergedVisitPerfetto | null;
} {
  const bucket = index.buckets.get(visit.id) ?? emptyBucket();
  const methodStats = deps.sessions.getMethodStatsForVisit(visit.id);
  const hasLinkSpans = visit.linkId === null ? index.anySpans : index.linkHasSpans.has(visit.linkId);
  const mergedPerfetto = resolvePerfettoForVisit(deps, visit, nowTs);
  const env = buildEnvironment(deps, visit, hasLinkSpans, methodStats, mergedPerfetto?.apiLevel ?? null);
  const dropped = deps.sessions.getSpansDropped();

  const sdkSpans: SdkSpan[] = [
    ...bucket.visitSpans.map((span) => toSdkSpan(span, visit, deps.storageRead, false)),
    ...bucket.contextSpans.map((span) => toSdkSpan(span, visit, deps.storageRead, true)),
  ];

  const rawSummary = summarizeScreenVisit({
    visit: {
      id: visit.id,
      screen: visit.screen,
      enterTs: visit.start,
      exitTs: visit.end,
      enterMonoNs: visit.startMonoNs,
      exitMonoNs: visit.endMonoNs,
    },
    nowTs: Math.max(nowTs, visit.start),
    env,
    appStartups: snapshot.appStartups ?? [],
    spans: sdkSpans,
    ...(dropped > 0 && (env.protocolVersion ?? 0) >= DEVICE_PROTOCOL_V16 ? { droppedSpans: dropped } : {}),
    methodStats: toMethodStatsInput(methodStats, visit.id),
    stalls: bucket.stalls,
    inflates: bucket.inflates,
    http: bucket.http,
    breakdown: bucket.breakdown,
    frames: bucket.frames,
    ...(mergedPerfetto ? { perfetto: mergedPerfetto.summaryInput } : {}),
    ...(options.topLibrariesLimit !== undefined ? { topLibrariesLimit: options.topLibrariesLimit } : {}),
  });
  // Passing per-visit `bucket.http` hides whether the session captured HTTP elsewhere; preserve
  // `sdk_http` in `network.sources` on 0-request visits so bucketed output matches `screenSummary.ts`.
  const summary: ScreenSummary =
    index.hasAnyHttp &&
    rawSummary.network.requestCount === 0 &&
    !rawSummary.network.sources.includes('sdk_http')
      ? {
          ...rawSummary,
          network: {
            ...rawSummary.network,
            sources: ['sdk_http', ...rawSummary.network.sources],
          },
        }
      : rawSummary;
  return { summary, bucket, methodStats, mergedPerfetto };
}

function formatHttpForVisit(
  deps: ScreenSummaryDeps,
  exchange: HttpExchange,
  includeBodies: boolean,
): Record<string, unknown> {
  const base = exchangeView(exchange);
  if (!includeBodies) return base;
  const detail = deps.sessions.getHttpExchange(exchange.id);
  if (!detail) return base;
  return {
    ...base,
    requestBody: bodyView(detail.requestBody, deps.networkBodies),
    responseBody: bodyView(detail.responseBody, deps.networkBodies),
  };
}

/** Resolve one visit by explicit `visitId`, most recent matching `screen`, or most recent overall. */
export function resolveScreenVisit(
  sessions: Pick<AgentSessions, 'getScreenVisits' | 'getScreenVisit'>,
  selector: { visitId?: number; screen?: string },
): ScreenVisitRecord | null {
  if (selector.visitId !== undefined) return sessions.getScreenVisit(selector.visitId);
  const visits = sessions.getScreenVisits();
  if (selector.screen !== undefined) {
    for (let i = visits.length - 1; i >= 0; i -= 1) {
      const candidate = visits[i];
      if (candidate && matchesScreenQuery(candidate, selector.screen)) return candidate;
    }
    return null;
  }
  return visits.at(-1) ?? null;
}

export interface ListVisitsOptions {
  window?: WindowLabel;
  screen?: string;
  limit?: number;
  /** Keyset cursor: return visits with `id < afterId` (newest-first). */
  afterId?: number;
}

/** Lists screen visits (newest first), keyset-paged, each with its summary headline and key figures. */
export function listScreenVisits(deps: ScreenSummaryDeps, options: ListVisitsOptions = {}) {
  const snapshot = deps.sessions.getSnapshot();
  const session = deps.sessions.getSessionState();
  const nowTs = referenceNowTs(deps, snapshot);
  const allVisits = deps.sessions.getScreenVisits();

  let filtered = allVisits;
  if (options.window !== undefined) {
    const fromTs = nowTs - WINDOWS[options.window];
    filtered = filtered.filter((visit) => overlapsWindow(visit, fromTs, nowTs));
  }
  if (options.screen !== undefined) {
    const screenQuery = options.screen;
    filtered = filtered.filter((visit) => matchesScreenQuery(visit, screenQuery));
  }

  // Newest first (strictly descending by server-assigned `id`).
  const ordered = [...filtered].sort((a, b) => b.id - a.id);
  const limit = Math.min(MAX_VISIT_LIST_LIMIT, Math.max(1, options.limit ?? DEFAULT_VISIT_LIST_LIMIT));
  const afterId = options.afterId;
  const remaining = afterId !== undefined ? ordered.filter((visit) => visit.id < afterId) : ordered;
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > page.length;
  const lastVisit = page.at(-1);

  const allSpans = page.length > 0 ? deps.sessions.getSpans() : [];
  const index = buildBatchIndex(page, allSpans, snapshot, nowTs);

  const visits = page.map((visit) => {
    const { summary, bucket } = summarizeBucketedVisit(deps, visit, snapshot, index, nowTs);
    return {
      id: visit.id,
      sdkVisitId: visit.sdkVisitId,
      screen: visit.screen,
      enterTs: visit.start,
      exitTs: visit.end,
      enteredAt: iso(visit.start),
      exitedAt: visit.end === null ? null : iso(visit.end),
      enterMonoNs: visit.startMonoNs,
      exitMonoNs: visit.endMonoNs,
      durationMs: round(summary.visit.durationMs),
      ongoing: summary.visit.ongoing,
      approximate: visit.approximate,
      legacySdk: summary.visit.legacySdk,
      headline: summary.headline,
      timeToReadyMs: round(summary.timeToReady.ms),
      timeToReadyConfidence: summary.timeToReady.confidence,
      blockedMs: round(summary.mainThreadBlocked.blockedMs),
      jankPercent: round(summary.jank.appJankPercent ?? summary.jank.jankPercent, 2),
      requestCount: summary.network.requestCount,
      dbQueryCount: summary.db.queryCount,
      spanCount: bucket.visitSpans.length,
    };
  });

  return {
    untrusted: UNTRUSTED_NOTE,
    session: sessionView(session),
    total: ordered.length,
    returned: visits.length,
    limit,
    hasMore,
    nextCursor: hasMore && lastVisit ? encodeVisitCursor(lastVisit.id) : null,
    visits,
    permissions: {
      networkBodies: deps.networkBodies,
      storageRead: deps.storageRead,
    },
  };
}

export interface RecentVisitHeadline {
  id: number;
  screen: string;
  enteredAt: string;
  durationMs: number | null;
  ongoing: boolean;
  headline: string;
}

export interface RecentVisitsResult {
  total: number;
  truncated: boolean;
  visits: RecentVisitHeadline[];
}

/** Concise one-line headlines for recent visits overlapping `window`, newest first (for `get_summary`). */
export function recentVisitHeadlines(
  deps: ScreenSummaryDeps,
  snapshot: Snapshot,
  window: TimeWindow,
  limit = RECENT_VISITS_IN_SUMMARY,
): RecentVisitsResult {
  const allVisits = deps.sessions.getScreenVisits();
  const overlapping = allVisits.filter((visit) => overlapsWindow(visit, window.fromTs, window.toTs));
  if (overlapping.length === 0) return { total: 0, truncated: false, visits: [] };
  const page = overlapping.slice(-limit).reverse();
  const nowTs = referenceNowTs(deps, snapshot);
  const allSpans = deps.sessions.getSpans();
  const index = buildBatchIndex(page, allSpans, snapshot, nowTs);
  const visits = page.map((visit) => {
    const { summary } = summarizeBucketedVisit(deps, visit, snapshot, index, nowTs);
    return {
      id: visit.id,
      screen: visit.screen.name,
      enteredAt: iso(visit.start),
      durationMs: round(summary.visit.durationMs),
      ongoing: summary.visit.ongoing,
      headline: summary.headline,
    };
  });
  return {
    total: overlapping.length,
    truncated: overlapping.length > visits.length,
    visits,
  };
}

export interface VisitSummaryOptions {
  topLibrariesLimit?: number;
  includeMethodStats?: boolean;
  includeBodies?: boolean;
}

/** Computes the full summary view for one screen visit using `summarizeScreenVisit`. */
export function getScreenVisitSummary(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
  options: VisitSummaryOptions = {},
) {
  const snapshot = deps.sessions.getSnapshot();
  const session = deps.sessions.getSessionState();
  const nowTs = referenceNowTs(deps, snapshot, visit.start);
  const allSpans = deps.sessions.getSpans();
  const index = buildBatchIndex([visit], allSpans, snapshot, nowTs);
  const { summary, bucket, methodStats, mergedPerfetto } = summarizeBucketedVisit(
    deps,
    visit,
    snapshot,
    index,
    nowTs,
    {
      ...(options.topLibrariesLimit !== undefined ? { topLibrariesLimit: options.topLibrariesLimit } : {}),
    },
  );

  const requests = [...bucket.http].sort((a, b) => a.ts - b.ts || a.id - b.id);
  const includeBodies = options.includeBodies === true;
  const shownRequests = requests
    .slice(0, MAX_SUMMARY_REQUESTS)
    .map((exchange) => formatHttpForVisit(deps, exchange, includeBodies));

  const methodStatsView =
    options.includeMethodStats === true
      ? methodStats
        ? {
            truncated: methodStats.truncated,
            ...(methodStats.calls !== undefined ? { calls: methodStats.calls } : {}),
            ...(methodStats.probeNsPerCall !== undefined
              ? { probeNsPerCall: methodStats.probeNsPerCall }
              : {}),
            ...(methodStats.untracked !== undefined ? { untracked: methodStats.untracked } : {}),
            rows: methodStats.rows.map((row) => ({
              lib: row.lib,
              library: row.library,
              ...(row.method !== undefined ? { method: row.method } : {}),
              count: row.count,
              totalMs: round(nsToMs(BigInt(row.totalNs)), 2),
              maxMs: round(nsToMs(BigInt(row.maxNs)), 2),
            })),
          }
        : null
      : undefined;

  return {
    untrusted: UNTRUSTED_NOTE,
    session: sessionView(session),
    ...summary,
    visit: {
      ...summary.visit,
      sdkVisitId: visit.sdkVisitId,
      enteredAt: iso(visit.start),
      exitedAt: visit.end === null ? null : iso(visit.end),
      approximate: visit.approximate,
    },
    requestsTotal: requests.length,
    requestsTruncated: requests.length > shownRequests.length,
    requests: shownRequests,
    ...(methodStatsView !== undefined ? { methodStats: methodStatsView } : {}),
    ...(mergedPerfetto !== null
      ? {
          perfetto: {
            ...(mergedPerfetto.timeline.compose ? { compose: mergedPerfetto.timeline.compose } : {}),
            captureId: mergedPerfetto.captureId,
            apiLevel: mergedPerfetto.apiLevel,
            jankSource: mergedPerfetto.jankSource,
            exportUrl: mergedPerfetto.exportUrl,
            exportNotice: mergedPerfetto.exportNotice,
            vsyncPeriodMs: mergedPerfetto.vsyncPeriodMs,
            approximate: mergedPerfetto.approximate,
            truncated: mergedPerfetto.truncated,
            truncatedSections: mergedPerfetto.truncatedSections,
            window: mergedPerfetto.window,
          },
        }
      : {}),
    bodiesAvailable: deps.networkBodies,
    ...(includeBodies ? { bodies: deps.networkBodies ? BODIES_UNTRUSTED : BODIES_HIDDEN } : {}),
    dbLabelsAvailable: deps.storageRead,
    ...(!deps.storageRead ? { dbLabelsNote: DB_LABELS_HIDDEN_NOTE } : {}),
  };
}

export type ThreadFilter = 'all' | 'main' | 'background' | number;

export interface VisitTimelineOptions {
  kinds?: readonly SpanKind[];
  thread?: ThreadFilter;
  lib?: string;
  thirdParty?: boolean;
  minDurationMs?: number;
  includeBackground?: boolean;
  includeBodies?: boolean;
  /** Keyset cursor: return spans strictly after `(startNs, durNs, seqId)`. */
  after?: TimelineCursor;
  limit?: number;
}

function compareSpanKey(
  a: { startNs: string; durNs: string; seqId: number },
  b: { startNs: string; durNs: string; seqId: number },
): number {
  const startDiff = BigInt(a.startNs) - BigInt(b.startNs);
  if (startDiff !== 0n) return startDiff < 0n ? -1 : 1;
  // Longer (parent) spans before shorter (child) spans when both share a start timestamp.
  const durDiff = BigInt(b.durNs) - BigInt(a.durNs);
  if (durDiff !== 0n) return durDiff < 0n ? -1 : 1;
  return a.seqId - b.seqId;
}

function attributionOf(span: StoredSpan): { attribution: SpanAttribution; ownWork: boolean } {
  if (span.visitAttribution === 'causal') return { attribution: 'causal', ownWork: true };
  if (span.thread === 'main') return { attribution: 'main_thread', ownWork: true };
  return { attribution: 'during_visit', ownWork: false };
}

/**
 * Resolves a timeline span's ownership and displayed `lib` label from one source of truth: prefers
 * `span.library` (from `LibraryTable`) when present so `thirdParty`, `lib`, and `libraryKind` always
 * agree, falling back to `isThirdPartyLibrary` otherwise.
 */
function resolveTimelineLibrary(
  span: StoredSpan,
  packageName: string | null,
): { lib: string; rawLib: string; displayName: string; thirdParty: boolean } {
  const rawLib = span.lib ?? '';
  const thirdParty =
    span.library !== undefined ? span.library.isThirdParty : isThirdPartyLibrary(span.lib, packageName);
  const lib = rawLib === '' || !thirdParty ? APP_LIBRARY_LABEL : rawLib;
  const displayName = span.library?.displayName ?? lib;
  return { lib, rawLib, displayName, thirdParty };
}

/** Returns a keyset-paged, filterable span timeline for one screen visit. */
export function getScreenVisitTimeline(
  deps: ScreenSummaryDeps,
  visit: ScreenVisitRecord,
  options: VisitTimelineOptions = {},
) {
  const snapshot = deps.sessions.getSnapshot();
  const session = deps.sessions.getSessionState();
  const packageName = session.packageName;
  const nowTs = referenceNowTs(deps, snapshot, visit.start);
  const allSpans = deps.sessions.getSpans();
  const index = buildBatchIndex([visit], allSpans, snapshot, nowTs);
  const bucket = index.buckets.get(visit.id) ?? emptyBucket();

  const sdkSpans: SdkSpan[] = [
    ...bucket.visitSpans.map((span) => toSdkSpan(span, visit, deps.storageRead, false)),
    ...bucket.contextSpans.map((span) => toSdkSpan(span, visit, deps.storageRead, true)),
  ];
  const selfNsById = computeSpanSelfTime(sdkSpans);

  const visitSpans = [...bucket.visitSpans].sort(compareSpanKey);

  const threadSet = new Set<'main' | number>();
  const kinds: Partial<Record<SpanKind, number>> = {};
  for (const span of visitSpans) {
    threadSet.add(span.thread);
    kinds[span.kind] = (kinds[span.kind] ?? 0) + 1;
  }
  const threads: ('main' | number)[] = [...threadSet].sort((a, b) => {
    if (a === 'main') return -1;
    if (b === 'main') return 1;
    return a - b;
  });

  const kindFilter = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
  const threadFilter = options.thread ?? 'all';
  const libNeedle = options.lib?.trim().toLowerCase();
  const includeBackground = options.includeBackground ?? true;
  const includeBodies = options.includeBodies === true;
  const minDurationMs = options.minDurationMs;

  const filtered: { span: StoredSpan; resolved: ReturnType<typeof resolveTimelineLibrary> }[] = [];
  for (const span of visitSpans) {
    const { ownWork } = attributionOf(span);
    if (!includeBackground && !ownWork) continue;
    if (kindFilter && !kindFilter.has(span.kind)) continue;
    if (threadFilter === 'main' && span.thread !== 'main') continue;
    if (threadFilter === 'background' && span.thread === 'main') continue;
    if (typeof threadFilter === 'number' && span.thread !== threadFilter) continue;

    const resolved = resolveTimelineLibrary(span, packageName);
    if (options.thirdParty !== undefined && resolved.thirdParty !== options.thirdParty) continue;
    if (libNeedle !== undefined) {
      if (libNeedle.length === 0) continue;
      if (
        !resolved.lib.toLowerCase().includes(libNeedle) &&
        !resolved.rawLib.toLowerCase().includes(libNeedle) &&
        !resolved.displayName.toLowerCase().includes(libNeedle)
      ) {
        continue;
      }
    }
    if (minDurationMs !== undefined && span.durationMs < minDurationMs) continue;
    filtered.push({ span, resolved });
  }

  const limit = Math.min(MAX_TIMELINE_LIMIT, Math.max(1, options.limit ?? DEFAULT_TIMELINE_LIMIT));
  const after = options.after;
  const remaining =
    after !== undefined ? filtered.filter(({ span }) => compareSpanKey(span, after) > 0) : filtered;
  const page = remaining.slice(0, limit);
  const hasMore = remaining.length > page.length;
  const lastEntry = page.at(-1)?.span;

  const enterMono = parseMonoNs(visit.startMonoNs);
  const exitMono = parseMonoNs(visit.endMonoNs);
  const endTs = visit.end ?? nowTs;
  const visitDurationMs =
    enterMono !== null && exitMono !== null && exitMono >= enterMono
      ? nsToMs(exitMono - enterMono)
      : Math.max(0, endTs - visit.start);

  const httpById = new Map<number, HttpExchange>();
  for (const exchange of snapshot.http ?? []) httpById.set(exchange.id, exchange);

  const spans = page.map(({ span, resolved }) => {
    const { attribution, ownWork } = attributionOf(span);
    const startMono = parseMonoNs(span.startNs);
    const startOffsetMs =
      enterMono !== null && startMono !== null ? nsToMs(startMono - enterMono) : span.ts - visit.start;
    const selfNs = selfNsById.get(span.id);
    const selfMs = selfNs !== undefined ? nsToMs(selfNs) : span.durationMs;
    const hideDbLabel = span.kind === 'db' && !deps.storageRead;

    let linkedHttp: Record<string, unknown> | undefined;
    if (span.ref?.http !== undefined) {
      const detail = deps.sessions.getHttpExchange(span.ref.http);
      const summary = detail ?? httpById.get(span.ref.http);
      if (summary) {
        linkedHttp = {
          ...exchangeView(summary),
          ...(includeBodies && detail
            ? {
                requestBody: bodyView(detail.requestBody, deps.networkBodies),
                responseBody: bodyView(detail.responseBody, deps.networkBodies),
              }
            : {}),
        };
      }
    }

    return {
      seqId: span.seqId,
      id: span.id,
      parent: span.parent ?? null,
      kind: span.kind,
      name: hideDbLabel ? DB_LABEL_HIDDEN : span.name,
      ...(hideDbLabel ? { labelHidden: true as const } : {}),
      lib: resolved.lib,
      thirdParty: resolved.thirdParty,
      ...(span.library
        ? { libraryKind: span.library.kind, libraryDisplayName: span.library.displayName }
        : {}),
      thread: span.thread,
      startNs: span.startNs,
      durNs: span.durNs,
      startOffsetMs: round(startOffsetMs, 2),
      ts: span.ts,
      startedAt: iso(span.ts),
      durationMs: round(span.durationMs, 2),
      selfMs: round(selfMs, 2),
      attribution,
      ownWork,
      confidence: span.confidence,
      carriedOver: span.carriedOver,
      approximate: span.approximate,
      ...(span.sectioned ? { sectioned: true as const } : {}),
      ...(span.startup ? { startup: true as const } : {}),
      ...(isAsyncSpan(span) && !(span.thread === 'main' && span.kind === 'api')
        ? { async: true as const }
        : {}),
      ...(span.ref !== undefined ? { ref: span.ref } : {}),
      ...(linkedHttp !== undefined ? { http: linkedHttp } : {}),
    };
  });

  const legacyVisit = visit.sdkVisitId === null && visit.startMonoNs === null && visitSpans.length === 0;
  const mergedPerfetto = resolvePerfettoForVisit(deps, visit, nowTs);

  return {
    untrusted: UNTRUSTED_NOTE,
    session: sessionView(session),
    visit: {
      id: visit.id,
      sdkVisitId: visit.sdkVisitId,
      screen: visit.screen,
      enterTs: visit.start,
      exitTs: visit.end,
      enteredAt: iso(visit.start),
      exitedAt: visit.end === null ? null : iso(visit.end),
      enterMonoNs: visit.startMonoNs,
      exitMonoNs: visit.endMonoNs,
      durationMs: round(visitDurationMs),
      ongoing: visit.end === null,
      approximate: visit.approximate,
    },
    ...(legacyVisit
      ? {
          note: 'No protocol 16 spans recorded for this visit (timeline spans require SDK device protocol 16).',
        }
      : {}),
    totalSpans: visitSpans.length,
    matchedSpans: filtered.length,
    returnedSpans: spans.length,
    limit,
    hasMore,
    nextCursor:
      hasMore && lastEntry
        ? encodeTimelineCursor({
            startNs: lastEntry.startNs,
            durNs: lastEntry.durNs,
            seqId: lastEntry.seqId,
          })
        : null,
    threads,
    kinds,
    spans,
    ...(mergedPerfetto !== null ? { perfetto: mergedPerfetto.timeline } : {}),
    bodiesAvailable: deps.networkBodies,
    ...(includeBodies ? { bodies: deps.networkBodies ? BODIES_UNTRUSTED : BODIES_HIDDEN } : {}),
    dbLabelsAvailable: deps.storageRead,
    ...(!deps.storageRead ? { dbLabelsNote: DB_LABELS_HIDDEN_NOTE } : {}),
  };
}
