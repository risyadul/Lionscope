import type { AndroidCliCapabilities, AndroidCliStatusView } from '@lionscope/protocol';
import { createAndroidCli, type AndroidCli } from './androidCli.ts';
import { resolveAndroidCli, type DiscoveryOptions, type Resolution } from './resolveAndroidCli.ts';

const docsUrl = 'https://developer.android.com/tools/agents/android-cli';
const checks = [
  'install',
  'screen capture',
  'screen resolve',
  'profiler',
  'profiler systemtrace start',
  'profiler systemtrace prepare',
  'profiler systemtrace stop',
  'profiler heapdump capture',
  'analyze',
];

function commands(help: string): Set<string> {
  const section = help.split(/^Commands:\s*$/im)[1] ?? '';
  const result = new Set<string>();
  let indent: number | undefined;
  for (const line of section.split('\n')) {
    if (!line.trim()) continue;
    if (/^\S.*:\s*$/.test(line)) break;
    const match = /^(\s*)([\w-]+)(?:\s|$)/.exec(line);
    if (!match) continue;
    indent ??= match[1]!.length;
    if (match[1]!.length === indent) result.add(match[2]!);
  }
  return result;
}

function capabilities(help: Map<string, string>): AndroidCliCapabilities {
  const has = (command: string, ...required: string[]) => {
    const tokens = new Set(
      help
        .get(command)
        ?.toLowerCase()
        .match(/[\w.-]+/g),
    );
    return required.every((token) => tokens.has(token));
  };
  const profiler = commands(help.get('profiler') ?? '');
  const start = 'profiler systemtrace start';
  const systemtrace =
    profiler.has('systemtrace') &&
    has(start, '--device', '--output') &&
    has('profiler systemtrace stop', '--device');
  return {
    deltaInstall: has('install', '--use-delta-install', '--device'),
    annotatedScreenshot: has('screen capture', '--annotate', '--output', '--device'),
    screenResolve: has('screen resolve', '--screenshot', '--string'),
    profilerSession: profiler.has('session'),
    experimental: { leakcanary: profiler.has('leakcanary') },
    systemtrace,
    systemtracePrepare: profiler.has('systemtrace') && has('profiler systemtrace prepare', '--device'),
    composeTracing: systemtrace && has(start, '--enable', 'compose.composition', 'compose.recomposition'),
    heapdump: profiler.has('heapdump') && has('profiler heapdump capture', '--type', '--output', '--device'),
    analyze: has('analyze', '--format', 'json'),
  };
}

function snapshot(
  resolution: Resolution,
  version: string | null = null,
  help = new Map<string, string>(),
): AndroidCliStatusView {
  const { source, path, stamp } = resolution;
  const features = capabilities(help);
  const hints: AndroidCliStatusView['hints'] = [];
  if (source === 'env_invalid')
    hints.push({
      code: 'invalid_env_override',
      message: 'Set LIONSCOPE_ANDROID_CLI to an executable Android CLI file or unset it.',
      docsUrl,
    });
  else if (!stamp)
    hints.push({
      code: 'install_android_cli',
      message:
        source === 'flag'
          ? 'Check the executable supplied with --android-cli.'
          : 'Install the optional Android CLI and add android to PATH.',
      docsUrl,
    });
  else if (Object.values(features).includes(false))
    hints.push({
      code: 'upgrade_android_cli',
      message: 'Check or update Android CLI for missing commands and options.',
      docsUrl,
    });
  return {
    installed: stamp !== null,
    source,
    path,
    version,
    probedAt: new Date().toISOString(),
    capabilities: features,
    hints,
  };
}

async function inspect(cli: AndroidCli, resolution: Resolution, signal?: AbortSignal) {
  const read = async (args: string[]) => {
    if (signal?.aborted) return '';
    try {
      return (await cli.exec(args, { timeoutMs: 3000, maxBufferBytes: 256 * 1024, signal })).stdout.trim();
    } catch {
      return '';
    }
  };
  const [version, top] = await Promise.all([read(['--version']), read(['--help'])]);
  const available = commands(top);
  const pending = checks.filter((command) => available.has(command.split(' ')[0]!));
  const help = new Map<string, string>();
  async function worker() {
    while (pending.length) {
      const command = pending.shift()!;
      help.set(command, await read([...command.split(' '), '--help']));
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return snapshot(resolution, /^[\w.+-]{1,64}$/.test(version) ? version : null, help);
}

export function missingAndroidCli() {
  return snapshot({ source: 'none', path: null, stamp: null });
}

export class AndroidCliService {
  private current = missingAndroidCli();
  private stamp: string | null = null;
  private retryAt = 0;
  private running?: Promise<AndroidCliStatusView>;
  private refreshing?: Promise<AndroidCliStatusView>;
  onChange?: (value: AndroidCliStatusView) => void;

  constructor(
    private readonly options: DiscoveryOptions & { createCli?: (file: string) => AndroidCli } = {},
  ) {}

  runner(): AndroidCli | null;
  runner(file: string): AndroidCli;
  runner(file?: string): AndroidCli | null {
    if (file !== undefined) return (this.options.createCli ?? createAndroidCli)(file);
    const { installed, path } = this.current;
    return installed && path ? this.runner(path) : null;
  }

  async exec(...args: Parameters<AndroidCli['exec']>) {
    const { path, installed } = this.current;
    if (!installed || !path) throw new Error('Android CLI unavailable');
    return (this.options.createCli ?? createAndroidCli)(path).exec(...args);
  }

  getStatus(): AndroidCliStatusView {
    void this.probe();
    return this.current;
  }

  probe(signal?: AbortSignal): Promise<AndroidCliStatusView> {
    if (this.running) return this.running;
    if (Date.now() < this.retryAt) return Promise.resolve(this.current);
    return this.run(false, signal);
  }

  refresh(): Promise<AndroidCliStatusView> {
    // A refresh during discovery must look again, even if discovery sees a cache hit.
    return (this.refreshing ??= (async () => {
      if (this.running) await this.running;
      return this.run(true);
    })().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private run(force: boolean, signal?: AbortSignal) {
    this.running = this.check(force, signal)
      .catch(() => {
        // Discovery is optional. A host filesystem error must not reject an unattended probe.
        this.retryAt = Date.now() + 10_000;
        return this.current;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async check(force: boolean, signal?: AbortSignal) {
    const resolved = await resolveAndroidCli(this.options);
    if (!force && resolved.stamp && resolved.stamp === this.stamp && resolved.source === this.current.source)
      return this.current;
    this.current =
      resolved.stamp && resolved.path
        ? await inspect(this.runner(resolved.path), resolved, signal)
        : snapshot(resolved);
    // An interrupted startup probe must not permanently cache partial capabilities.
    this.stamp = signal?.aborted ? null : resolved.stamp;
    this.retryAt = resolved.stamp ? 0 : Date.now() + 10_000;
    this.onChange?.(this.current);
    return this.current;
  }
}
