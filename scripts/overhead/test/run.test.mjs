import console from 'node:console';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildExecutionPlan, parseRunArgs, runHarnessCli } from '../run.mjs';
import { EXIT_CODES } from '../stats.mjs';

const tempDirs = [];
beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('run.mjs execution plans', () => {
  it('builds plain + candidate Gradle commands for extended, boundary, and all scopes', () => {
    for (const [scope, task] of [
      ['extended', ':sample:assembleOverheadExtended'],
      ['boundary', ':sample:assembleOverheadBoundary'],
      ['all', ':sample:assembleOverheadAll'],
    ]) {
      const plan = buildExecutionPlan(
        parseRunArgs(['--serial', 'emulator-5554', '--scope', scope, '--no-daemon']),
        '/repo',
      );
      expect(plan.isPlainDryRun).toBe(false);
      expect(plan.baselineId).toBe('plain');
      expect(plan.candidateId).toBe(scope);
      expect(plan.gradleCommands).toHaveLength(2);
      expect(plan.gradleCommands[0].args).toEqual([
        '--console=plain',
        '--no-daemon',
        ':sample:assembleOverheadPlain',
      ]);
      expect(plan.gradleCommands[1].args).toEqual([
        '--console=plain',
        '--no-daemon',
        task,
        `-PsampleLionscopeScope=${scope}`,
      ]);
      expect(plan.measureVariants.map((v) => v.id)).toEqual(['plain', scope]);
    }
  });

  it('builds a single plain APK for --dry-run and interleaves plain vs candidate on the same package', () => {
    const plan = buildExecutionPlan(parseRunArgs(['--serial', 'emulator-5554', '--dry-run']), '/repo');
    expect(plan.isPlainDryRun).toBe(true);
    expect(plan.gradleCommands).toHaveLength(1);
    expect(plan.gradleCommands[0].args).toEqual(['--console=plain', ':sample:assembleOverheadPlain']);
    expect(plan.measureVariants).toEqual([
      {
        id: 'plain',
        pkg: 'io.github.risyadul.lionscope.sample.overhead.plain',
        label: 'plain (control A)',
      },
      {
        id: 'candidate',
        pkg: 'io.github.risyadul.lionscope.sample.overhead.plain',
        label: 'plain (control B)',
      },
    ]);
  });
});

