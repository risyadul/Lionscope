import { readFile, writeFile, stat } from 'node:fs/promises';
import { missingAndroidCli } from '../src/androidCli/capabilities.ts';
import { FakeAndroidCli } from './helpers/fakes.ts';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { describeArgs } from '../src/adb/adb.ts';
import { AGENT_KEYCODES, inputTextArgument, parseResolvedActivity } from '../src/agent/deviceTools.ts';
import { INSETS_COMMAND } from '../src/agent/insets.ts';
import {
  decodePng,
  decodeScreenshot,
  fitShortEdge,
  pngSize,
  scalePng,
  screenDifference,
  screenStats,
} from '../src/agent/png.ts';
import type { DecodedPng } from '../src/agent/png.ts';
import { callTool } from '../src/agent/registry.ts';
import { fakeAgent, PKG } from './helpers/agentFixtures.ts';
import { FakeAdb, FakeChild } from './helpers/fakes.ts';

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** An RGBA PNG of `pixels`, row y filtered with filter type y % 5 (exercises every filter). */
function rgbaPng(width: number, height: number, pixels: Buffer): Buffer {
  const stride = width * 4;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    const row = Buffer.alloc(stride + 1);
    row[0] = filter;
    for (let x = 0; x < stride; x++) {
      const value = pixels[y * stride + x] ?? 0;
      const a = x >= 4 ? (pixels[y * stride + x - 4] ?? 0) : 0;
      const b = y > 0 ? (pixels[(y - 1) * stride + x] ?? 0) : 0;
      const c = y > 0 && x >= 4 ? (pixels[(y - 1) * stride + x - 4] ?? 0) : 0;
      const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter] ?? 0;
      row[x + 1] = (value - predicted) & 0xff;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Deterministic noisy RGBA pixels (opaque). */
function noise(width: number, height: number): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < pixels.length; i++) pixels[i] = i % 4 === 3 ? 255 : (i * 37 + (i >> 5) * 11) & 0xff;
  return pixels;
}

describe('screen comparison', () => {
  const size = 64 * 48 * 4;
  const flat = (value: number) => rgbaPng(64, 48, Buffer.alloc(size, value));
  /** Opaque gray `base`, with an 8×8 square at the top left set to `square`. */
  const withSquare = (base: number, square: number) => {
    const pixels = Buffer.alloc(size, base);
    for (let y = 0; y < 8; y++) pixels.fill(square, y * 64 * 4, y * 64 * 4 + 8 * 4);
    return rgbaPng(64, 48, pixels);
  };

  const decoded = (png: Buffer) => {
    const image = decodeScreenshot(png);
    if (!image) throw new Error('not decoded');
    return image;
  };
  const compare = (a: Buffer, b: Buffer, skip: [number, number, number, number][] = []) =>
    screenDifference(decoded(a), decoded(b), skip);

  it('counts the 8×8 squares that changed, leaving out the given areas', () => {
    expect(compare(flat(200), flat(200))).toEqual({ changed: 0, cells: 48, blank: false });
    expect(compare(flat(200), withSquare(200, 40))).toEqual({ changed: 1, cells: 48, blank: false });
    // The square is in a left-out area (a status bar).
    expect(compare(flat(200), withSquare(200, 40), [[0, 0, 64, 8]])).toEqual({
      changed: 0,
      cells: 40,
      blank: false,
    });
    // Small shifts (noise, antialiasing) don't count.
    expect(compare(flat(200), withSquare(200, 190)).changed).toBe(0);
    // Another size: the screen rotated.
    expect(compare(flat(200), rgbaPng(48, 64, Buffer.alloc(size, 200)))).toEqual({
      changed: 48,
      cells: 48,
      blank: false,
    });
  });

  it('says when everything compared is black in both', () => {
    expect(compare(flat(0), flat(0)).blank).toBe(true);
    expect(compare(flat(0), withSquare(0, 255)).blank).toBe(false);
    // A secure window under a lit status bar.
    expect(compare(withSquare(0, 255), withSquare(0, 255), [[0, 0, 64, 8]]).blank).toBe(true);
  });

  it('reads only whole PNGs it can decode', () => {
    // Color type 0 (grayscale) is not decoded.
    expect(
      decodeScreenshot(Buffer.concat([flat(0).subarray(0, 25), Buffer.from([0]), flat(0).subarray(26)])),
    ).toBeNull();
    expect(decodeScreenshot(Buffer.alloc(0))).toBeNull();
    expect(decodeScreenshot(Buffer.from('error: closed'))).toBeNull();
    expect(decodeScreenshot(flat(0).subarray(0, 60))).toBeNull();
  });
});

