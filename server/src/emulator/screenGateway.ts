import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';
import {
  DEFAULT_DEVICE_STREAM_PRESET,
  DEFAULT_SCREEN_CODEC_MODE,
  DEFAULT_SCREEN_FPS_CAP,
  DEFAULT_SCREEN_SIZE,
  isValidDeviceStreamPreset,
  isValidScreenCodecMode,
  isValidScreenFpsCap,
  isValidSerial,
  isWirelessSerial,
  MAX_SCREEN_SOCKET_FRAME_BYTES,
  MAX_SCREEN_INPUT_PER_SECOND,
  parseScreenClientMessage,
  SCREEN_SIZES,
  SCREEN_WS_PATH,
} from '@lionscope/protocol';
import type {
  DeviceInfo,
  DeviceStreamPreset,
  ScreenClientMessage,
  ScreenCodecMode,
  ScreenErrorCode,
  ScreenFpsCap,
  ScreenServerMessage,
  ScreenSize,
} from '@lionscope/protocol';
import type { Adb } from '../adb/adb.ts';
import { isAllowedHost, isAllowedOrigin, PING_INTERVAL_MS, rejectUpgrade } from '../http/wsGateway.ts';
import { errorMessage, log } from '../log.ts';
import { TokenBucket } from '../net/tokenBucket.ts';
import type { EmulatorClientFactory } from './emulatorClient.ts';
import type { HostH264EncoderInfo, HostVideoEncoderFactory } from './hostVideoEncoder.ts';
import { DeviceScreenSession } from '../scrcpy/deviceScreenSession.ts';
import { resolveScrcpyJar } from '../scrcpy/scrcpyServer.ts';
import type { EmulatorManager, MirrorTarget } from './emulatorManager.ts';
import { ENDED_MESSAGE, ScreenSession } from './screenSession.ts';

/** Concurrent screen sockets (each one a PNG stream from an emulator or an H.264 stream from a device). */
export const MAX_SCREEN_SOCKETS = 4;
/**
 * Input over MAX_SCREEN_INPUT_PER_SECOND is dropped; a client this many times over it (invalid messages count
 * too) is disconnected.
 */
export const SCREEN_ABUSE_FACTOR = 3;
/** `rotate` and `setSize` per second (each restarts the screen stream). */
export const SCREEN_CONTROLS_PER_SECOND = 2;
/** `clipboardSync`, `clipboard` and `paste` per second. */
export const SCREEN_CLIPBOARD_PER_SECOND = 5;
export const SCREEN_INPUT_FAILED_MESSAGE = 'The screen stream stopped after an internal error';
/** `keyFrame` requests per second (each restarts a physical device's capture). */
export const SCREEN_KEY_FRAMES_PER_SECOND = 3;

/** Physical devices, mirrored through scrcpy-server. */
export interface DeviceMirroringOptions {
  adb: Adb;
  /** The last adb device listing. */
  devices: () => readonly DeviceInfo[];
  /** Defaults to the vendored scrcpy-server (resolveScrcpyJar). */
  jarPath?: string;
}

export interface EmulatorVideoOptions {
  probe?: () => Promise<HostH264EncoderInfo | null>;
  createFactory?: (info: HostH264EncoderInfo) => HostVideoEncoderFactory;
}

export interface ScreenGatewayOptions {
  server: Server;
  emulators: Pick<EmulatorManager, 'mirrorTarget' | 'onChange'>;
  /** null: no usable proto, every emulator socket gets `unavailable`. */
  createClient: EmulatorClientFactory | null;
  /** Omitted: physical devices are refused (`not_emulator`). */
  devices?: DeviceMirroringOptions;
  /** Optional host-side H.264 encoder overrides for emulator mirroring. */
  emulatorVideo?: EmulatorVideoOptions;
  /** The same allowlist as the main socket. */
  allowedOrigins: () => ReadonlySet<string>;
  pingIntervalMs?: number;
}

export interface MirrorTouchPoint {
  /** Normalized frame coordinates in [0, 1]. */
  x: number;
  y: number;
}

export interface MirrorMultiTouchHandle {
  readonly backend: 'scrcpy' | 'emulator';
  readonly frameSize: { width: number; height: number };
  /** Presses pointer `slot` (0 or 1). Returns true only when accepted & delivered. */
  down(slot: 0 | 1, point: MirrorTouchPoint): boolean;
  /** Moves currently-down gesture pointers. Reports whether all events were delivered and how many succeeded. */
  move(points: readonly { slot: 0 | 1; point: MirrorTouchPoint }[]): { ok: boolean; sent: number };
  /** Lifts every pointer of this gesture that was accepted down. Reports whether every lift succeeded and count sent. */
  up(): { ok: boolean; sent: number };
  /** Releases exclusive multi-touch ownership on the mirror session. */
  release(): void;
}