describe('runHarnessCli end-to-end with fake adb and fake gradle', () => {
  function makeFakeEnv({ sdk = '36', candidateMultiplier = 1.0 }) {
    const logHistory = [];
    const gradleCalls = [];
    const adbCalls = [];
    let clock = 1_700_000_000_000;

    const fakeAdb = async (_serial, args) => {
      adbCalls.push(args);
      if (args[0] === 'devices') return 'List of devices attached\nemulator-5554\tdevice\n';
      if (args[0] === 'install') return 'Success\n';
      if (args[0] === 'shell' && args[1] === 'getprop') return `${sdk}\n`;
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        const nonce = args[args.indexOf('run') + 1];
        const isCandidate = nonce.includes('-extended-') || nonce.includes('-candidate-');
        const mult = isCandidate ? candidateMultiplier : 1.0;
        const isCompose = nonce.includes('ComposeShopActivity');
        const tt = Math.round((isCompose ? 450 : 390) * mult);
        const ready = Math.round((isCompose ? 610 : 530) * mult);
        const line = isCompose
          ? `run=${nonce} app0=180 app1=190 act=210 composed=420 ready=${ready}`
          : `run=${nonce} app0=180 app1=190 act=210 content=250 fragment=300 ready=${ready}`;
        logHistory.push(line);
        return `Status: ok\nTotalTime: ${tt}\n`;
      }
      if (args[0] === 'logcat' && args[1] === '-d') {
        return logHistory.join('\n');
      }
      return '';
    };

    const runGradle = async (cmd) => {
      gradleCalls.push(cmd);
    };

    return {
      adb: fakeAdb,
      adbCalls,
      runGradle,
      gradleCalls,
      sleep: async () => {},
      now: () => (clock += 200),
      runShell: async (cmd) => (cmd === 'uptime' ? '05:00 up 1 day, load averages: 1.00 1.00 1.00\n' : ''),
    };
  }

  it('passes a plain-against-plain dry run on API 36 and writes all output artifacts', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-pass-'));
    tempDirs.push(dir);
    const env = makeFakeEnv({ sdk: '36', candidateMultiplier: 1.0 });

    const code = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--dry-run',
        '--rounds',
        '10',
        '--warmup',
        '1',
        '--bootstrap',
        '400',
        '--permutations',
        '200',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir,
      ],
      env,
    );

    expect(code).toBe(EXIT_CODES.PASS);
    expect(env.gradleCalls).toHaveLength(1);
    expect(existsSync(path.join(dir, 'runs.jsonl'))).toBe(true);
    expect(existsSync(path.join(dir, 'stats.txt'))).toBe(true);
    expect(existsSync(path.join(dir, 'phases.txt'))).toBe(true);
    expect(existsSync(path.join(dir, 'hostwatch.txt'))).toBe(true);
    const gateJson = JSON.parse(readFileSync(path.join(dir, 'gate.json'), 'utf8'));
    expect(gateJson.gate.status).toBe('pass');
    expect(gateJson.rounds).toBe(10);
  });

  it('fails the gate (exit 1) when candidate is +15% slower on API 36', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-fail-'));
    tempDirs.push(dir);
    const env = makeFakeEnv({ sdk: '36', candidateMultiplier: 1.15 });

    const code = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--rounds',
        '20',
        '--min-samples',
        '20',
        '--warmup',
        '0',
        '--bootstrap',
        '400',
        '--permutations',
        '200',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir,
      ],
      env,
    );

    expect(code).toBe(EXIT_CODES.FAIL);
    expect(env.gradleCalls).toHaveLength(2);
  });

  it('reports without gating on API 28 by default (exit 0) and gates when --gate is forced', async () => {
    const dir1 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-api28-'));
    tempDirs.push(dir1);
    const env1 = makeFakeEnv({ sdk: '28', candidateMultiplier: 1.15 });
    const reportOnlyCode = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--rounds',
        '10',
        '--min-samples',
        '10',
        '--warmup',
        '0',
        '--bootstrap',
        '400',
        '--permutations',
        '200',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir1,
      ],
      env1,
    );
    expect(reportOnlyCode).toBe(EXIT_CODES.PASS);

    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-api28-gated-'));
    tempDirs.push(dir2);
    const env2 = makeFakeEnv({ sdk: '28', candidateMultiplier: 1.15 });
    const forcedGateCode = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--gate',
        '--rounds',
        '10',
        '--min-samples',
        '10',
        '--warmup',
        '0',
        '--bootstrap',
        '400',
        '--permutations',
        '200',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir2,
      ],
      env2,
    );
    expect(forcedGateCode).toBe(EXIT_CODES.FAIL);
  });

  it('uses consistent 32-round min-samples on API 28 when --rounds and --min-samples are omitted', async () => {
    const dir1 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-api28-default-'));
    tempDirs.push(dir1);
    const env1 = makeFakeEnv({ sdk: '28', candidateMultiplier: 1.0 });
    const reportOnlyCode = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--warmup',
        '0',
        '--bootstrap',
        '200',
        '--permutations',
        '100',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir1,
      ],
      env1,
    );
    expect(reportOnlyCode).toBe(EXIT_CODES.PASS);
    const gateJson1 = JSON.parse(readFileSync(path.join(dir1, 'gate.json'), 'utf8'));
    expect(gateJson1.rounds).toBe(32);
    expect(gateJson1.gate.thresholds.minSamples).toBe(32);
    expect(gateJson1.gate.status).toBe('pass');

    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-api28-default-gated-'));
    tempDirs.push(dir2);
    const env2 = makeFakeEnv({ sdk: '28', candidateMultiplier: 1.0 });
    const gatedCode = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--gate',
        '--warmup',
        '0',
        '--bootstrap',
        '200',
        '--permutations',
        '100',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir2,
      ],
      env2,
    );
    expect(gatedCode).toBe(EXIT_CODES.PASS);
  });

  it('clears stale gate.json/stats.txt on early failure and supports --uninstall cleanup', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-stale-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'gate.json'), '{"stale":true}\n', 'utf8');
    writeFileSync(path.join(dir, 'stats.txt'), 'stale\n', 'utf8');

    const env = makeFakeEnv({ sdk: '36', candidateMultiplier: 1.0 });
    env.runGradle = async () => {
      throw new Error('simulated gradle failure');
    };
    const failCode = await runHarnessCli(
      ['--serial', 'emulator-5554', '--scope', 'extended', '--out', dir],
      env,
    );
    expect(failCode).toBe(EXIT_CODES.ERROR);
    expect(existsSync(path.join(dir, 'gate.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'stats.txt'))).toBe(false);

    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-run-uninstall-'));
    tempDirs.push(dir2);
    const env2 = makeFakeEnv({ sdk: '36', candidateMultiplier: 1.0 });
    const okCode = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--dry-run',
        '--uninstall',
        '--rounds',
        '4',
        '--warmup',
        '0',
        '--bootstrap',
        '200',
        '--permutations',
        '100',
        '--settle-ms',
        '0',
        '--poll-ms',
        '0',
        '--out',
        dir2,
      ],
      env2,
    );
    expect(okCode).toBe(EXIT_CODES.PASS);
    expect(
      env2.adbCalls.some(
        (args) => args[0] === 'uninstall' && args[1] === 'io.github.risyadul.lionscope.sample.overhead.plain',
      ),
    ).toBe(true);
  });

  it('rejects invalid CLI options at parse/plan time and never invokes Gradle, adb, or host shell', async () => {
    const errSpy = vi.mocked(console.error);

    // Pure parser / planner checks: fail immediately if any validation guard is removed.
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--dry-run', '--scope', 'extended'])).toThrow(
      /Cannot combine --dry-run with --scope extended/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--scope', 'extended', '--dry-run'])).toThrow(
      /Cannot combine --dry-run with --scope extended/,
    );
    expect(() =>
      buildExecutionPlan(parseRunArgs(['--serial', 'emulator-5554', '--scope', 'unknown']), '/repo'),
    ).toThrow(/Unknown sample scope 'unknown'/);
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--warmup', ''])).toThrow(/expected an integer/);
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--warmup', '   '])).toThrow(
      /expected an integer/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--rounds', 'abc'])).toThrow(
      /expected an integer/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--rounds', '1.5'])).toThrow(
      /expected an integer/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--rounds', '10abc'])).toThrow(
      /expected an integer/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--rounds', '0'])).toThrow(/out of range/);
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--warmup', '-1'])).toThrow(/out of range/);
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--min-samples', ''])).toThrow(
      /expected an integer/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--max-median-pct', ''])).toThrow(
      /expected a finite number/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--max-median-pct', 'NaN'])).toThrow(
      /out of range/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--screens', 'Bad;Cmd'])).toThrow(
      /Invalid screen name/,
    );

    // CLI-level checks with forbidden deps so a validation regression can never reach real Gradle/adb.
    const invalidCases = [
      { argv: [], pattern: /usage:/ },
      { argv: ['--serial', 'emulator-5554', '--scope', 'unknown'], pattern: /Unknown sample scope/ },
      {
        argv: ['--serial', 'emulator-5554', '--dry-run', '--scope', 'extended'],
        pattern: /Cannot combine --dry-run with --scope extended/,
      },
      {
        argv: ['--serial', 'emulator-5554', '--scope', 'extended', '--dry-run'],
        pattern: /Cannot combine --dry-run with --scope extended/,
      },
      { argv: ['--serial', 'emulator-5554', '--warmup', ''], pattern: /expected an integer/ },
      { argv: ['--serial', 'emulator-5554', '--warmup', '  '], pattern: /expected an integer/ },
      { argv: ['--serial', 'emulator-5554', '--rounds', 'abc'], pattern: /expected an integer/ },
      { argv: ['--serial', 'emulator-5554', '--rounds', '1.5'], pattern: /expected an integer/ },
      { argv: ['--serial', 'emulator-5554', '--rounds', '0'], pattern: /out of range/ },
      { argv: ['--serial', 'emulator-5554', '--warmup', '-1'], pattern: /out of range/ },
      { argv: ['--serial', 'emulator-5554', '--min-samples', ''], pattern: /expected an integer/ },
      { argv: ['--serial', 'emulator-5554', '--max-median-pct', ''], pattern: /expected a finite number/ },
    ];

    for (const { argv, pattern } of invalidCases) {
      errSpy.mockClear();
      const forbidden = {
        adb: vi.fn(async () => {
          throw new Error('FORBIDDEN: real adb must not be called');
        }),
        runGradle: vi.fn(async () => {
          throw new Error('FORBIDDEN: real gradle must not be called');
        }),
        runShell: vi.fn(async () => {
          throw new Error('FORBIDDEN: real shell must not be called');
        }),
        sleep: vi.fn(async () => {
          throw new Error('FORBIDDEN: sleep must not be called');
        }),
      };

      const code = await runHarnessCli(argv, forbidden);
      expect(code).toBe(EXIT_CODES.ERROR);
      expect(forbidden.adb).not.toHaveBeenCalled();
      expect(forbidden.runGradle).not.toHaveBeenCalled();
      expect(forbidden.runShell).not.toHaveBeenCalled();
      expect(forbidden.sleep).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(pattern));
    }
  });
});
