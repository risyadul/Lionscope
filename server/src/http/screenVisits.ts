/**
 * HTTP read routes for per-screen visits, summaries, keyset-paged timelines, and compact flame views (ADR 0005):
 *   GET /api/screens/visits
 *   GET /api/screens/visits/:id/summary
 *   GET /api/screens/visits/:id/timeline
 *   GET /api/screens/visits/:id/flame
 *
 * Read-only, loopback-only (exact Host/port, same-origin/allowed-origin, cross-site blocked),
 * no new permission required. HTTP request/response bodies inside responses follow the Network
 * bodies permission (plus optional client restriction header `X-Lionscope-Network-Bodies: 0`),
 * and database span labels follow the Storage read permission (plus optional client restriction
 * header `X-Lionscope-Storage-Read: 0`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SPAN_KINDS, type Permissions, type SpanKind } from '@lionscope/protocol';
import { isAgentHost, NETWORK_BODIES_HEADER, STORAGE_READ_HEADER } from '../agent/http.ts';
import {
  decodeTimelineCursor,
  decodeVisitCursor,
  DEFAULT_TIMELINE_LIMIT,
  DEFAULT_VISIT_LIST_LIMIT,
  getScreenVisitSummary,
  getScreenVisitTimeline,
  listScreenVisits,
  MAX_TIMELINE_LIMIT,
  MAX_VISIT_LIST_LIMIT,
  type ScreenSummaryDeps,
  type ThreadFilter,
  type TimelineCursor,
} from '../agent/screenSummaryService.ts';
import type { AgentEmulators, AgentSessions, AgentSystemTrace } from '../agent/tool.ts';
import type { WindowLabel } from '../agent/views.ts';
import { buildVisitFlameResponse } from '../reports/reportBuilder.ts';
import { isAllowedOrigin } from './wsGateway.ts';

export const SCREENS_API_PREFIX = '/api/screens/';
const VISITS_PATH = '/api/screens/visits';
const VISIT_SUBPATH = /^\/api\/screens\/visits\/([^/]+)\/(summary|timeline|flame)$/;

const POSITIVE_INT = /^[1-9]\d*$/;
const VALID_WINDOWS: ReadonlySet<string> = new Set(['1m', '5m', '10m']);
const VALID_SPAN_KINDS: ReadonlySet<string> = new Set(SPAN_KINDS);

class BadRequestError extends Error {}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(req.method === 'HEAD' ? undefined : text);
}

function parseVisitId(raw: string): number {
  if (!POSITIVE_INT.test(raw)) throw new BadRequestError(`Invalid screen visit id "${raw}"`);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) throw new BadRequestError(`Invalid screen visit id "${raw}"`);
  return id;
}

function parseIntParam(
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new BadRequestError(`${name} must be an integer between ${min} and ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRequestError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseBoolParam(params: URLSearchParams, name: string): boolean | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new BadRequestError(`${name} must be true or false`);
}

function parseVisitCursorParam(params: URLSearchParams): number | undefined {
  const raw = params.get('cursor');
  if (raw === null) return undefined;
  const afterId = decodeVisitCursor(raw);
  if (afterId === null) throw new BadRequestError('Invalid cursor');
  return afterId;
}

function parseTimelineCursorParam(params: URLSearchParams): TimelineCursor | undefined {
  const raw = params.get('cursor');
  if (raw === null) return undefined;
  const after = decodeTimelineCursor(raw);
  if (after === null) throw new BadRequestError('Invalid cursor');
  return after;
}

function parseKindsParam(params: URLSearchParams): SpanKind[] | undefined {
  const rawValues = params.getAll('kind');
  if (rawValues.length === 0) return undefined;
  const out: SpanKind[] = [];
  for (const raw of rawValues) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length === 0) throw new BadRequestError('kind cannot be empty');
      if (!VALID_SPAN_KINDS.has(trimmed)) {
        throw new BadRequestError(`Invalid span kind "${trimmed}"`);
      }
      out.push(trimmed as SpanKind);
    }
  }
  return out;
}

function parseThreadParam(params: URLSearchParams): ThreadFilter {
  const raw = params.get('thread');
  if (raw === null || raw === 'all') return 'all';
  if (raw === 'main' || raw === 'background') return raw;
  if (POSITIVE_INT.test(raw)) {
    const tid = Number(raw);
    if (Number.isSafeInteger(tid) && tid >= 1) return tid;
  }
  throw new BadRequestError('thread must be all, main, background, or a positive integer tid');
}

function parseMinDurationParam(params: URLSearchParams): number | undefined {
  const raw = params.get('minDurationMs');
  if (raw === null) return undefined;
  if (raw.trim() === '') throw new BadRequestError('minDurationMs must be a non-negative number');
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestError('minDurationMs must be a non-negative number');
  }
  return value;
}

function parseStringParam(params: URLSearchParams, name: string, maxChars: number): string | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (raw.trim().length === 0 || raw.length > maxChars) {
    throw new BadRequestError(`${name} must be 1-${maxChars} non-blank characters`);
  }
  return raw;
}

export interface ScreenVisitsHttpOptions {
  port: number;
  allowedOrigins: () => ReadonlySet<string>;
  permissions: () => Readonly<Permissions>;
  sessions: ScreenSummaryDeps['sessions'];
  emulators: Pick<AgentEmulators, 'getEmulators'>;
  systemTrace?: Pick<AgentSystemTrace, 'listCaptures'>;
  now: () => number;
}

/** Handles `GET / HEAD` requests under `/api/screens/`. */
export function handleScreenVisitsHttp(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: ScreenVisitsHttpOptions,
): void {
  const origin = req.headers.origin;
  const crossSite = req.headers['sec-fetch-site'] === 'cross-site';
  if (
    !isAgentHost(req.headers.host, options.port) ||
    crossSite ||
    (origin !== undefined && !isAllowedOrigin(origin, options.allowedOrigins()))
  ) {
    sendJson(req, res, 403, { error: 'Forbidden' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendJson(req, res, 405, { error: 'Use GET' });
    return;
  }

  let params: URLSearchParams;
  try {
    params = new URL(req.url ?? pathname, 'http://localhost').searchParams;
  } catch {
    sendJson(req, res, 400, { error: 'Bad request' });
    return;
  }

  const perms = options.permissions();
  const deps: ScreenSummaryDeps = {
    sessions: options.sessions as Pick<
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
    >,
    emulators: options.emulators,
    ...(options.systemTrace ? { systemTrace: options.systemTrace } : {}),
    now: options.now,
    networkBodies: perms.networkBodies && req.headers[NETWORK_BODIES_HEADER] !== '0',
    storageRead: perms.storageRead && req.headers[STORAGE_READ_HEADER] !== '0',
  };

  try {
    if (pathname === VISITS_PATH) {
      const windowRaw = params.get('window');
      if (windowRaw !== null && !VALID_WINDOWS.has(windowRaw)) {
        throw new BadRequestError('window must be 1m, 5m, or 10m');
      }
      const screen = parseStringParam(params, 'screen', 256);
      const limit = parseIntParam(params, 'limit', 1, MAX_VISIT_LIST_LIMIT, DEFAULT_VISIT_LIST_LIMIT);
      const afterId = parseVisitCursorParam(params);
      const data = listScreenVisits(deps, {
        ...(windowRaw !== null ? { window: windowRaw as WindowLabel } : {}),
        ...(screen !== undefined ? { screen } : {}),
        limit,
        ...(afterId !== undefined ? { afterId } : {}),
      });
      sendJson(req, res, 200, data);
      return;
    }

    const match = VISIT_SUBPATH.exec(pathname);
    if (!match?.[1] || !match[2]) {
      sendJson(req, res, 404, { error: 'Not found' });
      return;
    }

    const visitId = parseVisitId(match[1]);
    const visit = deps.sessions.getScreenVisit(visitId);
    if (!visit) {
      sendJson(req, res, 404, {
        error: `No screen visit ${visitId}: it never existed or is no longer kept (10-minute window)`,
      });
      return;
    }

    if (match[2] === 'summary') {
      const topLibrariesLimit = parseIntParam(params, 'topLibrariesLimit', 1, 50, 10);
      const includeMethodStats = parseBoolParam(params, 'includeMethodStats') ?? false;
      const includeBodies = parseBoolParam(params, 'includeBodies') ?? false;
      const data = getScreenVisitSummary(deps, visit, {
        topLibrariesLimit,
        includeMethodStats,
        includeBodies,
      });
      sendJson(req, res, 200, data);
      return;
    }

    if (match[2] === 'flame') {
      const data = buildVisitFlameResponse(deps, visit);
      sendJson(req, res, 200, data);
      return;
    }

    const kinds = parseKindsParam(params);
    const thread = parseThreadParam(params);
    const lib = parseStringParam(params, 'lib', 256);
    const thirdParty = parseBoolParam(params, 'thirdParty');
    const minDurationMs = parseMinDurationParam(params);
    const includeBackground = parseBoolParam(params, 'includeBackground') ?? true;
    const includeBodies = parseBoolParam(params, 'includeBodies') ?? false;
    const limit = parseIntParam(params, 'limit', 1, MAX_TIMELINE_LIMIT, DEFAULT_TIMELINE_LIMIT);
    const after = parseTimelineCursorParam(params);
    const data = getScreenVisitTimeline(deps, visit, {
      ...(kinds !== undefined ? { kinds } : {}),
      thread,
      ...(lib !== undefined ? { lib } : {}),
      ...(thirdParty !== undefined ? { thirdParty } : {}),
      ...(minDurationMs !== undefined ? { minDurationMs } : {}),
      includeBackground,
      includeBodies,
      limit,
      ...(after !== undefined ? { after } : {}),
    });
    sendJson(req, res, 200, data);
  } catch (error) {
    if (error instanceof BadRequestError) {
      sendJson(req, res, 400, { error: error.message });
      return;
    }
    throw error;
  }
}
