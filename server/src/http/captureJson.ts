import type { IncomingMessage, ServerResponse } from 'node:http';
import { isJsonContentType } from './httpGuards.ts';
const MAX_BODY_BYTES = 4096;
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

export async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  if (req.method !== 'DELETE' && !isJsonContentType(req.headers['content-type'])) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json' };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.setTimeout(3000, () => req.destroy());
  try {
    for await (const raw of req.iterator({ destroyOnReturn: false })) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        return { ok: false, status: 413, error: `Request body exceeds ${MAX_BODY_BYTES} bytes` };
      }
      chunks.push(chunk);
    }
  } finally {
    req.socket?.setTimeout(0);
  }
  if (size === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON' };
  }
}
