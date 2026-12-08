/**
 * Loopback HTTP routes for Profiling Reports:
 *   GET  /api/reports/live         — build an unsaved live/last-session snapshot (`id: 'live'`)
 *   GET  /api/reports              — list persisted reports (`index.json`, auto-rebuilt if needed)
 *   POST /api/reports              — capture and persist the current/last session snapshot
 *   GET  /api/reports/:id          — read one persisted `ReportSnapshotV1`
 *   PATCH /api/reports/:id         — update editable metadata (`title`, `notes`, `tags`)
 *   DELETE /api/reports/:id        — delete one persisted report
 *   GET  /api/reports/:id/export   — download sanitized `<title>.lionscope-report.json` attachment
 *   POST /api/reports/import       — validate, re-redact, and persist an imported `ReportSnapshotV1`
 *
 * Security invariants:
 * - Exact loopback `Host` + port (`isAgentHost`), blocks `Sec-Fetch-Site: cross-site`, checks
 *   `isAllowedOrigin` whenever `Origin` is present.
 * - Mutations (`POST`, `PATCH`, `DELETE`) require `X-Lionscope-Report: 1` (CSRF header).
 * - `POST` and `PATCH` require `Content-Type: application/json` (bodyless `DELETE` does not).
 * - Streaming body limit (16 MiB on import -> `413` with `Connection: close` and clean drain/close)
 *   and read timeout (10 s -> `408`).
 * - Strict Zod validation (`422`) and forced URL/free-text/crash re-redaction on `POST /import`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  MAX_REPORT_NOTES_CHARS,
  MAX_REPORT_TAG_CHARS,
  MAX_REPORT_TAGS,
  MAX_REPORT_TITLE_CHARS,
  parseReportSnapshotObject,
  REPORT_ID_PATTERN,
  reportMetadataPatchSchema,
  type Permissions,
  type ReportSnapshotV1,
} from '@lionscope/protocol';
import { isAgentHost, isJsonContentType, STORAGE_READ_HEADER } from '../agent/http.ts';
import type { AgentEmulators, AgentSystemTrace } from '../agent/tool.ts';
import {
  buildReportSnapshot,
  redactReportSnapshot,
  ReportNotAvailableError,
  type ReportBuilderDeps,
  type ReportBuilderSessions,
} from '../reports/reportBuilder.ts';
import {
  generateReportId,
  ReportStoreError,
  type ReportStore,
  type ReportStoreErrorCode,
} from '../reports/reportStore.ts';
import { isAllowedOrigin } from './wsGateway.ts';

export const REPORTS_PATH = '/api/reports';
export const REPORT_HEADER = 'x-lionscope-report';
export const DEFAULT_REPORT_BODY_TIMEOUT_MS = 10_000;
const MAX_METADATA_BODY_BYTES = 64 * 1024;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

const EXPORT_SUBPATH = /^\/api\/reports\/([^/]+)\/export$/;
const ITEM_SUBPATH = /^\/api\/reports\/([^/]+)$/;

const createReportBodySchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_REPORT_TITLE_CHARS)
      .refine((value) => !CONTROL_OR_FORMAT.test(value), 'control or format character')
      .optional(),
    notes: z.string().max(MAX_REPORT_NOTES_CHARS).optional(),
    tags: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(MAX_REPORT_TAG_CHARS)
          .refine((value) => !CONTROL_OR_FORMAT.test(value), 'control or format character'),
      )
      .max(MAX_REPORT_TAGS)
      .optional(),
  })
  .strict();

const STORE_ERROR_STATUS: Readonly<Record<ReportStoreErrorCode, number>> = {
  invalid_id: 400,
  not_found: 404,
  quota_exceeded: 409,
  payload_too_large: 413,
  invalid_report: 422,
  security_violation: 403,
};

export interface ReportsHttpOptions {
  port: number;
  allowedOrigins: () => ReadonlySet<string>;
  permissions: () => Readonly<Permissions>;
  sessions: ReportBuilderSessions;
  emulators: Pick<AgentEmulators, 'getEmulators'>;
  systemTrace?: Pick<AgentSystemTrace, 'listCaptures'>;
  store: ReportStore;
  serverVersion: string;
  now: () => number;
  /** Request body read timeout in ms (defaults to 10 000 ms; overridable in tests). */
  bodyTimeoutMs?: number;
}

