import type { IncomingMessage, ServerResponse } from 'node:http';
import { ArtifactTooLarge, MAX_ARTIFACT_BYTES } from '../agent/stageArtifact.ts';
import { ToolError } from '../agent/tool.ts';
import {
  AnalyzeUnavailable,
  hint,
  pathInput,
  type ArtifactAnalyzerService,
} from '../analyze/artifactAnalyzerService.ts';
import { analysisMode } from '../analyze/parser.ts';
import { isAgentHost, isAllowedOrigin, isJsonContentType } from './httpGuards.ts';

export async function handleAnalyze(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  {
    port,
    allowedOrigins,
    analyzer,
  }: { port: number; allowedOrigins: ReadonlySet<string>; analyzer: ArtifactAnalyzerService },
) {
  function reply(status: number, body: unknown) {
    if (status === 413 || (status >= 400 && !req.readableEnded)) {
      res.setHeader('Connection', 'close');
      req.resume();
      res.once('finish', () => {
        if (!req.socket.destroyed) req.socket.end();
      });
    }
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(JSON.stringify(body));
  }
  const fail = (status: number, error: string) => reply(status, { ok: false, error });
  if (
    !isAgentHost(req.headers.host, port) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, allowedOrigins)) ||
    (req.method === 'POST' && req.headers['x-lionscope-analyze'] !== '1')
  )
    return fail(403, 'Forbidden');
  const upload = pathname === '/api/analyze/upload';
  if (!upload && req.method === 'GET') return reply(200, await analyzer.list());
  if (req.method !== 'POST') {
    res.setHeader('Allow', upload ? 'POST' : 'GET, POST');
    return fail(405, 'Method not allowed');
  }
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  const { signal } = controller;
  try {
    const type = req.headers['content-type'];
    const max = upload ? MAX_ARTIFACT_BYTES : 4096;
    if (Number(req.headers['content-length']) > max) throw new ArtifactTooLarge(max);
    if (upload) {
      if (type?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream')
        return fail(415, 'Expected application/octet-stream');
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const mode = analysisMode.safeParse(query.get('analysis') ?? 'all');
      if (!mode.success) return fail(400, 'Invalid analysis mode');
      return reply(200, await analyzer.analyzeUpload(req, query.get('filename') ?? '', mode.data, signal));
    }
    if (!isJsonContentType(type)) return fail(415, 'Expected application/json');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > max) throw new ArtifactTooLarge(max);
      chunks.push(chunk);
    }
    const input = pathInput.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!input.success) return fail(400, 'Invalid artifact path or analysis mode');
    return reply(200, await analyzer.analyzePath(input.data.artifactPath, input.data.analysis, signal));
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof AnalyzeUnavailable)
      return reply(503, { ok: false, code: 'android_cli_unavailable', missingCapability: 'analyze', hint });
    if (error instanceof ArtifactTooLarge) return fail(413, error.message);
    if (error instanceof ToolError) return fail(422, error.message);
    fail(400, 'Invalid request body');
  }
}
