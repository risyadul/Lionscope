import { createInterface } from 'node:readline/promises';
import { errorMessage } from '../log.ts';
import { TRACE_PROCESSOR_ENV, TRACE_PROCESSOR_VERSION } from '../perfetto/traceProcessorManifest.ts';
import { TraceProcessorResolver } from '../perfetto/traceProcessorResolver.ts';

export const TRACE_PROCESSOR_USAGE = `Usage: lionscope trace-processor status
       lionscope trace-processor install [--yes]

Inspect or install the pinned Perfetto trace_processor_shell (${TRACE_PROCESSOR_VERSION}, Apache-2.0, ~15 MB).
Lionscope never downloads trace_processor_shell silently or on an agent's request.
Set ${TRACE_PROCESSOR_ENV}=/path/to/trace_processor_shell to use a local binary instead.

Options:
  --yes         Confirm the one-time download without an interactive prompt
  -h, --help    Show this help
`;

export interface TraceProcessorCommandIO {
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  resolver?: TraceProcessorResolver;
}

export async function runTraceProcessorCommand(
  argv: readonly string[],
  io: TraceProcessorCommandIO = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;
  const resolver = io.resolver ?? new TraceProcessorResolver();

  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    stdout.write(TRACE_PROCESSOR_USAGE);
    return sub ? 0 : 1;
  }

  try {
    if (sub === 'status') {
      const status = await resolver.resolve();
      stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return 0;
    }

    if (sub === 'install') {
      const rest = argv.slice(1);
      if (rest.includes('-h') || rest.includes('--help')) {
        stdout.write(TRACE_PROCESSOR_USAGE);
        return 0;
      }
      const unknown = rest.filter((arg) => arg !== '--yes');
      if (unknown.length > 0) {
        stderr.write(`Unknown option: ${unknown[0]}\n${TRACE_PROCESSOR_USAGE}`);
        return 1;
      }
      const yes = rest.includes('--yes');
      const status = await resolver.resolve();
      if (status.status === 'ready') {
        stdout.write(
          `trace_processor_shell (${status.version}, source=${status.source}) is already ready at ${status.path}\n`,
        );
        return 0;
      }
      if (status.status === 'invalid_override') {
        stderr.write(`${status.error}\n`);
        return 1;
      }
      if (status.status === 'unsupported_platform') {
        stderr.write(
          `No prebuilt trace_processor_shell ${TRACE_PROCESSOR_VERSION} is available for ${status.platform}/${status.arch}. Set ${TRACE_PROCESSOR_ENV} to a local binary.\n`,
        );
        return 1;
      }

      const mb = (status.sizeBytes / (1024 * 1024)).toFixed(1);
      stdout.write(
        [
          `Perfetto trace_processor_shell ${status.version} (${status.arch}, ${mb} MB, Apache-2.0)`,
          `  URL:    ${status.url}`,
          `  SHA256: ${status.sha256}`,
          `  Cache:  ${status.cachePath}`,
          '',
        ].join('\n'),
      );

      if (!yes) {
        if (!stdin.isTTY) {
          stderr.write(
            'One-time confirmation required before downloading. Run in an interactive terminal or pass --yes.\n',
          );
          return 1;
        }
        const rl = createInterface({ input: stdin, output: stdout });
        let answer: string;
        try {
          answer = (
            await rl.question(`Download and verify trace_processor_shell ${status.version}? [y/N] `)
          ).trim();
        } finally {
          rl.close();
        }
        if (!/^y(?:es)?$/i.test(answer)) {
          stdout.write('Download cancelled.\n');
          return 1;
        }
      }

      stdout.write(`Downloading trace_processor_shell ${status.version}...\n`);
      const ready = await resolver.downloadConfirmed();
      stdout.write(`Verified and installed trace_processor_shell at ${ready.path}\n`);
      return 0;
    }

    stderr.write(`Unknown trace-processor subcommand: ${sub}\n${TRACE_PROCESSOR_USAGE}`);
    return 1;
  } catch (error) {
    stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
}