export function handlesReportsPath(pathname: string): boolean {
  return pathname === REPORTS_PATH || pathname.startsWith(`${REPORTS_PATH}/`);
}

/** Builds a safe, header-injection-free attachment filename ending in `.lionscope-report.json`. */
export function sanitizeExportFilename(title: string, id: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
  const safeId = REPORT_ID_PATTERN.test(id) ? id : 'report';
  const base = slug.length > 0 ? slug : safeId;
  return `${base}.lionscope-report.json`;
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
    timer.unref?.();

    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) {
        // Stop buffering and drain remaining inbound bytes so the 413 flushes cleanly.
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

function parseJsonBuffer(
  buffer: Buffer,
  allowEmptyObject: boolean,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (buffer.byteLength === 0) {
    return allowEmptyObject ? { ok: true, value: {} } : { ok: false, error: 'Request body is empty' };
  }
  try {
    return { ok: true, value: JSON.parse(buffer.toString('utf8')) };
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
}

function effectiveStorageRead(req: IncomingMessage, options: ReportsHttpOptions): boolean {
  return options.permissions().storageRead && req.headers[STORAGE_READ_HEADER] !== '0';
}

function builderDepsOf(options: ReportsHttpOptions): ReportBuilderDeps {
  return {
    sessions: options.sessions,
    emulators: options.emulators,
    ...(options.systemTrace ? { systemTrace: options.systemTrace } : {}),
    permissions: options.permissions,
    serverVersion: options.serverVersion,
    now: options.now,
  };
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
  if (isMutation) {
    if (req.headers[REPORT_HEADER] !== '1') {
      sendJson(req, res, 403, { error: `The ${REPORT_HEADER}: 1 header is required` });
      return;
    }
    if ((method === 'POST' || method === 'PATCH') && !isJsonContentType(req.headers['content-type'])) {
      sendJson(req, res, 415, { error: 'Content-Type must be application/json' });
      return;
    }
  }

  const timeoutMs = options.bodyTimeoutMs ?? DEFAULT_REPORT_BODY_TIMEOUT_MS;

  try {
    // 1. GET / HEAD /api/reports/live
    if (pathname === `${REPORTS_PATH}/live`) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(req, res, 405, { error: 'Use GET' });
        return;
      }
      const snapshot = buildReportSnapshot(builderDepsOf(options), {
        id: 'live',
        storageRead: effectiveStorageRead(req, options),
      });
      sendJson(req, res, 200, snapshot);
      return;
    }

    // 2. POST /api/reports/import
    if (pathname === `${REPORTS_PATH}/import`) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(req, res, 405, { error: 'Use POST' });
        return;
      }
      const body = await readRequestBody(req, options.store.maxReportBytes, timeoutMs);
      if (!body.ok) {
        sendBodyErrorAndClose(req, res, body);
        return;
      }
      const json = parseJsonBuffer(body.buffer, false);
      if (!json.ok) {
        sendJson(req, res, 400, { error: json.error });
        return;
      }
      const parsed = parseReportSnapshotObject(json.value);
      if (!parsed.ok) {
        sendJson(req, res, 422, { error: parsed.error });
        return;
      }

      // Re-apply URL, free-text, and crash redaction on every imported snapshot before saving.
      const redacted = redactReportSnapshot(parsed.value);
      const nowMs = Math.max(1, Math.trunc(options.now()));
      const withServerId: ReportSnapshotV1 = {
        ...redacted,
        id: generateReportId(nowMs),
        updatedAt: Math.max(redacted.createdAt, nowMs),
      };
      const revalidated = parseReportSnapshotObject(withServerId);
      if (!revalidated.ok) {
        sendJson(req, res, 422, { error: revalidated.error });
        return;
      }
      const saved = await options.store.save(revalidated.value);
      sendJson(req, res, 201, { report: saved.item, snapshot: saved.snapshot });
      return;
    }

    // 3. GET / HEAD / POST /api/reports
    if (pathname === REPORTS_PATH) {
      if (method === 'GET' || method === 'HEAD') {
        const reports = await options.store.list();
        const totalBytes = reports.reduce((sum, item) => sum + item.sizeBytes, 0);
        sendJson(req, res, 200, {
          reports,
          totalBytes,
          limits: {
            maxSavedReports: options.store.maxSavedReports,
            maxReportsTotalBytes: options.store.maxTotalBytes,
            maxReportBytes: options.store.maxReportBytes,
          },
        });
        return;
      }
      if (method === 'POST') {
        const body = await readRequestBody(req, MAX_METADATA_BODY_BYTES, timeoutMs);
        if (!body.ok) {
          sendBodyErrorAndClose(req, res, body);
          return;
        }
        const json = parseJsonBuffer(body.buffer, true);
        if (!json.ok) {
          sendJson(req, res, 400, { error: json.error });
          return;
        }
        const meta = createReportBodySchema.safeParse(json.value);
        if (!meta.success) {
          sendJson(req, res, 422, {
            error: meta.error.issues.map((i) => i.message).join('; '),
          });
          return;
        }
        const snapshot = buildReportSnapshot(builderDepsOf(options), {
          id: generateReportId(options.now()),
          ...(meta.data.title !== undefined ? { title: meta.data.title } : {}),
          ...(meta.data.notes !== undefined ? { notes: meta.data.notes } : {}),
          ...(meta.data.tags !== undefined ? { tags: meta.data.tags } : {}),
          storageRead: effectiveStorageRead(req, options),
        });
        const saved = await options.store.save(snapshot);
        sendJson(req, res, 201, { report: saved.item, snapshot: saved.snapshot });
        return;
      }
      res.setHeader('Allow', 'GET, HEAD, POST');
      sendJson(req, res, 405, { error: 'Use GET or POST' });
      return;
    }

    // 4. GET / HEAD /api/reports/:id/export
    const exportMatch = EXPORT_SUBPATH.exec(pathname);
    if (exportMatch?.[1]) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(req, res, 405, { error: 'Use GET' });
        return;
      }
      const id = decodeSegment(exportMatch[1]);
      if (id === null || !REPORT_ID_PATTERN.test(id)) {
        sendJson(req, res, 400, { error: 'Invalid report id' });
        return;
      }
      const { snapshot, rawJson, sizeBytes } = await options.store.getWithRaw(id);
      const filename = sanitizeExportFilename(snapshot.title, snapshot.id);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      setCommonHeaders(res);
      res.setHeader('Content-Length', sizeBytes);
      res.end(method === 'HEAD' ? undefined : rawJson);
      return;
    }

    // 5. GET / HEAD / PATCH / DELETE /api/reports/:id
    const itemMatch = ITEM_SUBPATH.exec(pathname);
    if (itemMatch?.[1]) {
      const id = decodeSegment(itemMatch[1]);
      if (id === null || !REPORT_ID_PATTERN.test(id)) {
        sendJson(req, res, 400, { error: 'Invalid report id' });
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        const snapshot = await options.store.get(id);
        sendJson(req, res, 200, snapshot);
        return;
      }
      if (method === 'PATCH') {
        const body = await readRequestBody(req, MAX_METADATA_BODY_BYTES, timeoutMs);
        if (!body.ok) {
          sendBodyErrorAndClose(req, res, body);
          return;
        }
        const json = parseJsonBuffer(body.buffer, false);
        if (!json.ok) {
          sendJson(req, res, 400, { error: json.error });
          return;
        }
        const parsedPatch = reportMetadataPatchSchema.safeParse(json.value);
        if (!parsedPatch.success) {
          sendJson(req, res, 422, {
            error: parsedPatch.error.issues.map((i) => i.message).join('; '),
          });
          return;
        }
        const updated = await options.store.updateMetadata(id, parsedPatch.data);
        sendJson(req, res, 200, { report: updated.item });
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
    if (error instanceof ReportNotAvailableError) {
      sendJson(req, res, 404, { error: error.message });
      return;
    }
    if (error instanceof ReportStoreError) {
      sendJson(req, res, STORE_ERROR_STATUS[error.code], { error: error.message });
      return;
    }
    throw error;
  }
}
