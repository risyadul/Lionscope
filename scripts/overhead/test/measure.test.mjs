import console from 'node:console';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  launchOnce,
  measureInterleaved,
  parseAmStartError,
  parseMeasureArgs,
  parseReadyLine,
  parseTotalTime,
  runMeasureCli,
} from '../measure.mjs';
import { EXIT_CODES } from '../stats.mjs';
import { parseVariantSpecs, resolveComponent } from '../variants.mjs';

const tempDirs = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('measure.mjs parsers and variant specs', () => {
  it('parses TotalTime from am start -W output', () => {
    const out =
      'Starting: Intent { cmp=io.github.risyadul.lionscope.sample/.MainActivity }\nStatus: ok\nTotalTime: 412\nWaitTime: 418\nComplete\n';
    expect(parseTotalTime(out)).toBe(412);
    expect(parseTotalTime('Error: Activity class does not exist')).toBeNull();
  });

  it('matches only the exact nonce line and ignores stale lines from earlier launches', () => {
    const logcat = [
      'run=r1-plain-MainActivity-1 app0=200 app1=210 act=230 content=260 fragment=300 ready=350',
      'run=r1-plain-MainActivity-10 app0=210 app1=220 act=240 content=270 fragment=310 ready=360',
    ].join('\n');
    expect(parseReadyLine(logcat, 'r1-plain-MainActivity-1')).toEqual({
      app0: 200,
      app1: 210,
      act: 230,
      content: 260,
      fragment: 300,
      ready: 350,
    });
    expect(parseReadyLine(logcat, 'r1-plain-MainActivity-2')).toBeNull();
  });

  it('parses preset and custom variant specs and resolves components', () => {
    expect(parseVariantSpecs('plain,extended').map((v) => [v.id, v.pkg])).toEqual([
      ['plain', 'io.github.risyadul.lionscope.sample.overhead.plain'],
      ['extended', 'io.github.risyadul.lionscope.sample.overhead.extended'],
    ]);
    expect(parseVariantSpecs('plain=a.b.plain,candidate=a.b.plain').map((v) => [v.id, v.pkg])).toEqual([
      ['plain', 'a.b.plain'],
      ['candidate', 'a.b.plain'],
    ]);
    expect(resolveComponent('a.b.plain', 'MainActivity')).toBe(
      'a.b.plain/io.github.risyadul.lionscope.sample.MainActivity',
    );
    expect(resolveComponent('a.b.plain', '.CustomActivity')).toBe('a.b.plain/.CustomActivity');
  });
});

