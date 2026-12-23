/**
 * Device control (requires enabled server permission): one-shot screenshots and input over adb (`screencap`,
 * `input`), which works the same on emulators and physical devices, mirrored or not; emulators boot and shut
 * down through the dashboard's emulator manager. Power, sleep and lock keys are deliberately not offered.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { isValidAvdName } from '@lionscope/protocol';
import { adbShell, execBinary } from '../adb/adb.ts';
import type { Size } from '../emulator/screenInput.ts';
import { isRecordedAmStart, parseAmStartOutput } from '../parsers/appStartup.ts';
import { displaySize, sameSize, SCREENSHOT_SHORT_EDGE } from './display.ts';
import { inside, joinNotes, KEYBOARD_UNCHECKED, screenInsets } from './insets.ts';
import type { Insets } from './insets.ts';
import {
  BLACK_LEVEL,
  BLANK_DOMINANT_RATIO,
  decodeScreenshot,
  pngSize,
  scalePng,
  screenDifference,
  screenStats,
} from './png.ts';
import { packageInput } from './sessionTools.ts';
import { serialInput } from './statusTools.ts';
import { defineTool, READ_ONLY, ToolError } from './tool.ts';
import type { AgentContext, ToolAnnotations } from './tool.ts';
import { invalidateUi } from './uiDump.ts';

export { SCREENSHOT_SHORT_EDGE };

const SCREENCAP_TIMEOUT_MS = 15_000;
const MAX_SCREENCAP_BYTES = 64 * 1024 * 1024;
const INPUT_TIMEOUT_MS = 10_000;
/** `am start -W` waits for the launch to finish drawing. */
const LAUNCH_TIMEOUT_MS = 30_000;
/** Sizes whose width / height ratios differ by more than this are different orientations or screens. */
const ASPECT_TOLERANCE = 0.03;
/** After a tap or typing, before the screen is read back: the app needs a frame or two to show the result. */
export const READBACK_SETTLE_MS = 300;
/** After a scroll swipe, before the screen is read again: lets the fling settle. */
export const SCROLL_SETTLE_MS = 500;
/**
 * A screen counts as changed when at least this many 8×8 px squares outside the system bars differ (a 16×16 px
 * area): the status bar's clock and icons are left out, and a still screen differs in none.
 */
const SCREEN_CHANGED_CELLS = 4;

/** Keys an agent may press: navigation and editing only. */
export const AGENT_KEYCODES = {
  back: 4,
  home: 3,
  recents: 187,
  enter: 66,
  delete: 67,
  tab: 61,
  dpad_up: 19,
  dpad_down: 20,
  dpad_left: 21,
  dpad_right: 22,
  dpad_center: 23,
} as const;
export type AgentKey = keyof typeof AGENT_KEYCODES;

export const INPUT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export const optionalSerial = serialInput
  .optional()
  .describe('adb serial; default: the session device, or the only ready one.');

/** The device to operate: the given serial, else the session's device, else the only ready device. */
export function targetSerial(ctx: AgentContext, serial: string | undefined): string {
  const devices = ctx.sessions.getDevices();
  const ready = devices.filter((device) => device.state === 'device');
  const chosen =
    serial ?? ctx.sessions.getSessionState().serial ?? (ready.length === 1 ? ready[0]?.serial : null);
  if (!chosen) {
    throw new ToolError(
      ready.length === 0
        ? 'No device is ready'
        : `Several devices are ready (${ready.map((d) => d.serial).join(', ')}): pass serial`,
    );
  }
  const device = devices.find((candidate) => candidate.serial === chosen);
  if (!device) throw new ToolError(`Device ${chosen} is not connected`);
  if (device.state !== 'device') throw new ToolError(`Device ${chosen} is ${device.state}`);
  return chosen;
}

export function screencap(ctx: Pick<AgentContext, 'adb'>, serial: string): Promise<Buffer> {
  return execBinary(ctx.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], {
    timeoutMs: SCREENCAP_TIMEOUT_MS,
    maxBytes: MAX_SCREENCAP_BYTES,
  });
}

export const coordinateSpace = {
  width: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Width of the image the coordinates refer to; default: the last screenshot.'),
  height: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Height of that image; default: the last screenshot.'),
};