export interface MirrorTouchChannel {
  readonly backend: 'scrcpy' | 'emulator';
  readonly frameSize: { width: number; height: number };
  beginMultiTouch(): MirrorMultiTouchHandle | null;
}

export interface MirrorTouchParticipant {
  readonly serial: string;
  readonly isClosed: boolean;
  hasActiveFingers(): boolean;
  flushPendingLifts(): boolean;
}

/**
 * Coordinates multi-touch gesture ownership per device serial across ALL dashboard mirror sockets targeting
 * that device. Ensures an agent gesture cannot start while any socket holds a browser finger down, and blocks
 * browser touch/wheel input on every socket mirroring that serial while an agent gesture is active.
 */
export class MirrorTouchCoordinator {
  private readonly participants = new Map<string, Set<MirrorTouchParticipant>>();
  private readonly activeGestures = new Set<string>();

  register(participant: MirrorTouchParticipant): () => void {
    let set = this.participants.get(participant.serial);
    if (!set) {
      set = new Set();
      this.participants.set(participant.serial, set);
    }
    set.add(participant);
    return () => {
      const current = this.participants.get(participant.serial);
      if (!current) return;
      current.delete(participant);
      if (current.size === 0) this.participants.delete(participant.serial);
    };
  }

  isAgentGestureActive(serial: string): boolean {
    return this.activeGestures.has(serial);
  }

  hasAnyActiveFingers(serial: string): boolean {
    const set = this.participants.get(serial);
    if (!set) return false;
    for (const participant of set) {
      if (!participant.isClosed && participant.hasActiveFingers()) return true;
    }
    return false;
  }

  acquire(serial: string): (() => void) | null {
    if (this.activeGestures.has(serial)) return null;
    const set = this.participants.get(serial);
    if (set) {
      for (const participant of set) {
        if (!participant.isClosed) participant.flushPendingLifts();
      }
    }
    if (this.hasAnyActiveFingers(serial)) return null;
    this.activeGestures.add(serial);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeGestures.delete(serial);
    };
  }
}

export interface ScreenGateway {
  /** Active multi-touch mirror channel for a mirrored physical device (scrcpy) or emulator (gRPC), else null. */
  getMirrorTouch(serial: string): MirrorTouchChannel | null;
  close(): Promise<void>;
}

/** What the gateway needs of a screen session, emulator (ScreenSession) or device (DeviceScreenSession). */
interface MirrorSession {
  readonly serial: string;
  readonly isClosed: boolean;
  start(): Promise<void>;
  handle(message: ScreenClientMessage): void;
  fail(code: ScreenErrorCode, message: string): void;
  close(): void | Promise<void>;
}

interface ScreenSocketState {
  session: MirrorSession;
  /** Emulator screens end when the emulator stops; device screens end with their scrcpy streams. */
  isEmulator: boolean;
  alive: boolean;
}

/** adb serials of emulators: never mirrored through scrcpy, even before the emulator manager knows them. */
const EMULATOR_SERIAL = /^emulator-\d+$/;

export function isEmulatorSerial(serial: string): boolean {
  return EMULATOR_SERIAL.test(serial);
}

export type ScreenBackend<D> =
  | { kind: 'emulator'; target: Extract<MirrorTarget, { ok: true }> }
  | { kind: 'device'; mirroring: D }
  | { kind: 'refused'; code: ScreenErrorCode; message: string };

/**
 * An emulator with a gRPC endpoint is mirrored over gRPC; any other adb device in the `device` state through
 * scrcpy (when `devices` is given). Everything else is refused: emulators keep their own reasons, other serials
 * get `not_emulator` (not connected, offline, unauthorized).
 */
export function chooseScreenBackend<D extends Pick<DeviceMirroringOptions, 'devices'>>(
  serial: string,
  target: MirrorTarget,
  mirroring: D | undefined,
): ScreenBackend<D> {
  if (target.ok) return { kind: 'emulator', target };
  if (isEmulatorSerial(serial) || target.code !== 'not_emulator' || !mirroring) {
    return { kind: 'refused', code: target.code, message: target.message };
  }
  const device = mirroring.devices().find((candidate) => candidate.serial === serial);
  if (!device) return { kind: 'refused', code: 'not_emulator', message: `${serial} is not connected` };
  if (device.state !== 'device') {
    return { kind: 'refused', code: 'not_emulator', message: `${serial} is ${device.state}` };
  }
  return { kind: 'device', mirroring };
}

