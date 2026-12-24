import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { captureInput, type HeapDumpService } from '../heapDumps/heapDumpService.ts';
import { HeapError, extension } from '../heapDumps/heapDumpStore.ts';
import type { SessionManager } from '../session/sessionManager.ts';
import { readJsonBody, sendJson } from './captureJson.ts';
import { isAgentHost, isAllowedOrigin } from './httpGuards.ts';

export async function handleHeapDumps(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: {
    port: number;
    allowedOrigins: ReadonlySet<string>;
    heapDumps: HeapDumpService;
    sessions: Pick<SessionManager, 'getSessionState'>;
  },
) {
  const { heapDumps, port, allowedOrigins, sessions } = options;
  const fail = (status: number, error: string, code?: string) =>
    sendJson(res, status, { ok: false, error, code });
  if (
    !isAgentHost(req.headers.host, port) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, allowedOrigins))
  )
    return fail(403, 'Forbidden');
  const mutation = req.method === 'POST' || req.method === 'DELETE';
  if (mutation && req.headers['x-lionscope-heap'] !== '1')
    return fail(403, 'The X-Lionscope-Heap: 1 header is required.');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    if (mutation) {
      const body = await readJsonBody(req);
      if (!body.ok) return fail(body.status, body.error);
      if (req.method === 'POST' && pathname === '/api/heap-dumps/capture') {
        const parsed = captureInput.safeParse(body.value);
        if (!parsed.success) return fail(400, 'Invalid heap capture arguments.');
        const capture = await heapDumps.capture(parsed.data, sessions.getSessionState(), controller.signal);
        return sendJson(res, 200, { ok: true, capture });
      }
    }
    if (pathname === '/api/heap-dumps') {
      if (req.method !== 'GET') return fail(405, 'Use GET');
      const { serial, packageName } = sessions.getSessionState();
      return sendJson(res, 200, { ok: true, ...(await heapDumps.list(serial, packageName)) });
    }
    const match = /^\/api\/heap-dumps\/([a-z0-9][a-z0-9_-]{0,63})(\/download)?$/.exec(pathname);
    if (!match?.[1]) return fail(404, 'Heap dump not found.');
    const id = match[1];
    if (!match[2] && req.method === 'DELETE') {
      if (!(await heapDumps.store.delete(id))) return fail(404, 'Heap dump not found.');
      return sendJson(res, 200, { ok: true });
    }
    if (req.method !== 'GET' && !(match[2] && req.method === 'HEAD')) return fail(405, 'Method not allowed.');
    const capture = await heapDumps.store.get(id);
    if (!capture) return fail(404, 'Heap dump not found.');
    if (!match[2]) return sendJson(res, 200, { ok: true, capture });
    const handle = await heapDumps.store.download(capture);
    try {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${id}.${extension(capture.type)}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader(
        'X-Lionscope-Export-Notice',
        'Heap dumps contain raw in-memory app objects, credentials, and personal data. Review carefully before sharing.',
      );
      res.setHeader('Content-Length', capture.sizeBytes);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ end: capture.sizeBytes - 1 }), res);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (error instanceof HeapError) return fail(error.status, error.message, error.code);
    fail(500, 'Heap dump operation failed.');
  }
}
