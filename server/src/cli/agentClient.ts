/** Client of a running server's JSON tool API (`lionscope query`, and `lionscope mcp` when it attaches). */
import { HOST } from '../config.ts';
import { errorMessage } from '../log.ts';
import {
  AGENT_API_PREFIX,
  AGENT_HEADER,
  DEVICE_CONTROL_HEADER,
  NETWORK_BODIES_HEADER,
  STORAGE_READ_HEADER,
} from '../agent/http.ts';
import type { ToolOutcome } from '../agent/registry.ts';

export const PROBE_TIMEOUT_MS = 2000;
/** Artifact analysis can run two 120 s passes plus staging. */
const ANALYZE_TIMEOUT_MS = 300_000;
/** Default tool budget. Heap capture gets extra time for the 180 s device timeout, preflight and analysis. */
export const CALL_TIMEOUT_MS = 120_000;

export type ProbeResult =
  | { kind: 'lionscope'; version: string }
  /** Nothing listens on the port. */
  | { kind: 'none' }
  /** Something answered that is not a Lionscope server with the agent API. */
  | { kind: 'other'; detail: string };

function isConnectionRefused(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return cause?.code === 'ECONNREFUSED';
}

/** The per-call opt-ins a client sends (`lionscope query`'s and `lionscope mcp`'s flags). */
export interface CallPermissions {
  deviceControl?: boolean;
  networkBodies?: boolean;
  storageRead?: boolean;
}

async function post(
  port: number,
  tool: string,
  args: unknown,
  permissions: CallPermissions,
  timeoutMs: number,
  callerSignal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
  return fetch(`http://${HOST}:${port}${AGENT_API_PREFIX}${tool}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [AGENT_HEADER]: '1',
      ...(permissions.deviceControl !== undefined
        ? { [DEVICE_CONTROL_HEADER]: permissions.deviceControl ? '1' : '0' }
        : {}),
      ...(permissions.networkBodies !== undefined
        ? { [NETWORK_BODIES_HEADER]: permissions.networkBodies ? '1' : '0' }
        : {}),
      ...(permissions.storageRead !== undefined
        ? { [STORAGE_READ_HEADER]: permissions.storageRead ? '1' : '0' }
        : {}),
    },
    body: JSON.stringify(args ?? {}),
    signal,
  });
}

function isOutcome(value: unknown): value is ToolOutcome {
  return typeof value === 'object' && value !== null && 'ok' in value && typeof value.ok === 'boolean';
}

/** Is a Lionscope server with the agent API listening on `port`? */
export async function probeServer(port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await post(port, 'status', {}, {}, timeoutMs);
  } catch (error) {
    if (isConnectionRefused(error)) return { kind: 'none' };
    return { kind: 'other', detail: `no answer from port ${port} (${errorMessage(error)})` };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!isOutcome(body) || !body.ok) {
    return {
      kind: 'other',
      detail: `port ${port} answered HTTP ${response.status} but is not a Lionscope server with the agent API (an older Lionscope, or another program)`,
    };
  }
  const result = body.result as { server?: { version?: unknown } } | null;
  return { kind: 'lionscope', version: String(result?.server?.version ?? 'unknown') };
}

/** Runs a tool on the server; transport failures come back as `{ ok: false }` too. */
export async function callRemoteTool(
  port: number,
  tool: string,
  args: unknown,
  options: CallPermissions & { timeoutMs?: number; signal?: AbortSignal | undefined } = {},
): Promise<ToolOutcome> {
  let response: Response;
  try {
    response = await post(
      port,
      tool,
      args,
      options,
      options.timeoutMs ??
        (tool === 'capture_heap_dump'
          ? 215_000
          : tool === 'analyze_artifact'
            ? ANALYZE_TIMEOUT_MS
            : CALL_TIMEOUT_MS),
      options.signal,
    );
  } catch (error) {
    if (isConnectionRefused(error)) {
      return {
        ok: false,
        code: 'unreachable',
        error: `No Lionscope server on http://localhost:${port}. Start one with \`npx lionscope\` (or pass --port).`,
      };
    }
    return {
      ok: false,
      code: 'failed',
      error: `Lionscope server on port ${port} did not answer: ${errorMessage(error)}`,
    };
  }
  const body: unknown = await response.json().catch(() => null);
  if (isOutcome(body)) return body;
  return { ok: false, code: 'failed', error: `Unexpected HTTP ${response.status} answer from port ${port}` };
}