function sizeOf(raw: string | null): ScreenSize | null {
  if (raw === null) return DEFAULT_SCREEN_SIZE;
  return SCREEN_SIZES.find((size) => String(size) === raw) ?? null;
}

/** `fps` absent: the default cap. Otherwise a plain decimal whole number in range, or null (refused, not clamped). */
function fpsCapOf(raw: string | null): ScreenFpsCap | null {
  if (raw === null) return DEFAULT_SCREEN_FPS_CAP;
  if (!/^[1-9][0-9]?$/.test(raw)) return null;
  const fps = Number(raw);
  return isValidScreenFpsCap(fps) ? fps : null;
}

function codecModeOf(raw: string | null): ScreenCodecMode | null {
  if (raw === null) return DEFAULT_SCREEN_CODEC_MODE;
  return isValidScreenCodecMode(raw) ? raw : null;
}

function presetOf(raw: string | null): DeviceStreamPreset | null {
  if (raw === null) return DEFAULT_DEVICE_STREAM_PRESET;
  return isValidDeviceStreamPreset(raw) ? raw : null;
}

function sendError(
  ws: WebSocket,
  code: Extract<ScreenServerMessage, { type: 'screenError' }>['code'],
  message: string,
): void {
  ws.send(JSON.stringify({ type: 'screenError', code, message } satisfies ScreenServerMessage));
  ws.close(1000, code);
}

/**
 * `/ws/screen?serial=…&size=…&fps=…&codec=…`: mirrors one running emulator or physical device per socket (`fps`,
 * a whole number 5–60, caps an emulator's frame rate; `codec` selects `'auto' | 'png' | 'h264'` for emulators;
 * physical devices ignore both). An unknown size, fps, or codec is refused with 400; an invalid `setFpsCap` on a
 * live socket is ignored.
 */
