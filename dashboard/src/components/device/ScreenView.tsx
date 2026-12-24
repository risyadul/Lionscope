import {
  Button,
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverTitle,
  buttonVariants,
} from '../../ui/primitives/index.ts';
import { MirrorTools, MirrorPin } from './DeviceColumn.tsx';
import { SlidersHorizontal } from 'lucide-react';
import { AnnotatedFrame, useAnnotations } from '../inspector/Annotations.tsx';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type {
  DeviceStreamPreset,
  DeviceTransport,
  ScreenErrorCode,
  ScreenFpsCap,
  ScreenNavButton,
  ScreenSize,
} from '@lionscope/protocol/wire';
import {
  DEFAULT_DEVICE_STREAM_PRESET,
  DEFAULT_SCREEN_SIZE,
  isValidDeviceStreamPreset,
  SCREEN_SIZES,
} from '@lionscope/protocol/wire';
import { useElementSize } from '../../hooks/useElementSize.ts';
import { useStoredState } from '../../hooks/useStoredState.ts';
import { pasteShortcut } from '../../lib/clipboard.ts';
import { parseStoredFpsCap } from '../../lib/fpsCap.ts';
import { LAYOUT_KEYS } from '../../lib/layoutPrefs.ts';
import { fitDeviceGlass, mirrorPoint, type FramePoint } from '../../lib/screenInput.ts';
import type { ScreenConnectionState, ScreenError } from '../../lib/screenSocket.ts';
import type { VideoError } from '../../lib/videoDecoder.ts';
import { Segmented } from '../ui/Segmented.tsx';
import { Select } from '../ui/Select.tsx';
import {
  BackIcon,
  CameraIcon,
  ClipboardIcon,
  HomeIcon,
  InspectIcon,
  PinIcon,
  PowerIcon,
  RecentsIcon,
  RotateLeftIcon,
  RotateRightIcon,
} from './icons.tsx';
import { InspectorOverlay } from '../inspector/InspectorOverlay.tsx';
import { useInspectorContext } from '../inspector/InspectorContext.tsx';
import { useLocationContext } from '../location/LocationContext.tsx';
import { LocationPanel } from '../location/LocationPanel.tsx';
import { ClipboardToast } from './ClipboardToast.tsx';
import { FpsCapPicker } from './FpsCapPicker.tsx';
import { useClipboardShare } from './useClipboardShare.ts';
import { useScreenInput } from './useScreenInput.ts';
import { useScreenStream, type ScreenStreamEvents } from './useScreenStream.ts';

/** Portrait phone until the first `screenInfo` says otherwise. */
const DEFAULT_ASPECT = 9 / 20;

function parseScreenSize(raw: string | null): ScreenSize {
  return SCREEN_SIZES.find((size) => String(size) === raw) ?? DEFAULT_SCREEN_SIZE;
}

/** A phone on Wi-Fi starts at the Wi-Fi preset: the USB default (60 fps, scrcpy's ~8 Mbps) lags on most networks. */
const DEFAULT_WIRELESS_STREAM_PRESET: DeviceStreamPreset = 'wifi';

function parseStreamPreset(raw: string | null): DeviceStreamPreset {
  return isValidDeviceStreamPreset(raw) ? raw : DEFAULT_DEVICE_STREAM_PRESET;
}

function parseWirelessStreamPreset(raw: string | null): DeviceStreamPreset {
  return isValidDeviceStreamPreset(raw) ? raw : DEFAULT_WIRELESS_STREAM_PRESET;
}

const STREAM_PRESET_OPTIONS: readonly { value: DeviceStreamPreset; label: string; title: string }[] = [
  { value: 'standard', label: 'Standard', title: 'Standard (60 fps, default bitrate — best for USB)' },
  { value: 'wifi', label: 'Wi-Fi', title: 'Wi-Fi (30 fps, 2 Mbps — lower latency over Wi-Fi)' },
  { value: 'low', label: 'Low', title: 'Low (15 fps, 1 Mbps — saves bandwidth on weak Wi-Fi)' },
];

const SIZE_OPTIONS = SCREEN_SIZES.map((size) => ({ value: size, label: size + 'p', title: `${size} px` }));

/** How long the frame rate cap's note (a custom cap rounded or clamped) stays. */
const FPS_NOTE_MS = 5000;