describe('PNG scaling', () => {
  it('decodes every filter type exactly', () => {
    const pixels = noise(7, 10);
    expect(decodePng(rgbaPng(7, 10, pixels))).toEqual({ width: 7, height: 10, channels: 4, pixels });
  });

  it('fits the short edge, never upscaling', () => {
    expect(fitShortEdge({ width: 1080, height: 2424 }, 720)).toEqual({ width: 720, height: 1616 });
    expect(fitShortEdge({ width: 2424, height: 1080 }, 720)).toEqual({ width: 1616, height: 720 });
    expect(fitShortEdge({ width: 600, height: 900 }, 720)).toEqual({ width: 600, height: 900 });
  });

  it('box-averages down to an RGB PNG of the fitted size', () => {
    // Left half black, right half white: halving keeps the edge crisp.
    const width = 8;
    const height = 4;
    const pixels = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const white = i % width >= width / 2 ? 255 : 0;
      pixels.fill(white, i * 4, i * 4 + 3);
      pixels[i * 4 + 3] = 255;
    }
    const { png, size } = scalePng(rgbaPng(width, height, pixels), 2);
    expect(size).toEqual({ width: 4, height: 2 });
    expect(pngSize(png)).toEqual(size);
    const decoded = decodePng(png);
    expect(decoded?.channels).toBe(3);
    expect([...(decoded?.pixels ?? [])]).toEqual([
      0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 255,
    ]);
  });

  it('passes small screenshots through untouched', () => {
    const png = rgbaPng(4, 4, noise(4, 4));
    expect(scalePng(png, 720).png).toBe(png);
  });
});

describe('screen stats', () => {
  /** An opaque RGBA image, colour by pixel. */
  function image(width: number, height: number, color: (x: number, y: number) => number[]): DecodedPng {
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) pixels.set([...color(x, y), 255], (y * width + x) * 4);
    }
    return { width, height, channels: 4, pixels };
  }

  it('calls a black screen with a strip of status bar icons blank', () => {
    // Half of the top 1% white (icons in the status bar), the rest black.
    const stats = screenStats(
      image(1080, 2400, (x, y) => (y < 24 && x % 8 < 4 ? [255, 255, 255] : [0, 0, 0])),
    );
    expect(stats).toEqual({ meanLuminance: 0.005, nonBlackRatio: 0.005, dominantRatio: 0.995, blank: true });
  });

  it('counts video black and noise as black and as one colour', () => {
    const stats = screenStats(image(400, 800, (x, y) => [16 + ((x + y) % 3), 16, 17]));
    expect(stats).toMatchObject({ nonBlackRatio: 0, dominantRatio: 1, blank: true });
    expect(stats.meanLuminance).toBeCloseTo(16.5 / 255, 2);
  });

  it('counts black and video black as one colour, also across a 4-bit boundary', () => {
    // Grey noise 14..17 (straddles 15 / 16), black bars at 0 around a video area at 16, #121212 under a #000 bar.
    const noisy = screenStats(image(1080, 2400, (x, y) => Array(3).fill(14 + ((x * 7 + y * 13) % 4))));
    expect(noisy).toMatchObject({ nonBlackRatio: 0, dominantRatio: 1, blank: true });
    const letterbox = screenStats(image(1080, 2400, (_x, y) => Array(3).fill(y < 800 || y >= 1600 ? 0 : 16)));
    expect(letterbox).toMatchObject({ dominantRatio: 1, blank: true });
    const dark = screenStats(image(1080, 2400, (_x, y) => Array(3).fill(y < 80 ? 0 : 0x12)));
    expect(dark).toMatchObject({ dominantRatio: 1, blank: true });
  });

  it('does not count a dark but saturated colour as black', () => {
    // Pure blue has a luma of 18: by luma it would be black.
    expect(screenStats(image(400, 800, () => [0, 0, 255]))).toMatchObject({
      nonBlackRatio: 1,
      dominantRatio: 1,
      blank: true,
    });
    // Blue under a black status bar is two colours, not one black.
    const bar = screenStats(image(400, 800, (_x, y) => (y < 80 ? [0, 0, 0] : [0, 0, 255])));
    expect(bar.nonBlackRatio).toBeCloseTo(0.9, 2);
    expect(bar.blank).toBe(false);
  });

  it('is not fooled by patterns in phase with its sampling grid', () => {
    // At 1080×2400 a fixed grid would sample every 4th pixel at one phase.
    const checkerboard = screenStats(image(1080, 2400, (x, y) => Array(3).fill((x + y) % 2 === 0 ? 255 : 0)));
    expect(checkerboard.nonBlackRatio).toBeCloseTo(0.5, 1);
    expect(checkerboard.blank).toBe(false);
    const stripes = screenStats(image(1080, 2400, (_x, y) => Array(3).fill(y % 4 === 2 ? 255 : 0)));
    expect(stripes.nonBlackRatio).toBeCloseTo(0.25, 1);
    expect(stripes.blank).toBe(false);
  });

  it('decides blank on the dominantRatio it reports', () => {
    // 100×100 is sampled whole: 9796 of 10000 pixels black reads 0.98, and blank must agree.
    const stats = screenStats(image(100, 100, (x, y) => (y * 100 + x < 9796 ? [0, 0, 0] : [255, 255, 255])));
    expect(stats).toMatchObject({ dominantRatio: 0.98, blank: true });
  });

  it('does not call a split or busy screen blank, but does a white one', () => {
    expect(screenStats(image(400, 800, (x) => (x < 200 ? [0, 0, 0] : [255, 255, 255])))).toEqual({
      meanLuminance: 0.5,
      nonBlackRatio: 0.5,
      dominantRatio: 0.5,
      blank: false,
    });
    expect(screenStats(image(400, 800, () => [255, 255, 255]))).toMatchObject({
      meanLuminance: 1,
      blank: true,
    });
    // A white page with 3% text pixels.
    const text = screenStats(
      image(400, 800, (x, y) => (y % 10 === 0 && x % 10 < 3 ? [0, 0, 0] : [250, 250, 250])),
    );
    expect(text).toMatchObject({ dominantRatio: 0.97, blank: false });
    expect(screenStats(decodePng(rgbaPng(64, 64, noise(64, 64))) as DecodedPng).blank).toBe(false);
  });
});

