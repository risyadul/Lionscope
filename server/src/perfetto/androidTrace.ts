import { isProfilerSetupFailure, profilerPackHint } from '../androidCli/profilerFailure.ts';
import { z } from 'zod';
import { isValidSerial } from '@lionscope/protocol';
import { adbShell, type Adb } from '../adb/adb.ts';
import type { AndroidCli } from '../androidCli/androidCli.ts';
import { missingAndroidCli, type AndroidCliService } from '../androidCli/capabilities.ts';
import { parsePackageMetadata } from '../session/appMetadata.ts';
import { PerfettoError } from './errors.ts';

const option = z.enum([
  'cpu',
  'gpu',
  'vulkan',
  'compose',
  'cpu.freq',
  'cpu.sched',
  'cpu.syscalls',
  'cpu.slices',
  'gpu.freq',
  'gpu.memory',
  'gpu.work-period',
  'gpu.frame-lifecycle',
  'gpu.counters',
  'vulkan.cpu-timing',
  'vulkan.debug-names',
  'vulkan.screenshots',
  'compose.composition',
  'compose.recomposition',
]);
export type TraceOption = z.infer<typeof option>;
export const traceOptions = z.object({
  engine: z.enum(['auto', 'adb', 'android-cli']).optional(),
  preset: z.enum(['default', 'graphics']).optional(),
  compose: z.boolean().optional(),
  enable: z.array(option).max(18).optional(),
  disable: z.array(option).max(18).optional(),
  launch: z.boolean().optional(),
  activity: z
    .string()
    .max(255)
    .regex(/^(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\/)?\.?[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*$/)
    .optional(),
  keepSession: z.boolean().optional(),
});
export type TraceOptions = z.infer<typeof traceOptions>;
export interface PreparedTraceSession {
  serial: string;
  packageName: string;
  sessionId: string;
  keepSession: boolean;
}
export interface CliSession extends PreparedTraceSession {
  cli: AndroidCli;
}

function target(session: PreparedTraceSession) {
  return ['--device', session.serial, '--session', session.sessionId];
}
export async function terminate(session: CliSession) {
  await session.cli
    .exec(['profiler', 'session', 'terminate', ...target(session)], { timeoutMs: 5000 })
    .catch(() => undefined);
}
export async function command(
  session: CliSession,
  action: 'prepare' | 'start' | 'stop',
  args: string[],
  signal?: AbortSignal,
) {
  try {
    await session.cli.exec(['profiler', 'systemtrace', action, ...target(session), ...args], {
      timeoutMs: action === 'stop' ? 60000 : 90000,
      signal,
    });
  } catch (error) {
    if (!signal?.aborted && action !== 'stop' && isProfilerSetupFailure(error)) {
      throw new PerfettoError('capture_failed', `Could not ${action} trace. ${profilerPackHint}`);
    }
    throw new PerfettoError('capture_failed', `Android CLI systemtrace ${action} failed or timed out.`);
  }
}
export function creationArgs(input: TraceOptions & { packageName: string }) {
  const args = ['--package', input.packageName];
  if (input.activity) args.push('--activity', input.activity);
  if (input.preset) args.push('--preset', input.preset);
  const enable = new Set<TraceOption>(input.enable);
  if (input.compose) {
    enable.add('compose.composition');
    enable.add('compose.recomposition');
  }
  if (enable.size) args.push('--enable', [...enable].join(','));
  if (input.disable?.length) args.push('--disable', input.disable.join(','));
  return args;
}

function unavailable(missingCapability: 'systemtrace' | 'systemtracePrepare' | 'composeTracing') {
  const hint = 'Install or update Android CLI and check LIONSCOPE_ANDROID_CLI or PATH.';
  return new PerfettoError(
    'android_cli_unavailable',
    `Missing Android CLI capability ${missingCapability}. ${hint}`,
    { missingCapability, hint },
  );
}

export class AndroidTrace {
  private seq = 0;
  private sweep?: Promise<void>;
  constructor(
    private readonly adb: Adb,
    private readonly service?: AndroidCliService,
    private port = 8701,
  ) {}
  async capabilities() {
    const c = ((await this.service?.probe()) ?? missingAndroidCli()).capabilities;
    return {
      adbPerfetto: true,
      androidCliSystemTrace: c.systemtrace,
      composeTracing: c.composeTracing,
      prepareSupported: c.systemtrace && c.systemtracePrepare,
    };
  }
  startSweep(port: number) {
    this.port = port;
    this.sweep = this.sweepOrphans().catch(() => undefined);
  }
  private async sweepOrphans() {
    const status = await this.service?.probe();
    if (!status?.capabilities.profilerSession || !status.path || !this.service) return;
    const cli = this.service.runner(status.path);
    const { stdout } = await cli.exec(['profiler', 'session', 'list'], {
      timeoutMs: 5000,
      maxBufferBytes: 65536,
    });
    const owned = new RegExp(`^lionscope-${this.port}-st-([0-9]+)$`);
    const pending: Promise<void>[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      const sessionId = fields[0],
        serial = fields[1];
      if (!sessionId || !serial || !owned.test(sessionId) || !isValidSerial(serial)) continue;
      const seq = Number(sessionId.split('-').at(-1));
      if (!Number.isSafeInteger(seq)) continue;
      this.seq = Math.max(this.seq, seq);
      if (pending.length < 32)
        pending.push(terminate({ cli, serial, sessionId, packageName: '', keepSession: false }));
    }
    await Promise.all(pending);
  }
  async select(
    input: TraceOptions & { serial: string; packageName: string },
    api: number,
    prepare: boolean,
    signal?: AbortSignal,
  ): Promise<CliSession | null> {
    const opts = [...(input.enable ?? []), ...(input.disable ?? [])];
    const compose = input.compose || opts.some((o) => o.startsWith('compose'));
    const required =
      prepare ||
      input.engine === 'android-cli' ||
      input.preset === 'graphics' ||
      input.launch ||
      input.activity ||
      input.keepSession ||
      compose ||
      opts.length > 0;
    if (api < 31 && required)
      throw new PerfettoError(
        'unsupported_api',
        `Android CLI systemtrace requires API 31+ (device API ${api}).`,
        { apiLevel: api, minApiLevel: 31 },
      );
    if (input.engine === 'adb' && required)
      throw new PerfettoError('capture_failed', 'Requested options require Android CLI systemtrace.');
    if (api < 31 || input.engine === 'adb') return null;
    await this.sweep;
    const status = await this.service?.probe();
    if (!this.service || !status?.path || !status.capabilities.systemtrace) {
      if (required) throw unavailable('systemtrace');
      return null;
    }
    if (prepare && !status.capabilities.systemtracePrepare) throw unavailable('systemtracePrepare');
    if (compose && !status.capabilities.composeTracing) throw unavailable('composeTracing');
    const raw = await adbShell(this.adb, input.serial, `dumpsys package ${input.packageName}`, {
      timeoutMs: 5000,
      signal,
    }).catch(() => '');
    const app = parsePackageMetadata(raw, input.packageName);
    if (!app.debuggable && !app.profileable) {
      if (required)
        throw new PerfettoError(
          'capture_failed',
          'Android CLI requires a debuggable or shell-profileable app.',
        );
      return null;
    }
    return {
      cli: this.service.runner(status.path),
      serial: input.serial,
      packageName: input.packageName,
      sessionId: `lionscope-${this.port}-st-${++this.seq}`,
      keepSession: input.keepSession ?? false,
    };
  }
}
