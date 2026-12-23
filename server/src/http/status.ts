import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AndroidCliStatusView } from '@lionscope/protocol';
import { statusData } from '../agent/statusTools.ts';
import type { AgentContext } from '../agent/tool.ts';
import type { AndroidCliService } from '../androidCli/capabilities.ts';
import type { SystemTraceService } from '../perfetto/systemTraceService.ts';
import { traceProcessorView } from '../perfetto/views.ts';
import { isAgentHost, isAllowedOrigin } from './httpGuards.ts';
import { SETTINGS_HEADER } from './permissions.ts';

export const STATUS_PATH = '/api/status';
export const REFRESH_PATH = STATUS_PATH + '/android-cli/refresh';

export function browserAndroidCli(value: AndroidCliStatusView): AndroidCliStatusView {
  if (!value.path) return value;
  const relative = path.relative(homedir(), value.path);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return value;
  return { ...value, path: '~/' + relative.split(path.sep).join('/') };
}

export async function handleStatus(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: {
    port: number;
    allowedOrigins: ReadonlySet<string>;
    agent: AgentContext;
    androidCli: AndroidCliService;
    systemTrace: SystemTraceService;
  },
) {
  const refresh = pathname === REFRESH_PATH;
  const reply = (status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(JSON.stringify(body));
  };
  if (
    !isAgentHost(req.headers.host, options.port) ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, options.allowedOrigins)) ||
    (refresh && req.headers[SETTINGS_HEADER] !== '1')
  )
    return reply(403, { ok: false, error: 'Forbidden' });
  const method = refresh ? 'POST' : 'GET';
  if (req.method !== method) {
    res.setHeader('Allow', method);
    return reply(405, { ok: false, error: 'Method not allowed' });
  }
  if (refresh)
    return reply(200, { ok: true, androidCli: browserAndroidCli(await options.androidCli.refresh()) });
  const traceProcessor = traceProcessorView(await options.systemTrace.traceProcessorStatus());
  const { server, devices, emulators, session, sdk, network, reports, androidCli } = statusData(
    options.agent,
  );
  reply(200, {
    ok: true,
    server,
    devices,
    emulators,
    session,
    sdk,
    network,
    reports,
    systemTrace: { traceProcessor },
    androidCli: browserAndroidCli(androidCli),
  });
}