describe('measureInterleaved with fake adb', () => {
  it('runs warmups discarded, shuffles each round deterministically, ignores stale logcat, and records hostwatch', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-measure-'));
    tempDirs.push(dir);
    const outPath = path.join(dir, 'runs.jsonl');
    const hostwatchPath = path.join(dir, 'hostwatch.txt');

    const calls = [];
    const logHistory = []; // Simulates API 28 where logcat -c does not clear old lines.
    let clock = 1_700_000_000_000;

    const fakeAdb = async (serial, args) => {
      calls.push({ serial, args });
      if (args[0] === 'devices') return 'List of devices attached\nemulator-5554\tdevice\n';
      if (args[0] === 'shell' && args[1] === 'getprop') return '36\n';
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'force-stop') return '';
      if (args[0] === 'logcat' && args[1] === '-c') return '';
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        const nonce = args[args.indexOf('run') + 1];
        logHistory.push(`run=${nonce} app0=180 app1=190 act=210 content=250 fragment=290 ready=345`);
        return 'Status: ok\nTotalTime: 310\n';
      }
      if (args[0] === 'logcat' && args[1] === '-d') {
        return logHistory.join('\n');
      }
      return '';
    };

    const variants = parseVariantSpecs('plain,extended');
    const result = await measureInterleaved({
      adb: fakeAdb,
      serial: 'emulator-5554',
      variants,
      screens: ['MainActivity', 'ComposeShopActivity'],
      rounds: 3,
      warmup: 1,
      seed: 12345,
      outPath,
      hostwatchPath,
      settleMs: 0,
      pollMs: 0,
      sleep: async () => {},
      now: () => (clock += 500),
      runShell: async (cmd) => (cmd === 'uptime' ? '05:00 up 1 day, load averages: 1.50 1.40 1.30\n' : ''),
    });

    // 1 warmup round (4 launches) discarded + 3 counted rounds (12 launches).
    expect(result.sdk).toBe('36');
    expect(result.records).toHaveLength(12);
    const lines = readFileSync(outPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(12);
    expect(lines.every((r) => !r.nonce.startsWith('warm'))).toBe(true);

    // Every counted round launches each (variant, screen) pair exactly once.
    for (let r = 1; r <= 3; r++) {
      const roundPairs = lines
        .filter((rec) => rec.round === r)
        .map((rec) => `${rec.variant}:${rec.screen}`)
        .sort();
      expect(roundPairs).toEqual([
        'extended:ComposeShopActivity',
        'extended:MainActivity',
        'plain:ComposeShopActivity',
        'plain:MainActivity',
      ]);
    }

    // force-stop happened before every single launch (4 warmup + 12 counted = 16).
    const forceStops = calls.filter((c) => c.args[0] === 'shell' && c.args[2] === 'force-stop');
    expect(forceStops).toHaveLength(16);

    // Hostwatch recorded uptime snapshots before and after the batch.
    const hostwatchText = readFileSync(hostwatchPath, 'utf8');
    expect(hostwatchText).toContain('devices=[emulator-5554]');
    expect(hostwatchText).toContain('load averages: 1.50 1.40 1.30');
  });

  it('records error="no ready line" when logcat never emits a matching nonce before deadline', async () => {
    let clock = 0;
    const fakeAdb = async (_serial, args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        return 'Status: ok\nTotalTime: 400\n';
      }
      if (args[0] === 'logcat' && args[1] === '-d') {
        return 'run=other-nonce app0=100 ready=500\n';
      }
      return '';
    };

    const rec = await launchOnce({
      adb: fakeAdb,
      serial: 'emulator-5554',
      variant: { id: 'plain', pkg: 'io.github.risyadul.lionscope.sample.overhead.plain' },
      screen: 'MainActivity',
      component:
        'io.github.risyadul.lionscope.sample.overhead.plain/io.github.risyadul.lionscope.sample.MainActivity',
      nonce: 'r1-plain-MainActivity-1',
      settleMs: 0,
      readyTimeoutMs: 500,
      pollMs: 250,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });

    expect(rec.totalTime).toBe(400);
    expect(rec.error).toBe('no ready line');
    expect(rec.ready).toBeUndefined();
  });

  it('fails fast on am start Error: output without polling logcat', async () => {
    let logcatPolls = 0;
    const fakeAdb = async (_serial, args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        return 'Starting: Intent { cmp=a.b/.Missing }\nError type 3\nError: Activity class {a.b/a.b.Missing} does not exist.\n';
      }
      if (args[0] === 'logcat' && args[1] === '-d') {
        logcatPolls += 1;
        return '';
      }
      return '';
    };

    expect(parseAmStartError('Error: Activity class {a/b} does not exist.')).toBe(
      'Error: Activity class {a/b} does not exist.',
    );

    const rec = await launchOnce({
      adb: fakeAdb,
      serial: 'emulator-5554',
      variant: { id: 'plain', pkg: 'io.github.risyadul.lionscope.sample.overhead.plain' },
      screen: 'Missing',
      component: 'io.github.risyadul.lionscope.sample.overhead.plain/.Missing',
      nonce: 'r1-plain-Missing-1-abc',
      settleMs: 0,
      readyTimeoutMs: 30_000,
      pollMs: 250,
      sleep: async () => {},
    });

    expect(logcatPolls).toBe(0);
    expect(rec.error).toContain('Error:');
  });

  it('uses distinct per-batch nonces across repeated runs with the same seed', async () => {
    const runBatch = async () => {
      const logHistory = [];
      const fakeAdb = async (_serial, args) => {
        if (args[0] === 'shell' && args[1] === 'getprop') return '28\n';
        if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
          const nonce = args[args.indexOf('run') + 1];
          logHistory.push(`run=${nonce} app0=180 ready=350`);
          return 'Status: ok\nTotalTime: 300\n';
        }
        if (args[0] === 'logcat' && args[1] === '-d') return logHistory.join('\n');
        return '';
      };
      return measureInterleaved({
        adb: fakeAdb,
        serial: 'emulator-5554',
        variants: parseVariantSpecs('plain'),
        screens: ['MainActivity'],
        rounds: 1,
        warmup: 0,
        seed: 42,
        settleMs: 0,
        pollMs: 0,
        sleep: async () => {},
        runShell: async () => '',
      });
    };

    const first = await runBatch();
    const second = await runBatch();
    expect(first.records[0].nonce).not.toBe(second.records[0].nonce);
  });

  it('rejects unsafe screen names, package names, and invalid numeric CLI options without calling adb', async () => {
    // Pure parser checks: fail immediately if any validation guard is removed.
    expect(() => resolveComponent('a.b.plain', 'MainActivity;id')).toThrow(/Invalid screen name/);
    expect(() => parseVariantSpecs('plain=a.b;id')).toThrow(/Invalid Android package name/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--warmup', '']),
    ).toThrow(/expected an integer/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--warmup', '   ']),
    ).toThrow(/expected an integer/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--rounds', 'abc']),
    ).toThrow(/expected an integer/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--rounds', '1.5']),
    ).toThrow(/expected an integer/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--rounds', '0']),
    ).toThrow(/out of range/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--warmup', '-1']),
    ).toThrow(/out of range/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--screens', 'Bad;Cmd']),
    ).toThrow(/Invalid screen name/);
    expect(() =>
      parseMeasureArgs(['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--tag', 'Bad Tag']),
    ).toThrow(/Invalid logcat tag/);

    // CLI-level checks with forbidden deps so a validation regression can never reach real adb or host shell.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const invalidCases = [
        { argv: [], pattern: /usage:/ },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--warmup', ''],
          pattern: /expected an integer/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--warmup', '   '],
          pattern: /expected an integer/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--rounds', 'abc'],
          pattern: /expected an integer/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--rounds', '1.5'],
          pattern: /expected an integer/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--screens', 'Bad;Cmd'],
          pattern: /Invalid screen name/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--tag', 'Bad Tag'],
          pattern: /Invalid logcat tag/,
        },
        {
          argv: ['--serial', 'emulator-5554', '--out', '/tmp/x.jsonl', '--variants', 'plain=a.b;id'],
          pattern: /Invalid Android package name/,
        },
      ];

      for (const { argv, pattern } of invalidCases) {
        errSpy.mockClear();
        const forbidden = {
          adb: vi.fn(async () => {
            throw new Error('FORBIDDEN: real adb must not be called');
          }),
          runShell: vi.fn(async () => {
            throw new Error('FORBIDDEN: real shell must not be called');
          }),
          sleep: vi.fn(async () => {
            throw new Error('FORBIDDEN: sleep must not be called');
          }),
        };

        const code = await runMeasureCli(argv, forbidden);
        expect(code).toBe(EXIT_CODES.ERROR);
        expect(forbidden.adb).not.toHaveBeenCalled();
        expect(forbidden.runShell).not.toHaveBeenCalled();
        expect(forbidden.sleep).not.toHaveBeenCalled();
        expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(pattern));
      }
    } finally {
      errSpy.mockRestore();
    }
  });

  it('runMeasureCli forwards injected deps.adb and writes runs.jsonl without calling real adb', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'lionscope-measure-cli-'));
    tempDirs.push(dir);
    const outPath = path.join(dir, 'runs.jsonl');
    const logHistory = [];
    const fakeAdb = vi.fn(async (_serial, args) => {
      if (args[0] === 'shell' && args[1] === 'getprop') return '36\n';
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        const nonce = args[args.indexOf('run') + 1];
        logHistory.push(`run=${nonce} app0=180 app1=190 act=210 content=250 fragment=290 ready=345`);
        return 'Status: ok\nTotalTime: 310\n';
      }
      if (args[0] === 'logcat' && args[1] === '-d') return logHistory.join('\n');
      return '';
    });

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const code = await runMeasureCli(
        [
          '--serial',
          'emulator-5554',
          '--out',
          outPath,
          '--variants',
          'plain',
          '--screens',
          'MainActivity',
          '--rounds',
          '1',
          '--warmup',
          '0',
          '--settle-ms',
          '0',
          '--poll-ms',
          '0',
        ],
        {
          adb: fakeAdb,
          sleep: async () => {},
          runShell: async () => '',
        },
      );
      expect(code).toBe(EXIT_CODES.PASS);
      expect(fakeAdb).toHaveBeenCalled();
      const lines = readFileSync(outPath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({
        variant: 'plain',
        screen: 'MainActivity',
        totalTime: 310,
      });
    } finally {
      infoSpy.mockRestore();
    }
  });
});
