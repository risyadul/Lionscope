import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAllowedOrigin } from './httpGuards.ts';
import { TRACE_ID } from '../perfetto/systemTraceStore.ts';
import { traceOptions } from '../perfetto/androidTrace.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { isValidPackageName, isValidSerial } from '@lionscope/protocol';
import type { Permissions } from '@lionscope/protocol';
import { isAgentHost, isJsonContentType, STORAGE_READ_HEADER } from '../agent/http.ts';
import { SETTINGS_HEADER } from './permissions.ts';
import { PerfettoError } from '../perfetto/errors.ts';
import type { PerfettoErrorCode } from '../perfetto/errors.ts';
import { MAX_CAPTURE_DURATION_MS, MIN_CAPTURE_DURATION_MS } from '../perfetto/traceConfig.ts';
import type { SystemTraceService } from '../perfetto/systemTraceService.ts';
import { activeCaptureView, storedCaptureView, traceProcessorView } from '../perfetto/views.ts';
import type { SessionManager } from '../session/sessionManager.ts';

export const SYSTEM_TRACE_PATH = '/api/system-trace';
export const SYSTEM_TRACE_PREPARE_PATH = '/api/system-trace/prepare';
export const SYSTEM_TRACE_START_PATH = '/api/system-trace/start';
export const SYSTEM_TRACE_STOP_PATH = '/api/system-trace/stop';
export const SYSTEM_TRACE_DOWNLOAD_PATH = '/api/system-trace/trace-processor/download';
export const EXPORT_NOTICE_HEADER = 'X-Lionscope-Export-Notice';
const SYSTEM_TRACE_EXPORT_PATTERN = /^\/api\/system-trace\/([A-Za-z0-9_-]{1,128})\/export\.pftrace$/;

const pinBodySchema = z.object({ id: z.string().regex(TRACE_ID), kept: z.boolean() }).strict();

const MAX_BODY_BYTES = 4096;

const ERROR_STATUS: Readonly<Record<PerfettoErrorCode, number>> = {
  android_cli_unavailable: 503,
  traced_disabled: 422,
  unsupported_api: 422,
  capture_in_progress: 409,
  no_active_capture: 404,
  capture_not_found: 404,
  trace_processor_unconfirmed: 428,
  trace_processor_unavailable: 503,
  trace_too_large: 413,
  capture_failed: 422,
};

const startBodySchema = z
  .object({
    serial: z.string().refine(isValidSerial, 'invalid adb serial').optional(),
    packageName: z.string().refine(isValidPackageName, 'invalid Android package name').optional(),
    ...traceOptions.shape,
    durationMs: z.number().int().min(MIN_CAPTURE_DURATION_MS).max(MAX_CAPTURE_DURATION_MS).optional(),
  })
  .strict();

const stopBodySchema = z
  .object({
    keepSession: z.boolean().optional(),
    serial: z.string().refine(isValidSerial, 'invalid adb serial').optional(),
  })
  .strict();

const downloadBodySchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  if (!isJsonContentType(req.headers['content-type'])) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json' };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.setTimeout(3000, () => req.destroy());
  try {
    for await (const raw of req) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: `Request body exceeds ${MAX_BODY_BYTES} bytes` };
      }
      chunks.push(chunk);
    }
  } finally {
    req.setTimeout(0);
  }
  if (size === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON' };
  }
}

export function handlesSystemTracePath(pathname: string): boolean {
  return (
    pathname === SYSTEM_TRACE_PATH ||
    pathname === SYSTEM_TRACE_PREPARE_PATH ||
    pathname === SYSTEM_TRACE_START_PATH ||
    pathname === SYSTEM_TRACE_STOP_PATH ||
    pathname === SYSTEM_TRACE_DOWNLOAD_PATH ||
    SYSTEM_TRACE_EXPORT_PATTERN.test(pathname)
  );
}