const NAV_BUTTONS: readonly { button: ScreenNavButton; label: string; icon: ReactNode }[] = [
  { button: 'back', label: 'Back', icon: <BackIcon /> },
  { button: 'home', label: 'Home', icon: <HomeIcon /> },
  { button: 'recents', label: 'Recents', icon: <RecentsIcon /> },
];

type ToolButtonProps = {
  label: string;
  icon: ReactNode;
  disabled: boolean;
  onClick: () => void;
  /** A toggle: rendered with `aria-pressed`. */
  isPressed?: boolean;
  /** Tooltip, when it should say more than the label. */
  title?: string;
  className?: string;
};

export function ToolButton({ label, icon, disabled, onClick, isPressed, title, className }: ToolButtonProps) {
  return (
    <Button
      shape="pill"
      size="icon"
      variant="secondary"
      type="button"
      className={`device-tool${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-pressed={isPressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </Button>
  );
}

const ERROR_TEXT: Record<ScreenErrorCode, string> = {
  not_emulator:
    'This device can’t be mirrored: adb doesn’t list it as ready (offline, unauthorized or gone).',
  mirror_failed: 'Couldn’t start mirroring on the device.',
  input_denied: 'The device refuses input.',
  unavailable:
    'This emulator has no usable gRPC endpoint. Update the Android Emulator, or boot the AVD from Lionscope.',
  auth: 'The emulator rejected Lionscope’s gRPC token. Restart the emulator and try again.',
  ended: 'The screen stream ended',
  busy: 'Too many screens are streaming',
};

function errorText(error: ScreenError): string {
  // The server's own reason (scrcpy's or Wi-Fi drop detail, sanitised) says more than a generic line.
  if (error.code === 'mirror_failed' && error.message !== '') {
    return `Couldn’t start mirroring: ${error.message}`;
  }
  if (error.code === 'ended' && error.message !== '') {
    return error.message;
  }
  return ERROR_TEXT[error.code];
}

function statusText(
  state: ScreenConnectionState,
  videoError: VideoError | null,
  isWireless: boolean,
): string | null {
  if (videoError !== null) return videoError.message;
  if (state.status === 'live') return null;
  if (state.status === 'failed') {
    const base = state.error ? errorText(state.error) : 'The screen stream failed.';
    return isWireless ? `${base} Check that the phone is awake and on the same Wi-Fi network.` : base;
  }
  if (state.status === 'reconnecting') {
    const attemptNote = state.attempt > 0 ? ` (attempt ${state.attempt})` : '';
    const reason = state.error
      ? errorText(state.error)
      : isWireless
        ? 'Wi-Fi stream dropped'
        : 'The stream dropped';
    return `${reason} — reconnecting${attemptNote}…`;
  }
  return isWireless ? 'Connecting over Wi-Fi…' : 'Connecting to the screen…';
}

/** Mirroring works but injection is refused (Xiaomi / HyperOS needs an extra developer option). */
function InputDeniedBanner({
  label,
  message,
  onDismiss,
}: {
  label: string;
  /** The server's reason; null while input works. */
  message: string | null;
  onDismiss: () => void;
}) {
  // The alert region stays mounted so screen readers announce it the moment it fills.
  return (
    <div className="device-alert-region" role="alert">
      {message !== null && (
        <div className="device-input-denied">
          <p>
            <strong>{label} refuses input.</strong> Mirroring works, but taps, keys and paste are ignored. On
            Xiaomi / HyperOS, turn on Developer options → “USB debugging (Security settings)”, then reconnect
            the device.
            {message !== '' && <span className="device-input-denied-detail mono">{message}</span>}
          </p>
          <Button
            variant="secondary"
            size="sm"
            shape="pill"
            type="button"
            className="device-input-denied-dismiss"
            onClick={onDismiss}
          >
            Dismiss
          </Button>
        </div>
      )}
    </div>
  );
}

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function PinchHint({ point }: { point: FramePoint }) {
  const mirror = mirrorPoint(point);
  return (
    <div className="pinch-hint" aria-hidden="true">
      <span className="pinch-centre" />
      <span className="pinch-dot" style={{ left: percent(point.x), top: percent(point.y) }} />
      <span
        className="pinch-dot pinch-dot--mirror"
        style={{ left: percent(mirror.x), top: percent(mirror.y) }}
      />
    </div>
  );
}

/** What is mirrored: an emulator (PNG over gRPC) or a physical device (H.264 from scrcpy). */
export type ScreenTargetKind = 'emulator' | 'device';

type Props = {
  serial: string;
  /** Screenshot file name prefix. */
  name: string;
  label: string;
  kind: ScreenTargetKind;
  /** Device transport (`usb` / `wireless` / `emulator`), used for Wi-Fi reconnect feedback. */
  transport?: DeviceTransport;
  /** Stream only while the panel is on screen and the tab is visible. */
  isVisible: boolean;
  /** At the far end of the toolbar, apart from the device keys (Shut down for an emulator). */
  endTool?: ReactNode;
};

/** The live emulator or device screen in a device frame, with its controls. */
export function ScreenView({ serial, name, label, kind, transport, isVisible, endTool }: Props) {
  const [size, setSize] = useStoredState<ScreenSize>(LAYOUT_KEYS.screenSize, parseScreenSize);
  const [fpsCap, setFpsCap] = useStoredState<ScreenFpsCap>(LAYOUT_KEYS.screenFpsCap, parseStoredFpsCap);
  // USB and Wi-Fi each remember their own preset, so a choice made for one never slows down the other.
  const [usbPreset, setUsbPreset] = useStoredState<DeviceStreamPreset>(
    LAYOUT_KEYS.screenPreset,
    parseStreamPreset,
  );
  const [wirelessPreset, setWirelessPreset] = useStoredState<DeviceStreamPreset>(
    LAYOUT_KEYS.screenPresetWireless,
    parseWirelessStreamPreset,
  );
  const isWireless = transport === 'wireless';
  const preset = isWireless ? wirelessPreset : usbPreset;
  const setPreset = isWireless ? setWirelessPreset : setUsbPreset;
  const [fpsNote, setFpsNote] = useState<string | null>(null);
  useEffect(() => {
    if (fpsNote === null) return;
    const timer = setTimeout(() => setFpsNote(null), FPS_NOTE_MS);
    return () => clearTimeout(timer);
  }, [fpsNote]);
  // Destructured: the stream object carries the canvas ref, which render must not read through.
  const streamEvents = useRef<ScreenStreamEvents>({});
  const { state, info, fps, canvasRef, send, retry, videoError, inputDenied, dismissInputDenied } =
    useScreenStream({
      serial,
      name,
      size,
      fpsCap: kind === 'emulator' ? fpsCap : undefined,
      preset: kind === 'device' ? preset : undefined,
      isEnabled: isVisible,
      events: streamEvents,
    });
  const isLive = state.status === 'live';
  const { handlers, pinchHint, pasteNote } = useScreenInput(canvasRef, send, isLive);
  const clipboard = useClipboardShare(send, isLive);
  const { pushFromDesktop, onSocketOpen, onRemoteClipboard } = clipboard;

  useEffect(() => {
    streamEvents.current = { onOpen: onSocketOpen, onClipboard: onRemoteClipboard };
  }, [onSocketOpen, onRemoteClipboard]);
  const inspector = useInspectorContext();
  const annotations = useAnnotations();
  const bindMirror = annotations?.bindMirror;
  const annotated = annotations?.frame;
  useEffect(() => {
    if (!bindMirror || !isLive || inputDenied) return;
    return bindMirror({ serial, send });
  }, [bindMirror, serial, send, isLive, inputDenied, info]);
  const locations = useLocationContext();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isLocationOpen, setLocationOpen] = useState(false);
  const locationId = useId();
  const closeLocation = () => {
    setLocationOpen(false);
    // Closed from inside the panel (Esc, ×): focus goes back to its button rather than to the page.
    document.getElementById(`${locationId}-settings`)?.focus();
  };
  const isLocationSet = locations?.locations?.some((location) => location.serial === serial) ?? false;
  const frozen = inspector !== null && inspector.isActive ? inspector.snapshot : null;
  const stageRef = useRef<HTMLDivElement>(null);
  const stage = useElementSize(stageRef);
  const hintId = useId();

  const streamAspect = info && info.frameHeight > 0 ? info.frameWidth / info.frameHeight : DEFAULT_ASPECT;
  // The frozen screenshot has its own size and rotation.
  const aspect = annotated
    ? annotated.width / annotated.height
    : frozen !== null && frozen.display.height > 0
      ? frozen.display.width / frozen.display.height
      : streamAspect;
  const glass = fitDeviceGlass(stage.width, stage.height, aspect);
  const orientation = aspect > 1 ? 'landscape' : 'portrait';
  const status = statusText(state, videoError, isWireless);
  const presetInfo = STREAM_PRESET_OPTIONS.find((option) => option.value === preset);
  // Many apps lock their orientation; a device only rotates when the foreground app allows it.
  const rotateNote = kind === 'device' ? ' (best effort on a device)' : '';

  return (
    <div className="screen-view">
      <MirrorTools>
        {inspector !== null && (
          <ToolButton
            label="Inspect"
            title="Inspect the layout: freezes the screen so you can pick a view (Esc exits)"
            icon={<InspectIcon />}
            disabled={!inspector.canInspect}
            isPressed={inspector.isActive}
            className="device-inspect"
            onClick={inspector.toggle}
          />
        )}

        <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
          <PopoverTrigger
            id={locationId + '-settings'}
            aria-label="Mirror settings"
            aria-controls={isLocationOpen ? locationId + '-panel' : undefined}
            className={buttonVariants({ variant: 'ghost', size: 'icon' })}
          >
            <SlidersHorizontal />
          </PopoverTrigger>
          <PopoverContent
            finalFocus={!isLocationOpen}
            align="end"
            className="max-h-[var(--available-height)] overflow-auto rounded-xl bg-panel p-4"
          >
            <PopoverTitle>Mirror settings</PopoverTitle>
            <div
              className="device-toolbar flex flex-wrap items-center gap-2"
              role="group"
              aria-label={label + ' controls'}
            >
              <ToolButton
                label="Rotate left"
                title={`Rotate left${rotateNote}`}
                icon={<RotateLeftIcon />}
                disabled={!isLive}
                onClick={() => send({ type: 'rotate', direction: 'left' })}
              />
              <ToolButton
                label="Share clipboard"
                title={`Share clipboard with the ${kind}`}
                icon={<ClipboardIcon />}
                disabled={false}
                isPressed={clipboard.isEnabled}
                onClick={() => clipboard.setEnabled(!clipboard.isEnabled)}
              />
              {locations !== null && (
                <ToolButton
                  label="Location"
                  title={
                    isLocationSet
                      ? `Location changed by Lionscope: open to move or reset it`
                      : `Change the ${kind}’s location`
                  }
                  icon={<PinIcon />}
                  disabled={false}
                  className={`device-location${isLocationSet ? ' is-set' : ''}`}
                  onClick={() => {
                    setSettingsOpen(false);
                    setLocationOpen(true);
                  }}
                />
              )}
              <ToolButton
                label="Screenshot"
                icon={<CameraIcon />}
                disabled={!isLive}
                onClick={() => send({ type: 'screenshot' })}
              />
              <Segmented
                className="device-size"
                label="Frame size (short edge, px)"
                options={SIZE_OPTIONS}
                value={size}
                onChange={setSize}
                ignoreRepeat
              />
              {kind === 'emulator' && (
                <FpsCapPicker value={fpsCap} onChange={setFpsCap} onNote={setFpsNote} />
              )}
              {kind === 'device' && (
                <span className="device-fps-cap device-stream-preset">
                  <Select
                    aria-label="Stream quality preset"
                    title={presetInfo?.title ?? 'Stream quality preset'}
                    value={preset}
                    onChange={(event) => {
                      if (isValidDeviceStreamPreset(event.target.value)) setPreset(event.target.value);
                    }}
                  >
                    {STREAM_PRESET_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </span>
              )}

              {endTool}
            </div>
            <MirrorPin />
          </PopoverContent>
        </Popover>
      </MirrorTools>

      {locations !== null && isLocationOpen && (
        <div className="loc-anchor">
          <LocationPanel
            id={`${locationId}-panel`}
            serial={serial}
            label={label}
            kind={kind}
            controller={locations}
            onClose={closeLocation}
          />
        </div>
      )}

      <div ref={stageRef} className="device-stage">
        <div className="device-bezel" data-orientation={orientation} data-status={state.status}>
          <div
            className="device-glass"
            style={glass.width > 0 ? { width: `${glass.width}px`, height: `${glass.height}px` } : undefined}
          >
            <canvas
              ref={canvasRef}
              className="device-canvas"
              tabIndex={frozen !== null || inspector?.isActive ? -1 : 0}
              inert={inspector?.isActive || undefined}
              role="application"
              aria-roledescription="device screen"
              aria-label={`${label} screen`}
              aria-describedby={hintId}
              {...handlers}
              onPointerDown={(event) => {
                handlers.onPointerDown(event);
                pushFromDesktop();
              }}
              onFocus={pushFromDesktop}
            />
            {annotated && <AnnotatedFrame frame={annotated} />}
            {!annotated && inspector?.isActive && frozen !== null && (
              <InspectorOverlay controller={inspector} snapshot={frozen} label={label} />
            )}
            {!annotated && inspector?.isActive && frozen === null && (
              <div
                className="device-glass-status"
                data-tone={inspector.failure === null ? 'capturing' : 'failed'}
                role="status"
              >
                {inspector.failure === null ? (
                  <>
                    <span className="banner-spinner" aria-hidden="true" />
                    <span>Capturing the screen…</span>
                  </>
                ) : (
                  <>
                    <span>{inspector.failure}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      shape="pill"
                      type="button"
                      className="device-retry"
                      onClick={inspector.refresh}
                    >
                      Try again
                    </Button>
                  </>
                )}
              </div>
            )}
            {!inspector?.isActive && status !== null && (
              <div className="device-glass-status" data-tone={state.status} role="status">
                {state.status !== 'failed' && <span className="banner-spinner" aria-hidden="true" />}
                <span>{status}</span>
                {state.status === 'reconnecting' && isWireless && (
                  <Button
                    variant="secondary"
                    size="sm"
                    shape="pill"
                    type="button"
                    className="device-retry"
                    onClick={retry}
                  >
                    Reconnect now
                  </Button>
                )}
                {state.status === 'failed' && (videoError === null || videoError.canRetry) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    shape="pill"
                    type="button"
                    className="device-retry"
                    onClick={retry}
                  >
                    Try again
                  </Button>
                )}
              </div>
            )}
            {pinchHint && <PinchHint point={pinchHint} />}
          </div>
        </div>
      </div>

      <InputDeniedBanner label={label} message={inputDenied} onDismiss={dismissInputDenied} />
      <div
        className="device-nav flex shrink-0 flex-wrap items-center justify-evenly gap-1 px-2"
        role="group"
        aria-label="Navigation buttons"
      >
        {NAV_BUTTONS.map(({ button, label: name, icon }) => (
          <ToolButton
            key={button}
            label={name}
            icon={icon}
            disabled={!isLive}
            onClick={() => send({ type: 'nav', button })}
          />
        ))}
        <ToolButton
          label="Power"
          title="Power button (screen on/off)"
          icon={<PowerIcon />}
          disabled={!isLive}
          onClick={() => send({ type: 'nav', button: 'power' })}
        />
        <ToolButton
          label="Rotate right"
          title={`Rotate right${rotateNote}`}
          icon={<RotateRightIcon />}
          disabled={!isLive}
          onClick={() => send({ type: 'rotate', direction: 'right' })}
        />
      </div>
      <div className="mirror-status mx-4 mt-3 flex items-center justify-between gap-2 border-t border-divider py-3 text-xs text-ink-muted">
        <span className="flex items-center gap-2">
          {isLive && !annotated && !inspector?.isActive && <span className="size-2 rounded-full bg-ok" />}
          {annotated || inspector?.isActive ? 'Frozen' : isLive ? 'Streaming' : 'Stream paused'} · {size}p
        </span>
        <span className="device-fps mono" title="Frames per second" data-live={isLive || undefined}>
          {isLive ? fps : '–'}
          <span className="device-fps-unit"> fps</span>
        </span>
      </div>
      <p id={hintId} className="device-hint sr-only">
        {annotated ? (
          'Frozen · select a label to inspect coordinates'
        ) : inspector?.isActive ? (
          <>
            Frozen · hover to highlight · click to select, again for the view below · <kbd>Esc</kbd> exits
          </>
        ) : (
          <>
            Click to interact · <kbd>Esc</kbd> = Back · <kbd>Alt</kbd>+drag = pinch
          </>
        )}
        {!inspector?.isActive && clipboard.isPasteOnly && (
          <>
            {' · '}
            Press <kbd>{pasteShortcut()}</kbd> on the screen to send your clipboard
          </>
        )}
      </p>
      <p className="device-paste-note" role="status">
        {pasteNote}
      </p>
      {kind === 'emulator' && (
        <p className="device-fps-note" role="status">
          {fpsNote}
        </p>
      )}
      <ClipboardToast toast={clipboard.toast} noun={kind} onCopy={clipboard.copyManually} />
    </div>
  );
}
