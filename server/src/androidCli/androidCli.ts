import { isProfilerSetupFailure, profilerPackHint } from '../androidCli/profilerFailure.ts';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { scrubKnownSecrets, type ChildProcessLike, type ExecOptions } from '../adb/adb.ts';

export interface AndroidCliExecOptions extends ExecOptions {
  sdkRoot?: string;
  maxBufferBytes?: number;
}

export interface AndroidCli {
  readonly path: string;
  exec(args: readonly string[], options?: AndroidCliExecOptions): Promise<{ stdout: string; stderr: string }>;
  spawn(args: readonly string[], options?: AndroidCliExecOptions): ChildProcessLike;
}

export function buildAndroidCliArgv(args: readonly string[], sdkRoot?: string): string[] {
  let start = 0;
  while (args[start] === '--no-metrics') start++;
  const argv = ['--no-metrics', ...(sdkRoot ? [`--sdk=${sdkRoot}`] : []), ...args.slice(start)];
  if (argv.some((arg) => arg.includes('\0'))) throw new Error('Android CLI arguments cannot contain NUL');
  return argv;
}

function childOptions(options: AndroidCliExecOptions) {
  const env: NodeJS.ProcessEnv = { CI: '1' };
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'LOCALAPPDATA',
    'APPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'JAVA_HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'ANDROID_USER_HOME',
    'LANG',
    'LC_ALL',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    env,
    shell: false,
    windowsHide: true,
    signal: options.signal,
    timeout: options.timeoutMs ?? 15_000,
    killSignal: 'SIGKILL' as const,
  };
}

export function createAndroidCli(file: string): AndroidCli {
  return {
    path: file,
    exec(args, options = {}) {
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) return reject(new Error('Android CLI aborted'));
        execFile(
          file,
          buildAndroidCliArgv(args, options.sdkRoot),
          {
            ...childOptions(options),
            encoding: 'utf8',
            maxBuffer: options.maxBufferBytes ?? 16 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            const clean = scrubKnownSecrets(stderr, options.redactValues ?? []);
            if (!error) return resolve({ stdout, stderr: clean });
            // Node's error.message includes the entire command line.
            if (
              args[0] === 'profiler' &&
              !options.signal?.aborted &&
              isProfilerSetupFailure(new Error(stdout + '\n' + clean))
            ) {
              return reject(new Error(profilerPackHint));
            }
            const detail = options.signal?.aborted
              ? 'aborted'
              : error.killed
                ? 'timed out'
                : clean.trim() || `exit ${error.code ?? 'unknown'}`;
            reject(new Error(`Android CLI failed: ${detail}`));
          },
        );
      });
    },
    spawn(args, options = {}) {
      const argv = buildAndroidCliArgv(args, options.sdkRoot);
      if (options.signal?.aborted) throw new Error('Android CLI aborted');
      const child = spawn(file, argv, childOptions(options));
      // Buffer a bounded diagnostic until EOF so chunk boundaries cannot split a secret.
      const stderr = new PassThrough();
      const limit = options.maxBufferBytes ?? 64 * 1024;
      let diagnostic = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (diagnostic.length <= limit) diagnostic += chunk.slice(0, limit + 1 - diagnostic.length);
      });
      child.stderr.on('end', () =>
        stderr.end(
          diagnostic.length > limit
            ? 'Android CLI stderr truncated'
            : scrubKnownSecrets(diagnostic, options.redactValues ?? []),
        ),
      );
      const processView = Object.assign(new EventEmitter(), {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr,
        kill: (signal?: NodeJS.Signals) => child.kill(signal),
      });
      child.on('error', () =>
        processView.emit(
          'error',
          new Error(options.signal?.aborted ? 'Android CLI aborted' : 'Android CLI process failed'),
        ),
      );
      child.on('exit', (code, signal) => processView.emit('exit', code, signal));
      return processView;
    },
  };
}
