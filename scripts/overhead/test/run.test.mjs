import { Buffer } from 'node:buffer';
import console from 'node:console';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apkContainsEntry,
  buildExecutionPlan,
  METHOD_LABELS_APK_ENTRY,
  parseRunArgs,
  runHarnessCli,
  verifyPlannedApks,
} from '../run.mjs';
import { EXIT_CODES } from '../stats.mjs';
import { SAMPLE_VARIANTS } from '../variants.mjs';

/** Writes a minimal valid stored-entry ZIP archive containing the given entry names. */
function writeMinimalZip(filePath, entryNames = []) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header sig
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); // central dir sig
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  writeFileSync(filePath, Buffer.concat([...localParts, cdBuf, eocd]));
}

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
      expect(plan.apksToInstall.map((a) => ({ variant: a.variant, expectProbes: a.expectProbes }))).toEqual([
        { variant: 'plain', expectProbes: false },
        { variant: scope, expectProbes: true },
      ]);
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

  it('plans informational report-only noop comparison with noop baseline and plain candidate for --info-noop and --scope noop', () => {
    for (const argv of [
      ['--serial', 'emulator-5554', '--info-noop', '--no-daemon'],
      ['--serial', 'emulator-5554', '--scope', 'noop', '--no-daemon'],
    ]) {
      const opts = parseRunArgs(argv);
      expect(opts.infoNoop).toBe(true);
      expect(opts.scope).toBe('noop');
      expect(opts.gate).toBe(false);

      const plan = buildExecutionPlan(opts, '/repo');
      expect(plan.isInfoNoop).toBe(true);
      expect(plan.isReportOnly).toBe(true);
      expect(plan.isPlainDryRun).toBe(false);
      expect(plan.baselineId).toBe('noop');
      expect(plan.candidateId).toBe('plain');
      expect(plan.gradleCommands.map((c) => c.args)).toEqual([
        ['--console=plain', '--no-daemon', ':sample:assembleOverheadNoop'],
        ['--console=plain', '--no-daemon', ':sample:assembleOverheadPlain'],
      ]);
      expect(plan.measureVariants.map((v) => v.id)).toEqual(['noop', 'plain']);
      expect(
        plan.apksToInstall.map((a) => ({ variant: a.variant, role: a.role, expectProbes: a.expectProbes })),
      ).toEqual([
        { variant: 'noop', role: 'baseline', expectProbes: false },
        { variant: 'plain', role: 'candidate', expectProbes: false },
      ]);
    }
  });
});

describe('run.mjs APK probe guard (M1)', () => {
  it('detects assets/lionscope/method-labels.tsv in ZIP archives and rejects mismatches', () => {
    const repoDir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-apk-guard-'));
    tempDirs.push(repoDir);

    const plainPath = path.join(repoDir, SAMPLE_VARIANTS.plain.apkRelPath);
    const extendedPath = path.join(repoDir, SAMPLE_VARIANTS.extended.apkRelPath);
    writeMinimalZip(plainPath, ['AndroidManifest.xml', 'classes.dex']);
    writeMinimalZip(extendedPath, ['AndroidManifest.xml', 'classes.dex', METHOD_LABELS_APK_ENTRY]);

    expect(apkContainsEntry(plainPath, METHOD_LABELS_APK_ENTRY)).toBe(false);
    expect(apkContainsEntry(extendedPath, METHOD_LABELS_APK_ENTRY)).toBe(true);

    const plan = buildExecutionPlan(
      parseRunArgs(['--serial', 'emulator-5554', '--scope', 'extended']),
      repoDir,
    );
    expect(() => verifyPlannedApks(plan)).not.toThrow();

    // Plain APK unexpectedly carrying method-labels.tsv must be rejected.
    writeMinimalZip(plainPath, ['AndroidManifest.xml', METHOD_LABELS_APK_ENTRY]);
    expect(() => verifyPlannedApks(plan)).toThrow(/plain \(baseline\) APK must NOT contain/);

    // Candidate APK missing method-labels.tsv must be rejected.
    writeMinimalZip(plainPath, ['AndroidManifest.xml']);
    writeMinimalZip(extendedPath, ['AndroidManifest.xml']);
    expect(() => verifyPlannedApks(plan)).toThrow(/extended \(candidate\) APK must contain/);
  });
});