export async function handleSystemTrace(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: {
    port: number;
    allowedOrigins: ReadonlySet<string>;
    systemTrace: SystemTraceService;
    sessions: SessionManager;
    permissions?: () => Readonly<Permissions>;
  },
): Promise<void> {
  const crossSite = req.headers['sec-fetch-site'] === 'cross-site';
  if (
    !isAgentHost(req.headers.host, options.port) ||
    crossSite ||
    (req.headers.origin !== undefined &&
      (!isAllowedOrigin(req.headers.origin, options.allowedOrigins) ||
        !options.allowedOrigins.has(req.headers.origin)))
  ) {
    sendJson(res, 403, { ok: false, error: 'Forbidden' });
    return;
  }

  try {
    const exportMatch = SYSTEM_TRACE_EXPORT_PATTERN.exec(pathname);
    if (exportMatch?.[1]) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { ok: false, error: 'Use GET' });
        return;
      }
      const captureId = exportMatch[1];
      const session = options.sessions.getSessionState();
      const capture = options.systemTrace.getCapture(captureId);
      const sameTarget =
        capture !== null &&
        (session.serial === null || capture.serial === session.serial) &&
        (session.packageName === null || capture.packageName === session.packageName);
      const storageRead =
        (options.permissions?.().storageRead ?? true) && req.headers[STORAGE_READ_HEADER] !== '0';
      const prepared = await options.systemTrace.prepareExportCapture(captureId, {
        spans: sameTarget ? options.sessions.getSpans() : [],
        visits: sameTarget ? options.sessions.getScreenVisits() : [],
        sessionPid: sameTarget ? session.pid : null,
        clockAnchor: sameTarget ? options.sessions.getClockAnchor() : null,
        clockOffsetMs: sameTarget ? options.sessions.getClockOffsetMs() : 0,
        storageRead,
      });

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${prepared.fileName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader(EXPORT_NOTICE_HEADER, prepared.notice);
      res.setHeader('Content-Length', prepared.totalBytes);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const handle = await open(prepared.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      await new Promise<void>((resolve) => {
        const stream = handle.createReadStream();
        const finish = () => resolve();
        res.once('close', () => {
          if (!stream.destroyed) stream.destroy();
          finish();
        });
        res.once('error', () => {
          if (!stream.destroyed) stream.destroy();
          finish();
        });
        stream.once('error', () => {
          if (!res.destroyed) res.destroy();
          finish();
        });
        stream.once('end', () => {
          if (res.writableEnded || res.destroyed) {
            finish();
            return;
          }
          if (prepared.overlayBytes.byteLength > 0) {
            res.end(prepared.overlayBytes, finish);
          } else {
            res.end(finish);
          }
        });
        stream.pipe(res, { end: false });
      });
      return;
    }
    if (pathname === SYSTEM_TRACE_PATH) {
      if (req.method === 'PATCH') {
        if (req.headers[SETTINGS_HEADER] !== '1') {
          sendJson(res, 403, { ok: false, error: 'Missing settings header.' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { ok: false, error: body.error });
          return;
        }
        const parsed = pinBodySchema.safeParse(body.value);
        if (!parsed.success) {
          sendJson(res, 400, { ok: false, error: 'Expected trace id and kept boolean.' });
          return;
        }
        options.systemTrace.store.setKept(parsed.data.id, parsed.data.kept);
        sendJson(res, 200, { ok: true, ...parsed.data });
        return;
      }
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET, PATCH');
        sendJson(res, 405, { ok: false, error: 'Use GET' });
        return;
      }
      const traceProcessor = await options.systemTrace.traceProcessorStatus();
      if (traceProcessor.status === 'ready') {
        await options.systemTrace.reparsePendingCaptures();
      }
      sendJson(res, 200, {
        ok: true,
        capabilities: await options.systemTrace.android.capabilities(),
        preparedSessions: options.systemTrace.preparedSessions(),
        activeCaptures: options.systemTrace.activeCaptures().map(activeCaptureView),
        captures: options.systemTrace.listCaptures().map(storedCaptureView),
        traceProcessor: traceProcessorView(traceProcessor),
      });
      return;
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { ok: false, error: 'Use POST' });
      return;
    }

    if (pathname === SYSTEM_TRACE_DOWNLOAD_PATH) {
      if (req.headers[SETTINGS_HEADER] !== '1') {
        sendJson(res, 403, { ok: false, error: `The ${SETTINGS_HEADER}: 1 header is required` });
        return;
      }
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error });
        return;
      }
      const parsed = downloadBodySchema.safeParse(body.value);
      if (!parsed.success) {
        sendJson(res, 400, { ok: false, error: 'Send {"confirm": true} to confirm the one-time download.' });
        return;
      }
      const result = await options.systemTrace.downloadTraceProcessorConfirmed();
      sendJson(res, 200, {
        ok: true,
        traceProcessor: traceProcessorView(result.traceProcessor),
        parsedCaptureIds: result.parsedCaptureIds,
      });
      return;
    }

    const body = await readJsonBody(req);
    if (!body.ok) {
      sendJson(res, body.status, { ok: false, error: body.error });
      return;
    }

    const abort = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    if (pathname === SYSTEM_TRACE_START_PATH || pathname === SYSTEM_TRACE_PREPARE_PATH) {
      const parsed = startBodySchema.safeParse(body.value);
      if (!parsed.success) {
        sendJson(res, 400, { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }
      const session = options.sessions.getSessionState();
      const serial = parsed.data.serial ?? session.serial;
      const packageName = parsed.data.packageName ?? session.packageName;
      if (!serial || !packageName) {
        sendJson(res, 400, {
          ok: false,
          error: 'Start a profiling session first, or pass both serial and packageName.',
        });
        return;
      }
      const pid = session.serial === serial && session.packageName === packageName ? session.pid : null;
      const { durationMs, serial: _serial, packageName: _pkg, ...extra } = parsed.data;
      const input = {
        ...extra,
        serial,
        packageName,
        pid,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
      if (pathname === SYSTEM_TRACE_PREPARE_PATH) {
        const prepared = await options.systemTrace.prepareCapture(input, { signal: abort.signal });
        sendJson(res, 200, { ok: true, prepared });
        return;
      }
      const active = await options.systemTrace.startCapture(input, { signal: abort.signal });
      sendJson(res, 200, { ok: true, capture: activeCaptureView(active) });
      return;
    }

    if (pathname === SYSTEM_TRACE_STOP_PATH) {
      const parsed = stopBodySchema.safeParse(body.value);
      if (!parsed.success) {
        sendJson(res, 400, { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') });
        return;
      }
      const session = options.sessions.getSessionState();
      const serial = options.systemTrace.resolveStopSerial(parsed.data.serial, session.serial);
      if (!serial) {
        sendJson(res, 404, {
          ok: false,
          code: 'no_active_capture',
          error: 'No active system trace capture.',
        });
        return;
      }
      const record = await options.systemTrace.stopOrCancel(serial, {
        signal: abort.signal,
        keepSession: parsed.data.keepSession,
      });
      if (!record) {
        sendJson(res, 200, { ok: true, cancelled: true, serial });
        return;
      }
      const traceProcessor = await options.systemTrace.traceProcessorStatus();
      sendJson(res, 200, {
        ok: true,
        capture: storedCaptureView(record),
        traceProcessor: traceProcessorView(traceProcessor),
      });
    }
  } catch (error) {
    if (error instanceof PerfettoError) {
      sendJson(res, ERROR_STATUS[error.code], {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
      return;
    }
    throw error;
  }
}