function aspect(size: Size): number {
  return size.width / size.height;
}

/** The display now: `wm size` and the rotation, else the last known size, else a fresh screencap. */
async function currentDisplay(ctx: AgentContext, serial: string, known: Size | undefined): Promise<Size> {
  const now = await displaySize(ctx, serial).catch(() => null);
  return now ?? known ?? pngSize(await screencap(ctx, serial));
}

/**
 * Maps points from screenshot pixels to device pixels (as `input` takes them, in the current rotation). A
 * screenshot taken before the screen rotated is refused rather than mapped onto the wrong spot.
 */
export async function toDevicePoints(
  ctx: AgentContext,
  serial: string,
  space: Partial<Size>,
  points: readonly { x: number; y: number }[],
): Promise<{ x: number; y: number }[]> {
  const rawCached = ctx.screenshots.get(serial);
  const cached =
    rawCached && (!rawCached.token || ctx.diffBaselines.isCurrent(rawCached.token)) ? rawCached : undefined;
  const explicit =
    space.width !== undefined && space.height !== undefined
      ? { width: space.width, height: space.height }
      : null;
  const shot = explicit ?? cached?.shot;
  if (!shot)
    throw new ToolError('Take a screenshot first (coordinates are in its pixels), or pass width and height');
  const device = await currentDisplay(ctx, serial, cached?.device);
  if (explicit === null && cached && !sameSize(cached.device, device)) {
    ctx.screenshots.delete(serial);
    throw new ToolError(
      'The screen rotated (or changed size) since the last screenshot or get_ui_tree: take a new one',
    );
  }
  if (Math.abs(aspect(shot) / aspect(device) - 1) > ASPECT_TOLERANCE) {
    throw new ToolError(
      `A ${shot.width}×${shot.height} image does not match the screen as it is now (${device.width}×${device.height}): take a new screenshot`,
    );
  }
  return points.map(({ x, y }) => {
    if (x < 0 || y < 0 || x > shot.width || y > shot.height) {
      throw new ToolError(`(${x}, ${y}) is outside the ${shot.width}×${shot.height} screenshot`);
    }
    return {
      x: Math.min(device.width - 1, Math.round((x * device.width) / shot.width)),
      y: Math.min(device.height - 1, Math.round((y * device.height) / shot.height)),
    };
  });
}

/** `adb shell input …`; the screen may change, so the cached UI dump goes stale. */
export async function input(ctx: AgentContext, serial: string, command: string): Promise<string> {
  // Consume labels before dispatch so two simultaneous taps cannot both use them.
  ctx.annotatedScreenshots.invalidate(serial);
  try {
    return await adbShell(ctx.adb, serial, `input ${command}`, { timeoutMs: INPUT_TIMEOUT_MS });
  } finally {
    invalidateUi(ctx, serial);
  }
}

async function plainScreenshot(ctx: AgentContext, serial: string) {
  const full = await screencap(ctx, serial);
  const decoded = decodeScreenshot(full);
  return { ...scalePng(full, SCREENSHOT_SHORT_EDGE, decoded ?? undefined), device: pngSize(full), decoded };
}