describe('runHarnessCli end-to-end with fake adb and fake gradle', () => {
  function makeFakeEnv({
    sdk = '36',
    candidateMultiplier = 1.0,
    apkEntriesOverride = {},
    installedApkEntriesOverride = null,
    uninstalledPackages = new Set(),
  }) {
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'lionscope-fake-repo-'));
    tempDirs.push(repoRoot);
    const logHistory = [];
    const gradleCalls = [];
    const adbCalls = [];
    let clock = 1_700_000_000_000;

    const writeApkForVariant = (variantId, apkPath) => {
      const variant = SAMPLE_VARIANTS[variantId];
      const entries =
        apkEntriesOverride[variantId] ??
        (variant?.expectProbes
          ? ['AndroidManifest.xml', 'classes.dex', METHOD_LABELS_APK_ENTRY]
          : ['AndroidManifest.xml', 'classes.dex']);
      writeMinimalZip(apkPath, entries);
    };

    // Pre-populate APKs so --skip-build tests can also exercise the real APK guard.
    for (const [id, v] of Object.entries(SAMPLE_VARIANTS)) {
      if (apkEntriesOverride[id] !== null) {
        writeApkForVariant(id, path.join(repoRoot, v.apkRelPath));
      }
    }

    const fakeAdb = async (_serial, args) => {
      adbCalls.push(args);
      if (args[0] === 'devices') return 'List of devices attached\nemulator-5554\tdevice\n';
      if (args[0] === 'install') return 'Success\n';
      if (args[0] === 'shell' && args[1] === 'getprop') return `${sdk}\n`;
      if (args[0] === 'shell' && args[1] === 'pm' && args[2] === 'path') {
        const pkg = args[3];
        if (uninstalledPackages.has(pkg)) return '';
        return `package:/data/app/${pkg}/base.apk\n`;
      }
      if (args[0] === 'pull') {
        const remote = args[1];
        const dest = args[2];
        const variantEntry = Object.entries(SAMPLE_VARIANTS).find(([, v]) => remote.includes(`/${v.pkg}/`));
        if (!variantEntry) throw new Error(`Unexpected pull path: ${remote}`);
        const [variantId, variant] = variantEntry;
        const entries =
          installedApkEntriesOverride?.[variantId] ??
          apkEntriesOverride[variantId] ??
          (variant.expectProbes
            ? ['AndroidManifest.xml', 'classes.dex', METHOD_LABELS_APK_ENTRY]
            : ['AndroidManifest.xml', 'classes.dex']);
        writeMinimalZip(dest, entries);
        return '1 file pulled\n';
      }
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        const nonce = args[args.indexOf('run') + 1];
        const isInfoNoopCandidate =
          nonce.includes('-plain-') &&
          adbCalls.some((c) => c[0] === 'install' && c[3]?.includes('overheadNoop'));
        const isCandidate =
          isInfoNoopCandidate ||
          nonce.includes('-extended-') ||
          nonce.includes('-boundary-') ||
          nonce.includes('-all-') ||
          nonce.includes('-candidate-');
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
      writeApkForVariant(cmd.variant, cmd.apkPath);
    };

    return {
      repoRoot,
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

  it('rejects a probed plain APK or probe-free candidate APK before installing or measuring (M1)', async () => {
    const errSpy = vi.mocked(console.error);

    // Case 1: plain APK unexpectedly has method-labels.tsv (--skip-build).
    const dir1 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-m1-plain-'));
    tempDirs.push(dir1);
    const env1 = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { plain: ['AndroidManifest.xml', METHOD_LABELS_APK_ENTRY] },
    });
    const code1 = await runHarnessCli(
      ['--serial', 'emulator-5554', '--scope', 'extended', '--skip-build', '--out', dir1],
      env1,
    );
    expect(code1).toBe(EXIT_CODES.ERROR);
    expect(env1.adbCalls).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/plain \(baseline\) APK must NOT contain/));

    // Case 2: candidate APK is missing method-labels.tsv (--skip-build).
    errSpy.mockClear();
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-m1-cand-'));
    tempDirs.push(dir2);
    const env2 = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { extended: ['AndroidManifest.xml', 'classes.dex'] },
    });
    const code2 = await runHarnessCli(
      ['--serial', 'emulator-5554', '--scope', 'extended', '--skip-build', '--out', dir2],
      env2,
    );
    expect(code2).toBe(EXIT_CODES.ERROR);
    expect(env2.adbCalls).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/extended \(candidate\) APK must contain/));

    // Case 3: noop APK unexpectedly has method-labels.tsv in --info-noop mode.
    errSpy.mockClear();
    const dir3 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-m1-noop-'));
    tempDirs.push(dir3);
    const env3 = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { noop: ['AndroidManifest.xml', METHOD_LABELS_APK_ENTRY] },
    });
    const code3 = await runHarnessCli(
      ['--serial', 'emulator-5554', '--info-noop', '--skip-build', '--out', dir3],
      env3,
    );
    expect(code3).toBe(EXIT_CODES.ERROR);
    expect(env3.adbCalls).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/noop \(baseline\) APK must NOT contain/));

    // Case 4 (G4): missing local APK without --skip-install must fail in verifyPlannedApks before adb.
    errSpy.mockClear();
    const dir4 = mkdtempSync(path.join(os.tmpdir(), 'lionscope-g4-missing-'));
    tempDirs.push(dir4);
    const env4 = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { plain: null },
    });
    const code4 = await runHarnessCli(
      ['--serial', 'emulator-5554', '--scope', 'extended', '--skip-build', '--out', dir4],
      env4,
    );
    expect(code4).toBe(EXIT_CODES.ERROR);
    expect(env4.adbCalls).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/APK not found for plain \(baseline\)/));
  });

  it('forbids --skip-install on gated runs and verifies installed device APKs on report-only --skip-install (Low 3)', async () => {
    const errSpy = vi.mocked(console.error);

    // Gated API 36 run with --skip-install (no --no-gate) must fail before measuring.
    const dirGated = mkdtempSync(path.join(os.tmpdir(), 'lionscope-skip-install-gated-'));
    tempDirs.push(dirGated);
    const envGated = makeFakeEnv({ sdk: '36', apkEntriesOverride: { plain: null, extended: null } });
    const codeGated = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--skip-build',
        '--skip-install',
        '--out',
        dirGated,
      ],
      envGated,
    );
    expect(codeGated).toBe(EXIT_CODES.ERROR);
    expect(envGated.adbCalls.some((c) => c[0] === 'shell' && c[1] === 'am')).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/Cannot use --skip-install on a gated run/));

    // Report-only --skip-install must pull and reject a probed plain APK already installed on device.
    errSpy.mockClear();
    const dirBadInstalled = mkdtempSync(path.join(os.tmpdir(), 'lionscope-skip-install-bad-'));
    tempDirs.push(dirBadInstalled);
    const envBadInstalled = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { plain: null, extended: null },
      installedApkEntriesOverride: {
        plain: ['AndroidManifest.xml', METHOD_LABELS_APK_ENTRY],
        extended: ['AndroidManifest.xml', METHOD_LABELS_APK_ENTRY],
      },
    });
    const codeBadInstalled = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--skip-build',
        '--skip-install',
        '--no-gate',
        '--out',
        dirBadInstalled,
      ],
      envBadInstalled,
    );
    expect(codeBadInstalled).toBe(EXIT_CODES.ERROR);
    expect(envBadInstalled.adbCalls.some((c) => c[0] === 'shell' && c[1] === 'am')).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/plain \(baseline\) APK must NOT contain/));

    // Report-only --skip-install must fail when package is not installed on device.
    errSpy.mockClear();
    const dirUninstalled = mkdtempSync(path.join(os.tmpdir(), 'lionscope-skip-install-missing-'));
    tempDirs.push(dirUninstalled);
    const envUninstalled = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { plain: null, extended: null },
      uninstalledPackages: new Set([SAMPLE_VARIANTS.extended.pkg]),
    });
    const codeUninstalled = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--skip-build',
        '--skip-install',
        '--no-gate',
        '--out',
        dirUninstalled,
      ],
      envUninstalled,
    );
    expect(codeUninstalled).toBe(EXIT_CODES.ERROR);
    expect(envUninstalled.adbCalls.some((c) => c[0] === 'shell' && c[1] === 'am')).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/is not installed on emulator-5554/));

    // Report-only --skip-install passes when installed device APKs satisfy the probe guard (even with no local APKs).
    const dirOk = mkdtempSync(path.join(os.tmpdir(), 'lionscope-skip-install-ok-'));
    tempDirs.push(dirOk);
    const envOk = makeFakeEnv({
      sdk: '36',
      apkEntriesOverride: { plain: null, extended: null },
      installedApkEntriesOverride: {
        plain: ['AndroidManifest.xml', 'classes.dex'],
        extended: ['AndroidManifest.xml', 'classes.dex', METHOD_LABELS_APK_ENTRY],
      },
    });
    const codeOk = await runHarnessCli(
      [
        '--serial',
        'emulator-5554',
        '--scope',
        'extended',
        '--skip-build',
        '--skip-install',
        '--no-gate',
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
        dirOk,
      ],
      envOk,
    );
    expect(codeOk).toBe(EXIT_CODES.PASS);
    expect(envOk.adbCalls.some((c) => c[0] === 'pull')).toBe(true);
    expect(envOk.adbCalls.some((c) => c[0] === 'install')).toBe(false);
  });

  it('runs --info-noop and --scope noop as report-only with positive sign when full SDK costs more (M2)', async () => {
    for (const modeArgs of [['--info-noop'], ['--scope', 'noop']]) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-m2-noop-'));
      tempDirs.push(dir);
      const env = makeFakeEnv({ sdk: '36', candidateMultiplier: 1.25 });

      const code = await runHarnessCli(
        [
          '--serial',
          'emulator-5554',
          ...modeArgs,
          '--rounds',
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
          dir,
        ],
        env,
      );

      // Must NEVER gate even when full SDK (plain) is +25% slower than noop on API 36.
      expect(code).toBe(EXIT_CODES.PASS);
      expect(env.gradleCalls.map((c) => c.variant)).toEqual(['noop', 'plain']);

      const statsText = readFileSync(path.join(dir, 'stats.txt'), 'utf8');
      expect(statsText).toContain('noop (no SDK, uninstrumented)');
      expect(statsText).toContain('plain (SDK, probes off)');
      expect(statsText).toMatch(/plain vs noop \| \+98\.0 .*\+25\.1%/);

      const gateJson = JSON.parse(readFileSync(path.join(dir, 'gate.json'), 'utf8'));
      expect(gateJson.mode).toBe('info-noop');
      expect(gateJson.baseline).toBe('noop');
      expect(gateJson.candidate).toBe('plain');
      expect(gateJson.gated).toBe(false);
      expect(gateJson.gate).toBeNull();
    }
  });

  it('rejects invalid CLI options at parse/plan time and never invokes Gradle, adb, or host shell', async () => {
    const errSpy = vi.mocked(console.error);

    // Pure parser / planner checks: fail immediately if any validation guard is removed.
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--info-noop', '--gate'])).toThrow(
      /Cannot combine --gate with noop SDK-startup comparison/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--scope', 'noop', '--gate'])).toThrow(
      /Cannot combine --gate with noop SDK-startup comparison/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--info-noop', '--dry-run'])).toThrow(
      /Cannot combine --info-noop with --dry-run/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--info-noop', '--scope', 'extended'])).toThrow(
      /Cannot combine --info-noop with --scope extended/,
    );
    expect(() => parseRunArgs(['--serial', 'emulator-5554', '--skip-install', '--gate'])).toThrow(
      /Cannot combine --skip-install with --gate/,
    );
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
      { argv: [], pattern: /--info-noop/ },
      {
        argv: ['--serial', 'emulator-5554', '--info-noop', '--gate'],
        pattern: /Cannot combine --gate with noop/,
      },
      {
        argv: ['--serial', 'emulator-5554', '--scope', 'noop', '--gate'],
        pattern: /Cannot combine --gate with noop/,
      },
      {
        argv: ['--serial', 'emulator-5554', '--info-noop', '--dry-run'],
        pattern: /Cannot combine --info-noop with --dry-run/,
      },
      {
        argv: ['--serial', 'emulator-5554', '--skip-install', '--gate'],
        pattern: /Cannot combine --skip-install with --gate/,
      },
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
