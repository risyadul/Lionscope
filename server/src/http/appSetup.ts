import type { IncomingMessage, ServerResponse } from 'node:http';
import { callTool, findTool } from '../agent/registry.ts';
import {
  ArtifactTooLarge,
  MAX_ARTIFACT_BYTES,
  stageArtifactStream,
  type StagedArtifact,
} from '../agent/stageArtifact.ts';
import type { AgentBaseContext } from '../agent/tool.ts';
import { isAgentHost, isAllowedOrigin, isJsonContentType } from './httpGuards.ts';
import { SETTINGS_HEADER } from './permissions.ts';

const routes = new Map<string, Readonly<Record<string, string>>>([
  ['/api/app-setup/install-apk', { POST: 'install_apk' }],
  ['/api/app-setup/deep-link', { POST: 'open_deep_link' }],
  ['/api/app-setup/permissions', { GET: 'list_app_permissions', POST: 'set_app_permissions' }],
  ['/api/app-setup/clear-data', { POST: 'clear_app_data' }],
  ['/api/notifications', { GET: 'get_notifications' }],
  ['/api/screenshot/annotate', { POST: 'screenshot' }],
  ['/api/screenshot/resolve-labels', { POST: 'resolve_screenshot_labels' }],
]);
export function handlesAppSetup(pathname: string) {
  return routes.has(pathname);
}

function queryArgs(req: IncomingMessage) {
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const args: Record<string, unknown> = Object.fromEntries(query);
  for (const key of ['grantPermissions', 'runtimeOnly']) {
    if (args[key] === 'true' || args[key] === 'false') args[key] = args[key] === 'true';
  }
  if (typeof args.limit === 'string' && /^\d+$/.test(args.limit)) args.limit = Number(args.limit);
  return args;
}

export async function handleAppSetup(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: { port: number; allowedOrigins: ReadonlySet<string>; agent: AgentBaseContext },
) {
  const reply = (status: number, body: unknown) => {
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
  };
  const fail = (status: number, error: string) => reply(status, { ok: false, error });
  const { agent, port, allowedOrigins } = options;
  if (
    !isAgentHost(req.headers.host, port) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, allowedOrigins)) ||
    (req.method === 'POST' && req.headers[SETTINGS_HEADER] !== '1')
  )
    return fail(403, 'Forbidden');
  const methods = routes.get(pathname)!;
  const name = methods[req.method ?? ''];
  if (!name) {
    res.setHeader('Allow', Object.keys(methods).join(', '));
    return fail(405, 'Method not allowed');
  }
  if (findTool(name)?.access === 'device' && !agent.permissions?.().deviceControl)
    return fail(403, 'Device control disabled');
  const controller = new AbortController();
  const { signal } = controller;
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  let uploadedApk: StagedArtifact | undefined;
  try {
    const type = req.headers['content-type'];
    let args: unknown;
    if (req.method === 'GET') args = queryArgs(req);
    else if (
      name === 'install_apk' &&
      type?.split(';')[0]?.trim().toLowerCase() === 'application/octet-stream'
    ) {
      const { filename, ...params } = queryArgs(req);
      // The original name is never used as a filesystem path.
      if (
        typeof filename !== 'string' ||
        filename.length > 255 ||
        // eslint-disable-next-line no-control-regex
        !/^([^/\\\x00-\x1f\x7f]+)\.apk$/i.test(filename)
      )
        return fail(400, 'Expected an APK filename');
      if (Number(req.headers['content-length']) > MAX_ARTIFACT_BYTES) return fail(413, 'APK exceeds 512 MiB');
      uploadedApk = await stageArtifactStream(req, { extension: 'apk', signal });
      if (!uploadedApk.sizeBytes) return fail(400, 'Empty APK');
      args = { ...params, apkPath: uploadedApk.snapshotPath };
    } else {
      if (!isJsonContentType(type)) return fail(415, 'Expected application/json');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 32 * 1024) return fail(413, 'JSON body exceeds 32 KiB');
        chunks.push(chunk);
      }
      try {
        args = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return fail(400, 'Invalid JSON');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args))
        return fail(400, 'Expected a JSON object');
      if (name === 'screenshot') args = { ...args, annotate: true };
    }
    signal.throwIfAborted();
    const outcome = await callTool(uploadedApk ? { ...agent, uploadedApk } : agent, name, args, true, {
      signal,
    });
    if (outcome.ok) return reply(200, outcome);
    const status = {
      forbidden: 403,
      invalid_arguments: 400,
      busy: 429,
      failed: 422,
      unknown_tool: 404,
      unreachable: 503,
    }[outcome.code];
    return reply(status, outcome);
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof ArtifactTooLarge) return fail(413, error.message);
    fail(400, 'Could not read request body');
  } finally {
    await uploadedApk?.cleanup();
  }
}