export function createScreenGateway(options: ScreenGatewayOptions): ScreenGateway {
  const { server, emulators } = options;
  const jarPath = options.devices?.jarPath ?? resolveScrcpyJar();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_SCREEN_SOCKET_FRAME_BYTES });
  const sockets = new Map<WebSocket, ScreenSocketState>();
  const closingSessions = new Set<Promise<void>>();
  const touchCoordinator = new MirrorTouchCoordinator();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return; // The main gateway answers malformed requests.
    }
    if (url.pathname !== SCREEN_WS_PATH) return;
    if (!isAllowedHost(req.headers.host) || !isAllowedOrigin(req.headers.origin, options.allowedOrigins())) {
      log.warn(
        `Rejected screen socket upgrade (host=${req.headers.host ?? '-'}, origin=${req.headers.origin ?? '-'})`,
      );
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    const size = sizeOf(url.searchParams.get('size'));
    const fpsCap = fpsCapOf(url.searchParams.get('fps'));
    const codecMode = codecModeOf(url.searchParams.get('codec'));
    const preset = presetOf(url.searchParams.get('preset'));
    if (size === null || fpsCap === null || codecMode === null || preset === null)
      return rejectUpgrade(socket, 400, 'Bad Request');
    const serial = url.searchParams.get('serial') ?? '';
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, serial, size, fpsCap, codecMode, preset));
  });

  const onConnection = (
    ws: WebSocket,
    serial: string,
    size: ScreenSize,
    fpsCap: ScreenFpsCap,
    codecMode: ScreenCodecMode,
    preset: DeviceStreamPreset,
  ): void => {
    ws.on('error', (error) => log.warn('Screen socket error:', error.message));
    if (sockets.size >= MAX_SCREEN_SOCKETS) {
      return sendError(ws, 'busy', `At most ${MAX_SCREEN_SOCKETS} screens can be mirrored at once`);
    }
    if (!isValidSerial(serial)) return sendError(ws, 'not_emulator', 'invalid adb serial');
    const backend = chooseScreenBackend(serial, emulators.mirrorTarget(serial), options.devices);
    if (backend.kind === 'refused') return sendError(ws, backend.code, backend.message);
    let session: MirrorSession;
    if (backend.kind === 'emulator') {
      if (!options.createClient) return sendError(ws, 'unavailable', 'Emulator mirroring is not available');
      session = new ScreenSession(ws, options.createClient(backend.target.endpoint), serial, size, fpsCap, {
        codecMode,
        probeVideoEncoder: options.emulatorVideo?.probe,
        createVideoEncoder: options.emulatorVideo?.createFactory,
        touchCoordinator,
      });
    } else {
      const { adb, devices } = backend.mirroring;
      const device = devices().find((candidate) => candidate.serial === serial);
      const isWireless = device?.transport === 'wireless' || isWirelessSerial(serial);
      session = new DeviceScreenSession({
        socket: ws,
        adb,
        serial,
        size,
        preset,
        isWireless,
        jarPath,
        touchCoordinator,
      });
    }
    const state: ScreenSocketState = { session, alive: true, isEmulator: backend.kind === 'emulator' };
    sockets.set(ws, state);
    const input = new TokenBucket(MAX_SCREEN_INPUT_PER_SECOND, MAX_SCREEN_INPUT_PER_SECOND);
    const abuse = new TokenBucket(
      MAX_SCREEN_INPUT_PER_SECOND * SCREEN_ABUSE_FACTOR,
      MAX_SCREEN_INPUT_PER_SECOND * SCREEN_ABUSE_FACTOR,
    );
    const controls = new TokenBucket(SCREEN_CONTROLS_PER_SECOND, SCREEN_CONTROLS_PER_SECOND);
    const clipboard = new TokenBucket(SCREEN_CLIPBOARD_PER_SECOND, SCREEN_CLIPBOARD_PER_SECOND);
    const keyFrames = new TokenBucket(SCREEN_KEY_FRAMES_PER_SECOND, SCREEN_KEY_FRAMES_PER_SECOND);
    let invalidReported = false;
    ws.on('close', () => {
      sockets.delete(ws);
      const pending = Promise.resolve(session.close()).finally(() => {
        closingSessions.delete(pending);
      });
      closingSessions.add(pending);
    });
    ws.on('pong', () => {
      state.alive = true;
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!abuse.take()) {
        log.warn('Closing a screen socket that exceeded the input rate limit');
        ws.close(1008, 'rate limit exceeded');
        return;
      }
      const parsed = isBinary ? null : parseScreenClientMessage(String(data));
      if (!parsed?.ok) {
        if (!invalidReported) log.warn(`Ignoring invalid screen input: ${parsed?.error ?? 'binary message'}`);
        invalidReported = true;
        return;
      }
      const { type } = parsed.value;
      // Rotation and size changes restart the stream, clipboard messages carry up to 32 KB: each kind has its
      // own, slower budget.
      const bucket =
        type === 'rotate' || type === 'setSize' || type === 'setPreset'
          ? controls
          : type === 'clipboard' || type === 'paste' || type === 'clipboardSync'
            ? clipboard
            : type === 'keyFrame'
              ? keyFrames
              : input;
      if (!bucket.take()) return;
      // One bad message must never take the server down: the socket fails instead.
      try {
        session.handle(parsed.value);
      } catch (error) {
        log.warn(`Screen input for ${serial} failed: ${errorMessage(error)}`);
        session.fail('ended', SCREEN_INPUT_FAILED_MESSAGE);
      }
    });
    session.start().catch((error: unknown) => log.warn(`Screen of ${serial} failed: ${errorMessage(error)}`));
  };

  // A screen whose emulator stopped (or lost its endpoint) ends even if its stream never noticed.
  const unsubscribe = emulators.onChange(() => {
    for (const { session, isEmulator } of sockets.values()) {
      if (isEmulator && !session.isClosed && !emulators.mirrorTarget(session.serial).ok)
        session.fail('ended', ENDED_MESSAGE);
    }
  });

  const pingTimer = setInterval(() => {
    for (const [ws, state] of sockets) {
      if (!state.alive) {
        ws.terminate();
        continue;
      }
      state.alive = false;
      ws.ping();
    }
  }, options.pingIntervalMs ?? PING_INTERVAL_MS);
  pingTimer.unref();

  return {
    getMirrorTouch(serial: string): MirrorTouchChannel | null {
      for (const state of sockets.values()) {
        if (state.session.serial !== serial || state.session.isClosed) continue;
        if (state.session instanceof DeviceScreenSession && state.session.canInjectControl()) {
          const session = state.session;
          const frameSize = session.videoSize;
          if (!frameSize) continue;
          return {
            backend: 'scrcpy',
            frameSize,
            beginMultiTouch: () => session.beginMultiTouch(),
          };
        }
        if (state.session instanceof ScreenSession && state.session.canInjectTouch()) {
          const session = state.session;
          const frameSize = session.currentFrameSize;
          if (!frameSize) continue;
          return {
            backend: 'emulator',
            frameSize,
            beginMultiTouch: () => session.beginMultiTouch(),
          };
        }
      }
      return null;
    },
    async close() {
      clearInterval(pingTimer);
      unsubscribe();
      const closing: (void | Promise<void>)[] = [];
      for (const [ws, state] of sockets) {
        closing.push(state.session.close());
        ws.terminate();
      }
      // Device screens resolve once their scrcpy server is gone from the device, and emulator H.264 encoders wait
      // for process shutdown.
      await Promise.all([...closing, ...closingSessions]);
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