export const screenshotTool = defineTool({
  name: 'screenshot',
  title: 'Screenshot',
  description: `Set annotate to request numbered labels for tap. If annotated is false use coordinates. A PNG of the device screen as shown now, scaled to at most ${SCREENSHOT_SHORT_EDGE} px on its short edge, plus its size. tap and swipe take coordinates in this image's pixels (they are mapped to the device). Also numbers of the full-size capture, to tell across runs whether something rendered without looking: meanLuminance (0 black to 1 white), nonBlackRatio (share of pixels with a channel above ${BLACK_LEVEL}/255, so video black counts as black but dark blue does not), dominantRatio (share of the most common colour) and blank (dominantRatio ≥ ${BLANK_DOMINANT_RATIO}: one colour, black or not, with at most about 2% else, such as status bar icons, a spinner or a small clock; a sparse white page can count too, so check nonBlackRatio for black). Secure windows (FLAG_SECURE, DRM-protected video) are captured black even while they show something. Device control: only available when enabled.`,
  access: 'device',
  input: z.object({
    serial: optionalSerial,
    annotate: z.boolean().default(false),
    annotateFeatures: z.enum(['FH', 'GREEDY']).optional(),
    annotateThreshold: z.number().min(1).max(100).optional(),
  }),
  annotations: READ_ONLY,
  async run({ serial: requested, annotate, ...tuning }, ctx) {
    const serial = targetSerial(ctx, requested);
    const baselineToken = ctx.diffBaselines.token(serial);
    ctx.annotatedScreenshots.invalidate(serial);
    const status = annotate ? ctx.androidCli?.getStatus() : undefined;
    const available = status?.capabilities.annotatedScreenshot;
    const capture = available ? await ctx.annotatedScreenshots.capture(ctx, baselineToken, tuning) : null;
    ctx.signal?.throwIfAborted();
    const { png, size, device, decoded } = capture ?? (await plainScreenshot(ctx, serial));
    const degradation =
      annotate && !capture
        ? {
            code: available
              ? 'cli_execution_failed'
              : status?.installed
                ? 'capability_missing'
                : 'android_cli_unavailable',
            capability: 'annotatedScreenshot',
            fallback: 'adb-screencap',
            hint: 'Use tap with x and y on this image. Check Android CLI for annotation support.',
          }
        : undefined;
    const tokenCurrent = ctx.diffBaselines.isCurrent(baselineToken);
    if (tokenCurrent) {
      ctx.screenshots.set(serial, { shot: size, device, token: baselineToken });
    }
    const retained =
      !annotate && decoded && tokenCurrent
        ? ctx.diffBaselines.setScreenshot(
            serial,
            { at: ctx.now(), image: decoded, shotSize: size },
            baselineToken,
          )
        : null;
    const baselineNote =
      retained && !retained.saved && retained.reason === 'too_large'
        ? `Decoded screenshot (${retained.bytes} bytes) exceeds baseline budget (${retained.maxBytes} bytes): not saved as diff_screenshot baseline.`
        : null;
    return {
      data: {
        serial,
        ...(annotate ? { annotated: !!capture, ...(degradation ? { degradation } : {}) } : {}),
        width: size.width,
        height: size.height,
        deviceWidth: device.width,
        deviceHeight: device.height,
        // Of the full-size capture; null when it can't be decoded.
        ...(decoded
          ? screenStats(decoded)
          : { meanLuminance: null, nonBlackRatio: null, dominantRatio: null, blank: null }),
        ...(baselineNote ? { note: baselineNote } : {}),
      },
      image: { mimeType: 'image/png', data: png },
    };
  },
});

const readBackInput = z
  .boolean()
  .default(false)
  .describe(
    'Compare screenshots from before and after: screenChanged (adds two screenshots and a wait, 1 to 3 s).',
  );

/**
 * Runs `input` between two screenshots when `readBack`: screenChanged and changedShare, comparing what is outside
 * `insets`' system bars, or null with a note when the screen can't be compared. A screenshot that can't be taken
 * or read before the input fails the call (nothing was sent); nothing after the input does.
 */
export async function withReadBack(
  ctx: AgentContext,
  serial: string,
  readBack: boolean,
  insets: Insets | null,
  settleMs: number,
  command: string,
  beforeInput?: () => Promise<void>,
) {
  const before = readBack ? decodeScreenshot(await screencap(ctx, serial)) : null;
  if (readBack && !before) {
    throw new ToolError(`Could not read a screenshot of ${serial} to compare with: nothing was sent`);
  }
  if (beforeInput) await beforeInput();
  await input(ctx, serial, command);
  if (!before) return {};
  await sleep(settleMs);
  const capture = await screencap(ctx, serial).catch(() => null);
  const after = capture && decodeScreenshot(capture);
  if (!after) {
    return {
      screenChanged: null,
      note: 'Could not take or read a screenshot after the input: the effect is unknown',
    };
  }
  const { changed, cells, blank } = screenDifference(before, after, insets?.bars);
  if (blank) {
    return {
      screenChanged: null,
      note: 'The app is black in both screenshots (a secure window is captured that way): the effect is unknown',
    };
  }
  return {
    screenChanged: changed >= SCREEN_CHANGED_CELLS,
    changedShare: cells > 0 ? Math.round((changed / cells) * 10_000) / 10_000 : 0,
  };
}

