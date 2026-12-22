/**
 * Loopback HTTP routes for Lionscope Reports (ADR 0006 §6):
 *   GET    /api/reports/sessions                         — list recorded sessions + store limits
 *   GET    /api/reports/sessions/:id                     — read raw session records + R2 analysis
 *   GET    /api/reports/sessions/:id/visits/:visitId/detail — read per-visit detail spans + method stats
 *   PATCH  /api/reports/sessions/:id                     — rename (`title`) or pin (`kept`)
 *   DELETE /api/reports/sessions/:id                     — delete a non-recording session
 *   POST   /api/reports/sessions/:id/export              — download single-JSON `RecordedSessionV1`
 *   POST   /api/reports/import                           — validate and store an imported JSON session
 *
 * Security invariants (ported from closed PR #143 `server/src/http/reports.ts`):
 * - Exact loopback `Host` + port (`isAgentHost`), blocks `Sec-Fetch-Site: cross-site`, checks
 *   `isAllowedOrigin` whenever `Origin` is present.
 * - Mutations (`POST`, `PATCH`, `DELETE`) require `X-Lionscope-Report: 1` (CSRF header).
 * - JSON mutations (`PATCH`, `POST /import`) require `Content-Type: application/json`; bodyless
 *   mutations (`DELETE`, `POST .../export`) do not.
 * - Streaming body limit (8 MiB on import -> `413` with `Connection: close`) and read timeout
 *   (`10 s` -> `408`).
 * - Session ids are decoded and validated with `isValidRecordedSessionId` against path traversal.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  analyzeRecordedSession,
  isValidRecordedSessionId,
  parseRecordedSessionMetaPatch,
} from '@lionscope/protocol/reports';
import { isAgentHost, isAllowedOrigin, isJsonContentType } from './httpGuards.ts';
import type { RecorderStatus } from '../reports/recorderTypes.ts';
import {
  SessionStoreError,
  type RecordedSessionStore,
  type SessionStoreErrorCode,
} from '../reports/sessionStore.ts';

export const REPORTS_API_PREFIX = '/api/reports';
export const REPORT_HEADER = 'x-lionscope-report';
export const DEFAULT_REPORT_BODY_TIMEOUT_MS = 10_000;
const MAX_METADATA_BODY_BYTES = 64 * 1024;
const POSITIVE_INT = /^[1-9]\d*$/;

const SESSIONS_LIST_PATH = `${REPORTS_API_PREFIX}/sessions`;
const IMPORT_PATH = `${REPORTS_API_PREFIX}/import`;
const EXPORT_SUBPATH = /^\/api\/reports\/sessions\/([^/]+)\/export$/;
const VISIT_DETAIL_SUBPATH = /^\/api\/reports\/sessions\/([^/]+)\/visits\/([^/]+)\/detail$/;
const SESSION_ITEM_SUBPATH = /^\/api\/reports\/sessions\/([^/]+)$/;

const STORE_ERROR_STATUS: Readonly<Record<SessionStoreErrorCode, number>> = {
  invalid_id: 400,
  invalid_json: 400,
  security_violation: 403,
  not_found: 404,
  active_recording: 409,
  quota_exceeded: 409,
  payload_too_large: 413,
  invalid_session: 422,
};

export interface ReportsHttpOptions {
  port: number;
  allowedOrigins: () => ReadonlySet<string>;
  store: RecordedSessionStore;
  recorderStatus?: () => RecorderStatus;
  /** Request body read timeout in ms (defaults to 10 000 ms; overridable in tests). */
  bodyTimeoutMs?: number;
}

export function handlesReportsPath(pathname: string): boolean {
  return pathname === REPORTS_API_PREFIX || pathname.startsWith(`${REPORTS_API_PREFIX}/`);
}

/** Builds a safe, header-injection-free attachment filename ending in `.lionscope-session.json`. */
export function sanitizeExportFilename(title: string, id: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
  const safeId = isValidRecordedSessionId(id) ? id : 'session';
  const base = slug.length > 0 ? slug : safeId;
  return `${base}.lionscope-session.json`;
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  closeConnection = false,
): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  setCommonHeaders(res);
  if (closeConnection) res.setHeader('Connection', 'close');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(req.method === 'HEAD' ? undefined : text);
}

type BodyReadResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; status: 408 | 413 | 400; error: string; closeConnection: boolean };

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle: unknown = timer;
  if (
    typeof handle === 'object' &&
    handle !== null &&
    'unref' in handle &&
    typeof handle.unref === 'function'
  ) {
    handle.unref();
  }
}

/**
 * Streams a request body enforcing both a strict UTF-8 byte cap (`413`) and an overall read
 * timeout (`408`). On `413` or `408`, marks `closeConnection: true` and drains the incoming
 * stream cleanly so the error response reaches the client before the socket closes.
 */
function readRequestBody(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<BodyReadResult> {
  const rawLength = req.headers['content-length'];
  if (typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim())) {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.resolve({
        ok: false,
        status: 413,
        error: `Request body exceeds ${maxBytes} bytes`,
        closeConnection: true,
      });
    }
  }

  return new Promise<BodyReadResult>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const finish = (result: BodyReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      req.pause();
      finish({
        ok: false,
        status: 408,
        error: `Request body timed out after ${timeoutMs} ms`,
        closeConnection: true,
      });
    }, timeoutMs);
    unrefTimer(timer);

    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) {
        req.off('data', onData);
        req.resume();
        finish({
          ok: false,
          status: 413,
          error: `Request body exceeds ${maxBytes} bytes`,
          closeConnection: true,
        });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      finish({ ok: true, buffer: Buffer.concat(chunks) });
    };

    const onError = () => {
      finish({ ok: false, status: 400, error: 'Failed to read request body', closeConnection: true });
    };

    const onAborted = () => {
      finish({ ok: false, status: 400, error: 'Request aborted', closeConnection: true });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function sendBodyErrorAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  result: Extract<BodyReadResult, { ok: false }>,
): void {
  sendJson(req, res, result.status, { error: result.error }, result.closeConnection);
  if (result.closeConnection) {
    res.once('finish', () => {
      if (req.socket && !req.socket.destroyed) req.socket.end();
    });
  }
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseSessionIdSegment(raw: string): string | null {
  const decoded = decodeSegment(raw);
  return decoded !== null && isValidRecordedSessionId(decoded) ? decoded : null;
}

function parseVisitIdSegment(raw: string): number | null {
  const decoded = decodeSegment(raw);
  if (decoded === null || !POSITIVE_INT.test(decoded)) return null;
  const id = Number(decoded);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

/** Handles all `/api/reports` routes. */
export async function handleReportsHttp(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: ReportsHttpOptions,
): Promise<void> {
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

  const method = req.method ?? 'GET';
  const isMutation = method === 'POST' || method === 'PATCH' || method === 'DELETE';
  if (isMutation && req.headers[REPORT_HEADER] !== '1') {
    sendJson(req, res, 403, { error: `The ${REPORT_HEADER}: 1 header is required` });
    return;
  }

  const timeoutMs = options.bodyTimeoutMs ?? DEFAULT_REPORT_BODY_TIMEOUT_MS;

  try {
    // 1. POST /api/reports/import
    if (pathname === IMPORT_PATH) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(req, res, 405, { error: 'Use POST' });
        return;
      }
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(req, res, 415, { error: 'Content-Type must be application/json' });
        return;
      }
      const body = await readRequestBody(req, options.store.maxSessionBytes, timeoutMs);
      if (!body.ok) {
        sendBodyErrorAndClose(req, res, body);
        return;
      }
      if (body.buffer.byteLength === 0) {
        sendJson(req, res, 400, { error: 'Request body is empty' });
        return;
      }
      const imported = await options.store.importSession(body.buffer.toString('utf8'));
      sendJson(req, res, 201, {
        session: imported.item,
        analysis: analyzeRecordedSession(imported.session),
      });
      return;
    }

    // 2. GET / HEAD /api/reports/sessions
    if (pathname === SESSIONS_LIST_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(req, res, 405, { error: 'Use GET' });
        return;
      }
      const listing = await options.store.listWithSummary();
      sendJson(req, res, 200, {
        ...listing,
        ...(options.recorderStatus ? { recorder: options.recorderStatus() } : {}),
      });
      return;
    }

    // 3. POST /api/reports/sessions/:id/export
    const exportMatch = EXPORT_SUBPATH.exec(pathname);
    if (exportMatch?.[1]) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(req, res, 405, { error: 'Use POST' });
        return;
      }
      const id = parseSessionIdSegment(exportMatch[1]);
      if (id === null) {
        sendJson(req, res, 400, { error: 'Invalid session id' });
        return;
      }
      const { session, rawJson, sizeBytes } = await options.store.exportSession(id);
      const filename = sanitizeExportFilename(session.header.title, session.header.id);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      setCommonHeaders(res);
      res.setHeader('Content-Length', sizeBytes);
      res.end(rawJson);
      return;
    }

    // 4. GET / HEAD /api/reports/sessions/:id/visits/:visitId/detail
    const detailMatch = VISIT_DETAIL_SUBPATH.exec(pathname);
    if (detailMatch?.[1] && detailMatch[2]) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(req, res, 405, { error: 'Use GET' });
        return;
      }
      const id = parseSessionIdSegment(detailMatch[1]);
      if (id === null) {
        sendJson(req, res, 400, { error: 'Invalid session id' });
        return;
      }
      const visitId = parseVisitIdSegment(detailMatch[2]);
      if (visitId === null) {
        sendJson(req, res, 400, { error: 'Invalid visit id' });
        return;
      }
      const detail = await options.store.getVisitDetail(id, visitId);
      sendJson(req, res, 200, detail);
      return;
    }

    // 5. GET / HEAD / PATCH / DELETE /api/reports/sessions/:id
    const itemMatch = SESSION_ITEM_SUBPATH.exec(pathname);
    if (itemMatch?.[1]) {
      const id = parseSessionIdSegment(itemMatch[1]);
      if (id === null) {
        sendJson(req, res, 400, { error: 'Invalid session id' });
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        const loaded = await options.store.read(id);
        const analysis = analyzeRecordedSession(loaded.session);
        sendJson(req, res, 200, {
          session: {
            header: loaded.session.header,
            visits: loaded.session.visits,
            startups: loaded.session.startups,
            buckets: loaded.session.buckets,
            crashes: loaded.session.crashes,
            anrs: loaded.session.anrs,
            truncations: loaded.session.truncations,
          },
          detailRefs: loaded.session.details.map((detail) => ({
            visitId: detail.visitId,
            screenKey: detail.screenKey,
            slot: detail.slot,
            spanCount: detail.spans.length,
            spansTruncated: detail.spansTruncated,
            hasMethodStats: detail.methodStats !== null,
          })),
          analysis,
          sizeBytes: loaded.sizeBytes,
          active: loaded.active,
          droppedTrailingLine: loaded.droppedTrailingLine,
        });
        return;
      }
      if (method === 'PATCH') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(req, res, 415, { error: 'Content-Type must be application/json' });
          return;
        }
        const body = await readRequestBody(req, MAX_METADATA_BODY_BYTES, timeoutMs);
        if (!body.ok) {
          sendBodyErrorAndClose(req, res, body);
          return;
        }
        if (body.buffer.byteLength === 0) {
          sendJson(req, res, 400, { error: 'Request body is empty' });
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(body.buffer.toString('utf8'));
        } catch {
          sendJson(req, res, 400, { error: 'Invalid JSON' });
          return;
        }
        const parsedPatch = parseRecordedSessionMetaPatch(parsedJson);
        if (!parsedPatch.ok) {
          sendJson(req, res, 422, { error: parsedPatch.error });
          return;
        }
        const updated = await options.store.updateMetadata(id, parsedPatch.value);
        sendJson(req, res, 200, { session: updated });
        return;
      }
      if (method === 'DELETE') {
        await options.store.delete(id);
        sendJson(req, res, 200, { ok: true, id });
        return;
      }
      res.setHeader('Allow', 'GET, HEAD, PATCH, DELETE');
      sendJson(req, res, 405, { error: 'Use GET, PATCH, or DELETE' });
      return;
    }

    sendJson(req, res, 404, { error: 'Not found' });
  } catch (error) {
    if (error instanceof SessionStoreError) {
      sendJson(req, res, STORE_ERROR_STATUS[error.code], { error: error.message });
      return;
    }
    throw error;
  }
}