describe('device tools', () => {
  /**
   * adb whose `exec-out screencap -p` answers with a 1080×2400 PNG (or `shots` in turn, the last one repeating) and
   * whose `wm size` / `dumpsys input` report `display` (rotate it to turn the device); other shell commands go to
   * `shellReply` and are recorded.
   */
  function deviceAgent(shellReply: (command: string) => string = () => '', shots: readonly Buffer[] = []) {
    const display = { orientation: 0 };
    const screenshot = rgbaPng(1080, 2400, Buffer.alloc(1080 * 2400 * 4, 200));
    let shot = 0;
    const adb = new FakeAdb((args) => {
      const command = String(args.at(-1));
      if (command.startsWith('wm size;')) {
        return `Physical size: 1080x2400\n__LIONSCOPE_ROTATION__\n  Viewport INTERNAL: displayId=0, uniqueId=local:1, port=0, orientation=${display.orientation}, logicalFrame=[0, 0, 1080, 2400]\n`;
      }
      return shellReply(command);
    });
    adb.spawn = () => {
      const child = new FakeChild();
      setImmediate(() => {
        child.stdout.write(shots[Math.min(shot++, shots.length - 1)] ?? screenshot);
        child.exit(0);
      });
      return child;
    };
    return { agent: fakeAgent({}, { adb }), adb, display, screenshots: () => shot };
  }
  /** Shell commands other than the display-size and insets probes. */
  const shellCommands = (adb: FakeAdb) =>
    adb.execCalls
      .map((args) => args.join(' '))
      .filter((command) => !command.includes('shell wm size;') && !command.endsWith(INSETS_COMMAND));

  it('keeps a private full-resolution annotation for one-shot labels without changing diff baselines', async () => {
    const {
      agent: { ctx },
      adb,
      display,
    } = deviceAgent();
    const serial = 'emulator-5554';
    const png = rgbaPng(1080, 2400, Buffer.alloc(1080 * 2400 * 4, 100));
    const original = Buffer.concat([
      png.subarray(0, -12),
      chunk('tEXt', Buffer.from('labels\0#1')),
      png.subarray(-12),
    ]);
    const status = missingAndroidCli();
    status.capabilities.annotatedScreenshot = true;
    status.capabilities.screenResolve = true;
    const cli = new FakeAndroidCli('android', async (args) => {
      if (args[1] === 'capture') {
        await writeFile(args[6]!, original);
        return '';
      }
      return args
        .at(-1)!
        .replaceAll('#1', '540 1200')
        .replaceAll('#2', '1079,2399')
        .replaceAll('#3', '1080,1');
    });
    ctx.androidCli = { getStatus: () => status, exec: cli.exec.bind(cli) };
    const capture = () =>
      callTool(
        ctx,
        'screenshot',
        { annotate: true, annotateFeatures: 'GREEDY', annotateThreshold: 20 },
        true,
      );
    try {
      await callTool(ctx, 'screenshot', {}, true);
      const baseline = ctx.diffBaselines.getScreenshot(serial);
      expect(baseline).toBeTruthy();
      const result = await capture();
      expect(result).toMatchObject({ ok: true, result: { annotated: true, width: 720, height: 1600 } });
      expect(ctx.diffBaselines.getScreenshot(serial)).toBe(baseline);
      const raw = ctx.annotatedScreenshots.get(serial)!.rawPath;
      expect(cli.execCalls[0]).toMatchObject({
        args: [
          'screen',
          'capture',
          '--annotate',
          '--device',
          serial,
          '--output',
          raw,
          '--features=GREEDY',
          '--threshold=20',
        ],
        options: { timeoutMs: 20000 },
      });
      expect((await readFile(raw)).equals(original)).toBe(true);
      expect(result.ok && Buffer.from(result.image!.data, 'base64').includes('labels')).toBe(false);
      expect(
        await callTool(ctx, 'resolve_screenshot_labels', { labels: ['1', '#2', '3', '4'] }, true),
      ).toMatchObject({
        ok: true,
        result: {
          resolved: {
            '#1': { deviceX: 540, deviceY: 1200, shotX: 360, shotY: 800 },
            '#2': { deviceX: 1079, deviceY: 2399 },
            '#3': null,
            '#4': null,
          },
        },
      });
      expect(cli.execCalls[1]?.args).toEqual([
        'screen',
        'resolve',
        '--screenshot',
        raw,
        '--string',
        '#1|#2|#3|#4',
      ]);
      for (const args of [
        { label: '3' },
        { label: '#4' },
        { label: '#0' },
        { x: 2, label: '1', y: 3 },
        { x: 1 },
      ]) {
        expect(await callTool(ctx, 'tap', args, true)).toMatchObject({ ok: false });
      }
      expect(shellCommands(adb)).toEqual([]);
      expect(await callTool(ctx, 'tap', { label: '1' }, true)).toMatchObject({
        ok: true,
        result: { label: '#1', tapped: { x: 540, y: 1200 }, shotPoint: { x: 360, y: 800 } },
      });
      expect(await callTool(ctx, 'tap', { label: '1' }, true)).toMatchObject({ ok: false });
      await capture();
      await expect(stat(raw)).rejects.toThrow();
      display.orientation = 1;
      expect(await callTool(ctx, 'tap', { label: '1' }, true)).toMatchObject({ ok: false });
      display.orientation = 0;
      await capture();
      ctx.diffBaselines.sessionChanged(ctx.sessions.getSessionState());
      expect(await callTool(ctx, 'tap', { label: '1' }, true)).toMatchObject({ ok: false });
      expect(shellCommands(adb)).toEqual(['-s emulator-5554 shell input tap 540 1200']);
      const last = ctx.annotatedScreenshots.get(serial)!.rawPath;
      await ctx.annotatedScreenshots.close();
      await expect(stat(last)).rejects.toThrow();
    } finally {
      await ctx.annotatedScreenshots.close();
    }
  });
  it('degrades missing or broken annotation without saving even a plain diff baseline', async () => {
    const {
      agent: { ctx },
    } = deviceAgent();
    for (const code of ['android_cli_unavailable', 'cli_execution_failed']) {
      expect(await callTool(ctx, 'screenshot', { annotate: true }, true)).toMatchObject({
        ok: true,
        result: {
          annotated: false,
          degradation: { code, capability: 'annotatedScreenshot', fallback: 'adb-screencap' },
        },
      });
      expect(ctx.diffBaselines.screenshotCount).toBe(0);
      const status = missingAndroidCli();
      status.capabilities.annotatedScreenshot = true;
      ctx.androidCli = {
        getStatus: () => status,
        exec: async () => {
          throw new Error('failed');
        },
      };
    }
    expect(
      await callTool(ctx, 'resolve_screenshot_labels', { labels: Array(51).fill('1') }, true),
    ).toMatchObject({ code: 'invalid_arguments' });
  });

  it('screenshots at 720 px and maps taps and swipes back to device pixels', async () => {
    const { agent, adb } = deviceAgent();
    const shot = await callTool(agent.ctx, 'screenshot', {}, true);
    expect(shot).toMatchObject({
      ok: true,
      result: {
        serial: 'emulator-5554',
        width: 720,
        height: 1600,
        deviceWidth: 1080,
        deviceHeight: 2400,
        meanLuminance: 0.784,
        nonBlackRatio: 1,
        dominantRatio: 1,
        blank: true,
      },
      image: { mimeType: 'image/png' },
    });
    expect(await callTool(agent.ctx, 'tap', { x: 360, y: 800 }, true)).toMatchObject({ ok: true });
    await callTool(agent.ctx, 'swipe', { x1: 360, y1: 1400, x2: 360, y2: 400, durationMs: 250 }, true);
    expect(shellCommands(adb)).toEqual([
      '-s emulator-5554 shell input tap 540 1200',
      '-s emulator-5554 shell input swipe 540 2100 540 600 250',
    ]);
    expect(await callTool(agent.ctx, 'tap', { x: 900, y: 10 }, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining('outside'),
    });
  });

  it('returns the image without stats when the capture cannot be decoded', async () => {
    /** A 2×2 PNG with the given IHDR bit depth / color type and one raw row filter byte per row. */
    const png = (bitDepth: number, colorType: number, filter: number) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(2, 0);
      ihdr.writeUInt32BE(2, 4);
      ihdr[8] = bitDepth;
      ihdr[9] = colorType;
      const row = Buffer.alloc(1 + 2 * 4 * (bitDepth / 8));
      row[0] = filter;
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(Buffer.concat([row, row]))),
        chunk('IEND', Buffer.alloc(0)),
      ]);
    };
    const noStats = { meanLuminance: null, nonBlackRatio: null, dominantRatio: null, blank: null };
    // 16-bit samples (decodePng doesn't handle them), and a damaged one (filter type 7 does not exist).
    for (const capture of [png(16, 6, 0), png(8, 6, 7)]) {
      const { agent } = deviceAgent(() => '', [capture]);
      const shot = await callTool(agent.ctx, 'screenshot', {}, true);
      expect(shot).toMatchObject({ ok: true, result: { width: 2, height: 2, ...noStats } });
      expect(shot.ok && shot.image?.data).toBe(capture.toString('base64'));
    }
  });

  it('refuses a screenshot taken before the screen rotated, and maps onto the rotated screen', async () => {
    const { agent, adb, display } = deviceAgent();
    await callTool(agent.ctx, 'screenshot', {}, true);
    display.orientation = 1;
    expect(await callTool(agent.ctx, 'tap', { x: 10, y: 10 }, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining('rotated'),
    });
    // Portrait coordinates on a landscape screen don't fit either.
    expect(await callTool(agent.ctx, 'tap', { x: 1, y: 1, width: 720, height: 1600 }, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining('does not match the screen'),
    });
    await callTool(agent.ctx, 'tap', { x: 800, y: 360, width: 1600, height: 720 }, true);
    expect(shellCommands(adb).at(-1)).toBe('-s emulator-5554 shell input tap 1200 540');
  });

  it('needs a screenshot or an explicit coordinate space for a tap', async () => {
    const { agent, adb } = deviceAgent();
    expect(await callTool(agent.ctx, 'tap', { x: 1, y: 1 }, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining('screenshot first'),
    });
    await callTool(agent.ctx, 'tap', { x: 50, y: 50, width: 450, height: 1000 }, true);
    expect(shellCommands(adb)).toEqual(['-s emulator-5554 shell input tap 120 120']);
  });

  it('warns when a tap lands on the soft keyboard', async () => {
    const keyboard = '        InsetsSource id=3 type=ime frame=[0,1500][1080,2400] visible=true flags=';
    const { agent, adb } = deviceAgent((command) => (command === INSETS_COMMAND ? keyboard : ''));
    const space = { width: 720, height: 1600 };
    expect(await callTool(agent.ctx, 'tap', { x: 360, y: 1400, ...space }, true)).toMatchObject({
      ok: true,
      result: { tapped: { x: 540, y: 2100 }, warning: expect.stringContaining('on the soft keyboard') },
    });
    const above = await callTool(agent.ctx, 'tap', { x: 360, y: 400, ...space }, true);
    expect(above.ok && above.result).not.toHaveProperty('warning');
    expect(above.ok && above.result).not.toHaveProperty('note');
    // Insets that can't be read: the tap is sent unchecked, and the result says so.
    const unknown = deviceAgent();
    expect(await callTool(unknown.agent.ctx, 'tap', { x: 360, y: 1400, ...space }, true)).toMatchObject({
      ok: true,
      result: { tapped: { x: 540, y: 2100 }, note: expect.stringContaining('keyboard check was skipped') },
    });
    // The tap is sent either way.
    expect(shellCommands(adb)).toEqual([
      '-s emulator-5554 shell input tap 540 2100',
      '-s emulator-5554 shell input tap 540 600',
    ]);
  });

  it('compares screenshots from before and after a tap or swipe on request', async () => {
    /** A 108×240 screenshot, gray with the rows from `top` to `bottom` and columns up to `right` set to `value`. */
    const shot = (value = 200, top = 0, bottom = 0, right = 108, base = 200) => {
      const pixels = Buffer.alloc(108 * 240 * 4, base);
      for (let y = top; y < bottom; y++) pixels.fill(value, y * 108 * 4, (y * 108 + right) * 4);
      return rgbaPng(108, 240, pixels);
    };
    // The status bar of these screenshots (in their pixels).
    const insets = (command: string) =>
      command === INSETS_COMMAND
        ? '        InsetsSource id=b740000 type=statusBars frame=[0,0][108,16] visible=true flags='
        : '';
    const space = { width: 720, height: 1600 };
    const tap = { x: 1, y: 1, ...space, readBack: true };
    const swipe = { x1: 360, y1: 1400, x2: 360, y2: 400, ...space };
    const moved = deviceAgent(insets, [shot(), shot(40, 16, 128)]);
    expect(await callTool(moved.agent.ctx, 'swipe', { ...swipe, readBack: true }, true)).toMatchObject({
      ok: true,
      result: { from: { x: 540, y: 2100 }, screenChanged: true, changedShare: 0.5 },
    });
    expect(moved.screenshots()).toBe(2);
    const still = deviceAgent(insets, [shot(), shot()]);
    expect(await callTool(still.agent.ctx, 'tap', tap, true)).toMatchObject({
      ok: true,
      result: { tapped: { x: 2, y: 2 }, screenChanged: false, changedShare: 0 },
    });
    // A checkbox-sized change (16×16 px) counts; one 8×8 square, or the status bar's clock, does not.
    for (const [after, changed] of [
      [shot(40, 96, 112, 16), true],
      [shot(40, 96, 104, 8), false],
      [shot(40, 0, 16), false],
    ] as const) {
      const agent = deviceAgent(insets, [shot(), after]).agent;
      expect(await callTool(agent.ctx, 'tap', tap, true)).toMatchObject({
        result: { screenChanged: changed },
      });
    }
    // Without readBack: no screenshot, no screenChanged.
    const quick = deviceAgent();
    const result = await callTool(quick.agent.ctx, 'swipe', swipe, true);
    expect(result.ok && result.result).not.toHaveProperty('screenChanged');
    expect(quick.screenshots()).toBe(0);
    // A secure window is captured black, under a lit status bar: the effect is unknown.
    const secure = deviceAgent(insets, [shot(255, 0, 16, 108, 0)]);
    expect(await callTool(secure.agent.ctx, 'tap', tap, true)).toMatchObject({
      ok: true,
      result: { screenChanged: null, note: expect.stringContaining('secure window') },
    });
  });

  it('sends nothing when the screenshot before is unreadable, and never fails after sending', async () => {
    const plain = rgbaPng(108, 240, Buffer.alloc(108 * 240 * 4, 200));
    const tap = { x: 1, y: 1, width: 720, height: 1600, readBack: true };
    const before = deviceAgent(undefined, [Buffer.from('error: closed')]);
    expect(await callTool(before.agent.ctx, 'tap', tap, true)).toMatchObject({
      ok: false,
      error: expect.stringContaining('nothing was sent'),
    });
    expect(shellCommands(before.adb)).toEqual([]);
    for (const after of [plain.subarray(0, 100), Buffer.alloc(0)]) {
      const cut = deviceAgent(undefined, [plain, after]);
      expect(await callTool(cut.agent.ctx, 'tap', tap, true)).toMatchObject({
        ok: true,
        result: {
          tapped: { x: 2, y: 2 },
          screenChanged: null,
          note: expect.stringContaining('after the input'),
        },
      });
    }
  });

  it('types quoted text and presses only navigation keys', async () => {
    const { agent, adb } = deviceAgent();
    await callTool(agent.ctx, 'type_text', { text: "it's 5 $HOME" }, true);
    await callTool(agent.ctx, 'press_key', { key: 'back' }, true);
    // type_text also reads the field back with a UI dump.
    expect(shellCommands(adb).filter((command) => command.includes(' shell input '))).toEqual([
      `-s emulator-5554 shell input text 'it'\\''s%s5%s$HOME'`,
      '-s emulator-5554 shell input keyevent 4',
    ]);
    expect(inputTextArgument('a b')).toBe("'a%sb'");
    expect(Object.keys(AGENT_KEYCODES)).not.toEqual(expect.arrayContaining(['power']));
    expect(Object.values(AGENT_KEYCODES)).not.toContain(26); // KEYCODE_POWER
    for (const args of [{ key: 'power' }, { key: 'sleep' }]) {
      expect(await callTool(agent.ctx, 'press_key', args, true)).toMatchObject({ code: 'invalid_arguments' });
    }
    for (const text of ['naïve', '100%sure']) {
      expect(await callTool(agent.ctx, 'type_text', { text }, true)).toMatchObject({
        code: 'invalid_arguments',
      });
    }
  });

  it('never puts typed text into an error or a log line', async () => {
    const { agent, adb } = deviceAgent();
    adb.execHandler = () => {
      throw new Error("adb -s emulator-5554 shell input text 'hunter2' failed: device offline");
    };
    const outcome = await callTool(agent.ctx, 'type_text', { text: 'hunter2' }, true);
    expect(outcome).toEqual({ ok: false, code: 'failed', error: 'Typing on emulator-5554 failed' });
    expect(describeArgs(['-s', 'emulator-5554', 'shell', "input text 'hunter2'"])).toBe(
      '-s emulator-5554 shell input text <redacted>',
    );
  });

  it('force-stops a package without starting it, and refuses a malformed package name', async () => {
    const { agent, adb } = deviceAgent((command) =>
      command.startsWith('pm path') && command.includes(PKG) ? 'package:/data/app/base.apk\n' : '',
    );
    expect(await callTool(agent.ctx, 'stop_app', { packageName: PKG }, true)).toMatchObject({
      ok: true,
      result: { serial: 'emulator-5554', packageName: PKG, stopped: true },
    });
    expect(shellCommands(adb)).toEqual([
      `-s emulator-5554 shell pm path ${PKG} || true`,
      `-s emulator-5554 shell am force-stop ${PKG}`,
    ]);
    expect(await callTool(agent.ctx, 'stop_app', { packageName: 'com.example.typo' }, true)).toMatchObject({
      ok: false,
      error: 'com.example.typo is not installed on emulator-5554',
    });
    expect(shellCommands(adb).filter((command) => command.includes('force-stop'))).toHaveLength(1);
    const { agent: erroring } = deviceAgent((command) =>
      command.startsWith('pm path') ? 'Error: could not find package: com.example.shop\n' : '',
    );
    expect(await callTool(erroring.ctx, 'stop_app', { packageName: PKG }, true)).toMatchObject({ ok: false });
    expect(
      await callTool(agent.ctx, 'stop_app', { packageName: 'com.example.shop; reboot' }, true),
    ).toMatchObject({
      ok: false,
    });
    expect(await callTool(agent.ctx, 'stop_app', { packageName: PKG }, false)).toMatchObject({ ok: false });
    expect(shellCommands(adb)).toHaveLength(3);
  });

  it('launches the resolved launcher activity, cold on request, and reports a missing launcher', async () => {
    const { agent, adb } = deviceAgent((command) => {
      if (command.startsWith('cmd package resolve-activity')) {
        return command.endsWith(PKG)
          ? 'priority=0 preferredOrder=0\ncom.example.shop/.MainActivity\n'
          : 'No activity found\n';
      }
      if (command.startsWith('am start'))
        return 'Starting: Intent { cmp=com.example.shop/.MainActivity }\nStatus: ok\nTotalTime: 812\n';
      return '';
    });
    expect(await callTool(agent.ctx, 'launch_app', { packageName: PKG, cold: true }, true)).toMatchObject({
      ok: true,
      result: { activity: 'com.example.shop/.MainActivity', launchMs: 812, cold: true },
    });
    expect(shellCommands(adb)).toEqual([
      `-s emulator-5554 shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${PKG}`,
      `-s emulator-5554 shell am force-stop ${PKG}`,
      `-s emulator-5554 shell am start -W -n 'com.example.shop/.MainActivity'`,
    ]);
    expect(
      await callTool(agent.ctx, 'launch_app', { packageName: 'com.example.missing' }, true),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('no launcher activity'),
    });
    expect(parseResolvedActivity('com.evil.app/.Main', PKG)).toBeNull();
    expect(parseResolvedActivity("com.example.shop/.Main'; reboot", PKG)).toBeNull();
  });

  it('refuses devices that are not ready', async () => {
    const { agent } = deviceAgent();
    expect(await callTool(agent.ctx, 'press_key', { key: 'home', serial: 'R58M123ABC' }, true)).toMatchObject(
      {
        ok: false,
        error: 'Device R58M123ABC is unauthorized',
      },
    );
  });

  it('boots and shuts down emulators; a repeated shutdown changes nothing unless forced', async () => {
    const { agent } = deviceAgent();
    const calls: unknown[] = [];
    let state: 'running' | 'shutting_down' | 'off' = 'running';
    agent.ctx.emulators.getEmulators = () => [
      {
        avdName: 'Pixel_9',
        displayName: null,
        state,
        serial: null,
        managed: true,
        canMirror: false,
        renderer: 'host',
      },
    ];
    agent.ctx.emulators.boot = async (...args) => void calls.push(['boot', ...args]);
    agent.ctx.emulators.shutdown = async (...args) => {
      calls.push(['shutdown', ...args]);
      state = 'shutting_down';
    };
    await callTool(agent.ctx, 'boot_emulator', { avdName: 'Pixel_9' }, true);
    expect(await callTool(agent.ctx, 'shutdown_emulator', { avdName: 'Pixel_9' }, true)).toMatchObject({
      result: { changed: true },
    });
    expect(await callTool(agent.ctx, 'shutdown_emulator', { avdName: 'Pixel_9' }, true)).toMatchObject({
      result: { changed: false, emulator: { state: 'shutting_down' } },
    });
    await callTool(agent.ctx, 'shutdown_emulator', { avdName: 'Pixel_9', force: true }, true);
    state = 'off';
    expect(
      await callTool(agent.ctx, 'shutdown_emulator', { avdName: 'Pixel_9', force: true }, true),
    ).toMatchObject({
      result: { changed: false },
    });
    expect(calls).toEqual([
      ['boot', 'Pixel_9', 'quick'],
      ['shutdown', 'Pixel_9', false],
      ['shutdown', 'Pixel_9', false, { force: true }],
    ]);
    expect(await callTool(agent.ctx, 'boot_emulator', { avdName: '-wipe-data' }, true)).toMatchObject({
      code: 'invalid_arguments',
    });
  });

  it('answers busy when two device actions already run on the device', async () => {
    const { agent } = deviceAgent();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    agent.ctx.emulators.boot = () => held;
    const first = callTool(agent.ctx, 'boot_emulator', { avdName: 'Pixel_9' }, true);
    const second = callTool(agent.ctx, 'boot_emulator', { avdName: 'Pixel_9' }, true);
    expect(await callTool(agent.ctx, 'boot_emulator', { avdName: 'Pixel_9' }, true)).toMatchObject({
      ok: false,
      code: 'busy',
    });
    release();
    await Promise.all([first, second]);
    expect(agent.ctx.deviceCalls.size).toBe(0);
  });
});