const labelInput = z.string().regex(/^#?[1-9]\d{0,3}$/);
const normalizeLabel = (label: string) => (label.startsWith('#') ? label : '#' + label);
interface LabelPoint {
  deviceX: number;
  deviceY: number;
  shotX: number;
  shotY: number;
}

async function resolveLabels(ctx: AgentContext, serial: string, labels: string[]) {
  const entry = ctx.annotatedScreenshots.get(serial);
  const cli = ctx.androidCli;
  if (!entry || !cli?.getStatus().capabilities.screenResolve)
    throw new ToolError('Take a new annotated screenshot with Android CLI screen resolve support');
  const { rawPath, token, device, shot } = entry;
  function check() {
    ctx.signal?.throwIfAborted();
    if (ctx.annotatedScreenshots.get(serial) !== entry || !ctx.diffBaselines.isCurrent(token))
      throw new ToolError('Stale labels: take a new annotated screenshot');
  }
  async function checkDisplay() {
    check();
    const current = await currentDisplay(ctx, serial, undefined);
    check();
    if (!sameSize(device, current)) {
      ctx.annotatedScreenshots.invalidate(serial);
      throw new ToolError('Display changed: take a new annotated screenshot');
    }
  }
  await checkDisplay();
  const { stdout } = await cli
    .exec(['screen', 'resolve', '--screenshot', rawPath, '--string', labels.join('|')], {
      timeoutMs: 5000,
      signal: ctx.signal,
    })
    .catch(() => {
      throw new ToolError('Android CLI label resolution failed');
    });
  check();
  const parts = stdout.trim().split('|');
  if (parts.length !== labels.length) throw new ToolError('Unexpected label resolution response');
  const resolved: Record<string, LabelPoint | null> = {};
  for (const [i, label] of labels.entries()) {
    const match = /^(\d+)(?:\s*,\s*|\s+)(\d+)$/.exec(parts[i]!.trim());
    const x = Number(match?.[1]),
      y = Number(match?.[2]);
    resolved[label] =
      match && x < device.width && y < device.height
        ? {
            deviceX: x,
            deviceY: y,
            shotX: Math.min(shot.width - 1, Math.round((x * shot.width) / device.width)),
            shotY: Math.min(shot.height - 1, Math.round((y * shot.height) / device.height)),
          }
        : null;
  }
  return { resolved, checkDisplay };
}
export const resolveScreenshotLabelsTool = defineTool({
  name: 'resolve_screenshot_labels',
  title: 'Resolve screenshot labels',
  access: 'device',
  annotations: READ_ONLY,
  description:
    'Resolve up to 50 labels from the last annotated screenshot to device and screenshot coordinates. Unknown or out-of-bounds labels return null.',
  input: z.object({ serial: optionalSerial, labels: z.array(labelInput).min(1).max(50) }),
  async run({ serial: requested, labels }, ctx) {
    const serial = targetSerial(ctx, requested);
    const { resolved, checkDisplay } = await resolveLabels(ctx, serial, labels.map(normalizeLabel));
    await checkDisplay();
    return { data: { serial, resolved } };
  },
});

export const tapTool = defineTool({
  name: 'tap',
  title: 'Tap',
  description: `Pass either label (e.g. #3 from a fresh annotated screenshot) or x and y. Taps the screen at (x, y) in the pixels of the last screenshot (or of width × height when given). A point on the soft keyboard gets a warning (the tap goes to the keyboard, not the app). readBack compares screenshots from before and ${READBACK_SETTLE_MS} ms after, leaving out the status and navigation bars: screenChanged, whether a 16×16 px area or more differs, and changedShare, how much of the screen (0-1; a list scrolled by half a screen gives about 0.1, a new screen about 0.4). It sees what the UI tree can't (canvas, maps, games, video), but content that changes on its own (an animation, a video, a blinking caret, a scroll bar fading) sets it too: false is the reliable signal that the tap changed nothing. A screen drawn more slowly than that may not show the result yet. Device control.`,
  access: 'device',
  input: z
    .object({
      x: z.number().min(0).optional(),
      y: z.number().min(0).optional(),
      label: labelInput.optional(),
      ...coordinateSpace,
      readBack: readBackInput,
      serial: optionalSerial,
    })
    .refine(
      ({ label, x, y, width, height }) =>
        label === undefined
          ? x !== undefined && y !== undefined
          : x === undefined && y === undefined && width === undefined && height === undefined,
      'Pass either label or x and y',
    ),
  annotations: INPUT,
  async run({ x, y, label, width, height, readBack, serial: requested }, ctx) {
    const serial = targetSerial(ctx, requested);
    const [target, insets] = await Promise.all([
      label
        ? resolveLabels(ctx, serial, [normalizeLabel(label)])
        : toDevicePoints(ctx, serial, { width, height }, [{ x: x!, y: y! }]),
      screenInsets(ctx, serial),
    ]);
    const normalized = label ? normalizeLabel(label) : '';
    const match = Array.isArray(target) ? null : target.resolved[normalized];
    const point = Array.isArray(target) ? target[0] : match ? { x: match.deviceX, y: match.deviceY } : null;
    if (!point) throw new ToolError('Unknown or out-of-bounds screenshot label');
    const command = `tap ${point.x} ${point.y}`;
    const effect: { note?: string } = await withReadBack(
      ctx,
      serial,
      readBack,
      insets,
      READBACK_SETTLE_MS,
      command,
      Array.isArray(target) ? undefined : target.checkDisplay,
    );
    const note = joinNotes(effect.note, insets === null ? KEYBOARD_UNCHECKED : null);
    return {
      data: {
        serial,
        tapped: point,
        ...(match ? { label: normalized, shotPoint: { x: match.shotX, y: match.shotY } } : {}),
        ...(inside(insets?.ime ?? null, point)
          ? { warning: 'The point is on the soft keyboard: the tap went to the keyboard, not the app' }
          : {}),
        ...effect,
        ...(note ? { note } : {}),
      },
    };
  },
});

export const swipeTool = defineTool({
  name: 'swipe',
  title: 'Swipe',
  description: `Drags from (x1, y1) to (x2, y2) over durationMs (default 300; a long duration at one point is a long press), in screenshot pixels like tap. To scroll a list down, swipe upwards. readBack compares screenshots from before and ${SCROLL_SETTLE_MS} ms after the gesture (so a fling can settle), like tap: screenChanged and changedShare (a list that scrolled, a map that moved). Device control.`,
  access: 'device',
  input: z.object({
    x1: z.number().min(0),
    y1: z.number().min(0),
    x2: z.number().min(0),
    y2: z.number().min(0),
    durationMs: z.number().int().min(50).max(5000).default(300).describe('Gesture length in ms (50-5000).'),
    ...coordinateSpace,
    readBack: readBackInput,
    serial: optionalSerial,
  }),
  annotations: INPUT,
  async run({ x1, y1, x2, y2, durationMs, width, height, readBack, serial: requested }, ctx) {
    const serial = targetSerial(ctx, requested);
    const [points, insets] = await Promise.all([
      toDevicePoints(ctx, serial, { width, height }, [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ]),
      readBack ? screenInsets(ctx, serial) : null,
    ]);
    const [from, to] = points;
    if (!from || !to) throw new ToolError('no points');
    const command = `swipe ${from.x} ${from.y} ${to.x} ${to.y} ${durationMs}`;
    const effect = await withReadBack(ctx, serial, readBack, insets, SCROLL_SETTLE_MS, command);
    return { data: { serial, from, to, durationMs, ...effect } };
  },
});

export const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * `input text` argument for the device shell: single-quoted, spaces as `%s` (input's own escape). There is no
 * escape for a literal `%s`, so type_text refuses text containing it.
 */
export function inputTextArgument(text: string): string {
  return `'${text.replaceAll(' ', '%s').replaceAll("'", "'\\''")}'`;
}

export const pressKeyTool = defineTool({
  name: 'press_key',
  title: 'Press a key',
  description: `Presses a navigation or editing key: ${Object.keys(AGENT_KEYCODES).join(', ')}. (Power, sleep and lock keys are not available.) Device control.`,
  access: 'device',
  input: z.object({
    key: z.enum(Object.keys(AGENT_KEYCODES) as [AgentKey, ...AgentKey[]]),
    serial: optionalSerial,
  }),
  annotations: INPUT,
  async run({ key, serial: requested }, ctx) {
    const serial = targetSerial(ctx, requested);
    await input(ctx, serial, `keyevent ${AGENT_KEYCODES[key]}`);
    return { data: { serial, pressed: key } };
  },
});

const COMPONENT = /^([A-Za-z][\w.]*)\/([\w.$]+)$/;

/** The launcher activity from `cmd package resolve-activity --brief` (its last line), if it is the package's. */
export function parseResolvedActivity(output: string, packageName: string): string | null {
  const line = output.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
  const match = COMPONENT.exec(line);
  return match?.[1] === packageName ? line : null;
}

export const launchAppTool = defineTool({
  name: 'launch_app',
  title: 'Launch an app',
  description:
    "Opens an app's launcher activity, like tapping its icon, and waits until it has drawn. cold: true force-stops it first (a cold start; its unsaved state is lost). Returns the activity and the launch time Android reports (TotalTime, ms). Device control.",
  access: 'device',
  input: z.object({
    packageName: packageInput,
    cold: z.boolean().default(false).describe('Force-stop the app first.'),
    serial: optionalSerial,
  }),
  annotations: INPUT,
  async run({ packageName, cold, serial: requested }, ctx) {
    const serial = targetSerial(ctx, requested);
    const options = { timeoutMs: INPUT_TIMEOUT_MS };
    const resolved = await adbShell(
      ctx.adb,
      serial,
      `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${packageName}`,
      options,
    );
    const activity = parseResolvedActivity(resolved, packageName);
    if (!activity) {
      throw new ToolError(`${packageName} has no launcher activity on ${serial} (is it installed?)`);
    }
    try {
      if (cold) await adbShell(ctx.adb, serial, `am force-stop ${packageName}`, options);
      const startedAt = ctx.now();
      // Quoted: an activity name may contain `$`.
      const started = await adbShell(ctx.adb, serial, `am start -W -n '${activity}'`, {
        timeoutMs: LAUNCH_TIMEOUT_MS,
      });
      const completedAt = ctx.now();
      const failure = /^(?:Error|Exception)[^\n]*/m.exec(started)?.[0];
      if (failure) throw new ToolError(`Could not start ${activity}: ${failure.slice(0, 200)}`);
      const parsed = parseAmStartOutput(started, packageName);
      const launchMs = parsed.totalTimeMs;
      if (isRecordedAmStart(parsed)) {
        ctx.sessions.recordAmStartLaunch(serial, packageName, {
          startedAt,
          ts: completedAt,
          activity: parsed.activity ?? activity,
          launchState: parsed.launchState,
          thisTimeMs: parsed.thisTimeMs,
          totalTimeMs: parsed.totalTimeMs,
          waitTimeMs: parsed.waitTimeMs,
          forcedCold: cold,
        });
      }
      return {
        data: {
          serial,
          packageName,
          activity,
          cold,
          launchMs,
          ...(parsed.launchState !== null ? { launchState: parsed.launchState } : {}),
          ...(parsed.thisTimeMs !== null ? { thisTimeMs: parsed.thisTimeMs } : {}),
          ...(parsed.waitTimeMs !== null ? { waitTimeMs: parsed.waitTimeMs } : {}),
        },
      };
    } finally {
      invalidateUi(ctx, serial);
    }
  },
});

export const stopAppTool = defineTool({
  name: 'stop_app',
  title: 'Stop an app',
  description:
    "Force-stops an app (`am force-stop`): its process is killed and its unsaved state is lost, unlike pressing HOME, which leaves it running in the background. Use it for a clean run, then launch_app. Doesn't start anything; stopping the app being profiled ends its SDK link until it is launched again. Fails if the package isn't installed. Device control.",
  access: 'device',
  input: z.object({ packageName: packageInput, serial: optionalSerial }),
  annotations: INPUT,
  async run({ packageName, serial: requested }, ctx) {
    const serial = targetSerial(ctx, requested);
    const options = { timeoutMs: INPUT_TIMEOUT_MS };
    // `am force-stop` succeeds for any name; `|| true` because pm path exits 1 for a package that isn't there.
    const path = await adbShell(ctx.adb, serial, `pm path ${packageName} || true`, options);
    if (!/^package:/m.test(path)) throw new ToolError(`${packageName} is not installed on ${serial}`);
    try {
      await adbShell(ctx.adb, serial, `am force-stop ${packageName}`, options);
      return { data: { serial, packageName, stopped: true } };
    } finally {
      invalidateUi(ctx, serial);
    }
  },
});

const avdInput = z
  .string()
  .refine(isValidAvdName, 'not an AVD name')
  .describe('AVD name from status, e.g. Pixel_9');

function emulatorView(ctx: AgentContext, avdName: string) {
  return ctx.emulators.getEmulators().find((emulator) => emulator.avdName === avdName) ?? null;
}

export const bootEmulatorTool = defineTool({
  name: 'boot_emulator',
  title: 'Boot an emulator',
  description:
    'Boots an AVD headless (host GPU), as the dashboard does; this server shuts it down again when it stops. quick loads the Quick Boot snapshot, cold boots from scratch. Returns at once: poll status until its state is running and its serial is listed as a ready device (a cold boot takes a minute or more). Device control.',
  access: 'device',
  input: z.object({ avdName: avdInput, mode: z.enum(['quick', 'cold']).default('quick') }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run({ avdName, mode }, ctx) {
    await ctx.emulators.boot(avdName, mode);
    invalidateUi(ctx);
    return { data: { emulator: emulatorView(ctx, avdName) } };
  },
});

export const shutdownEmulatorTool = defineTool({
  name: 'shutdown_emulator',
  title: 'Shut down an emulator',
  description:
    'Shuts down a running emulator (ending a profiling session and restoring modified device settings in one serialized operation before shutdown), saving its Quick Boot snapshot. Calling it again while it is shutting down (or once it is off) changes nothing; force: true kills an emulator stuck shutting down and also overrides failed device-settings cleanup (reporting any outstanding settings in deviceSettings). One this server did not boot (started from Android Studio or a terminal) needs confirm: true; ask the user before doing that. Device control.',
  access: 'device',
  input: z.object({
    avdName: avdInput,
    confirm: z.boolean().default(false).describe('Required for an emulator this server did not boot.'),
    force: z
      .boolean()
      .default(false)
      .describe(
        'Kill an emulator that is stuck shutting down, or proceed with shutdown even if restoring modified device settings fails.',
      ),
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  async run({ avdName, confirm, force }, ctx) {
    const current = emulatorView(ctx, avdName);
    const state = current?.state;
    // A repeated request would force-kill it in the emulator manager: only `force` does that here.
    if (state === 'off' || (state === 'shutting_down' && !force)) {
      return { data: { emulator: current, changed: false } };
    }
    const cleanup = force
      ? await ctx.emulators.shutdown(avdName, confirm, { force: true })
      : await ctx.emulators.shutdown(avdName, confirm);
    let deviceSettings:
      { restored: string[]; outstanding: string[]; errors?: string[]; note?: string } | undefined;
    if (
      cleanup &&
      typeof cleanup === 'object' &&
      'settings' in cleanup &&
      'outstanding' in cleanup &&
      'errors' in cleanup &&
      Array.isArray(cleanup.settings) &&
      Array.isArray(cleanup.outstanding) &&
      Array.isArray(cleanup.errors)
    ) {
      const note = 'note' in cleanup && typeof cleanup.note === 'string' ? cleanup.note : undefined;
      if (
        cleanup.settings.length > 0 ||
        cleanup.outstanding.length > 0 ||
        cleanup.errors.length > 0 ||
        note
      ) {
        deviceSettings = {
          restored: cleanup.settings.map(String),
          outstanding: cleanup.outstanding.map(String),
          ...(cleanup.errors.length > 0 ? { errors: cleanup.errors.map(String) } : {}),
          ...(note ? { note } : {}),
        };
      }
    }
    invalidateUi(ctx);
    return {
      data: {
        emulator: emulatorView(ctx, avdName),
        changed: true,
        ...(deviceSettings ? { deviceSettings } : {}),
      },
    };
  },
});
