import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AndroidCliStatusView, ScreenClientMessage } from '@lionscope/protocol/wire';
import { Button, Input } from '../../ui/primitives/index.ts';
import { CliPopover } from '../topbar/Commands.tsx';
import { CopyButton } from '../stalls/CopyButton.tsx';

interface Point {
  deviceX: number;
  deviceY: number;
  shotX: number;
  shotY: number;
}
interface Frame {
  src: string;
  width: number;
  height: number;
  deviceWidth: number;
  deviceHeight: number;
  annotated: boolean;
  points: Record<string, Point>;
  selected: string | null;
}
interface Mirror {
  serial: string;
  send: (message: ScreenClientMessage) => boolean;
}
interface AnnotationState {
  frame: Frame | null;
  setFrame: (frame: Frame | null) => void;
  bindMirror: (target: Mirror) => () => void;
  currentMirror: () => Mirror | null;
}
const Context = createContext<AnnotationState | null>(null);
export const useAnnotations = () => useContext(Context);

export function AnnotationProvider({ scope, children }: { scope: string | null; children: ReactNode }) {
  const mirror = useRef<Mirror | null>(null);
  const [previous, setPrevious] = useState(scope);
  const [frame, setFrame] = useState<Frame | null>(null);
  if (previous !== scope) {
    setPrevious(scope);
    setFrame(null);
  }
  const bindMirror = useCallback((target: Mirror) => {
    mirror.current = target;
    return () => {
      if (mirror.current === target) mirror.current = null;
    };
  }, []);
  const currentMirror = useCallback(() => mirror.current, []);
  const value = useMemo(
    () => ({ frame, setFrame, bindMirror, currentMirror }),
    [frame, bindMirror, currentMirror],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function AnnotatedFrame({ frame }: { frame: Frame }) {
  const point = frame.selected ? frame.points[frame.selected] : undefined;
  return (
    <div className="inspect-overlay annotated-frame">
      <img
        className="inspect-shot"
        src={frame.src}
        alt={frame.annotated ? 'Annotated screenshot' : 'ADB screenshot'}
      />
      {point && (
        <span
          className="annotation-pin"
          style={{
            left: (100 * point.shotX) / frame.width + '%',
            top: (100 * point.shotY) / frame.height + '%',
          }}
        >
          {frame.selected}
        </span>
      )}
    </div>
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function pixel(value: unknown, limit = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < limit;
}
async function post(serial: string, signal: AbortSignal, labels?: string[]) {
  const response = await fetch('/api/screenshot/' + (labels ? 'resolve-labels' : 'annotate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Lionscope-Settings': '1' },
    body: JSON.stringify({ serial, labels }),
    signal,
  });
  const data: unknown = await response.json();
  if (
    !record(data) ||
    !response.ok ||
    data.ok !== true ||
    !record(data.result) ||
    data.result.serial !== serial
  )
    throw new Error(
      record(data) && typeof data.error === 'string' ? data.error : 'Screenshot request failed. Try again.',
    );
  return { result: data.result, image: data.image };
}
async function capture(serial: string, signal: AbortSignal): Promise<Frame> {
  const { result, image } = await post(serial, signal);
  const { width, height, deviceWidth, deviceHeight, annotated } = result;
  if (
    !record(image) ||
    image.mimeType !== 'image/png' ||
    typeof image.data !== 'string' ||
    !image.data ||
    !pixel(width) ||
    !width ||
    !pixel(height) ||
    !height ||
    !pixel(deviceWidth) ||
    !deviceWidth ||
    !pixel(deviceHeight) ||
    !deviceHeight ||
    typeof annotated !== 'boolean'
  )
    throw new Error('Invalid screenshot response.');
  return {
    src: 'data:image/png;base64,' + image.data,
    width,
    height,
    deviceWidth,
    deviceHeight,
    annotated,
    points: {},
    selected: null,
  };
}
async function resolve(serial: string, signal: AbortSignal, frame: Frame, labels: string[]) {
  const { result } = await post(serial, signal, labels);
  if (!record(result.resolved)) throw new Error('Invalid label response.');
  const points: Record<string, Point> = {};
  for (const label of labels) {
    const point = result.resolved[label];
    if (!record(point)) continue;
    const { deviceX, deviceY, shotX, shotY } = point;
    if (
      pixel(deviceX, frame.deviceWidth) &&
      pixel(deviceY, frame.deviceHeight) &&
      pixel(shotX, frame.width) &&
      pixel(shotY, frame.height)
    )
      points[label] = { deviceX, deviceY, shotX, shotY };
  }
  return points;
}

interface Props {
  serial: string;
  cli: AndroidCliStatusView | null;
  allowed: boolean;
  opaque: boolean;
}
export function AnnotationBar({ serial, cli, allowed, opaque }: Props) {
  const state = useAnnotations();
  const [show, setShow] = useState(opaque);
  const [number, setNumber] = useState('1');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  if (!state) return null;
  const { frame, setFrame, currentMirror } = state;
  const capable = cli?.capabilities.annotatedScreenshot;
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (!allowed || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      await action(AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]));
    } catch (error) {
      if (!controller.signal.aborted)
        setMessage(error instanceof Error ? error.message : 'Screenshot unavailable.');
    } finally {
      request.current = null;
      setBusy(false);
    }
  }
  function start() {
    void run(async (signal) => {
      setFrame(null);
      const next = await capture(serial, signal);
      signal.throwIfAborted();
      setFrame(next);
      if (!next.annotated) {
        setMessage('Annotation unavailable. Showing the standard ADB screenshot.');
        return;
      }
      if (!cli?.capabilities.screenResolve) {
        setMessage('This Android CLI cannot resolve labels.');
        return;
      }
      // U2 returns a numbered PNG without a label count. Resolve one bounded batch, then allow direct lookup.
      const points = await resolve(
        serial,
        signal,
        next,
        Array.from({ length: 50 }, (_, i) => '#' + (i + 1)),
      );
      signal.throwIfAborted();
      setFrame({ ...next, points });
      if (!Object.keys(points).length) setMessage('No labels resolved. Enter a number from the screenshot.');
    });
  }
  function lookup(label: string, tap = false) {
    if (!frame) return;
    const originalMirror = currentMirror();
    void run(async (signal) => {
      const point = (await resolve(serial, signal, frame, [label]))[label];
      signal.throwIfAborted();
      const old = frame.points[label];
      if (!point || (old && (point.deviceX !== old.deviceX || point.deviceY !== old.deviceY)))
        throw new Error('Unknown or changed label. Capture again.');
      setFrame({ ...frame, points: { ...frame.points, [label]: point }, selected: label });
      if (!tap) return;
      const target = currentMirror();
      const touch = {
        id: 0,
        x: point.deviceX / Math.max(1, frame.deviceWidth - 1),
        y: point.deviceY / Math.max(1, frame.deviceHeight - 1),
      };
      if (
        target !== originalMirror ||
        target?.serial !== serial ||
        !target.send({ type: 'touch', touches: [{ ...touch, pressure: 1 }] }) ||
        !target.send({ type: 'touch', touches: [{ ...touch, pressure: 0 }] })
      )
        throw new Error('Mirror unavailable. Check the device before trying again.');
      setMessage('Tap sent to ' + label + '. Capture again to see changes.');
    });
  }
  if (!show && !frame && !busy)
    return (
      <Button variant="outline" onClick={() => setShow(true)}>
        Screenshot options
      </Button>
    );
  return (
    <section className="annotation-panel" aria-label="Screenshot options">
      <div className="flex flex-wrap items-center gap-2">
        {opaque && <strong>Empty UI tree · no child views</strong>}
        {!capable ? (
          <>
            <span>Android CLI optional — standard ADB screenshot available</span>
            <CliPopover status={cli} />
          </>
        ) : (
          <Button disabled={!allowed || busy} onClick={start}>
            {frame ? 'Capture again' : 'Switch to Annotated Screenshot (--annotate)'}
          </Button>
        )}
        {(!opaque || frame) && (
          <Button
            variant="outline"
            onClick={() => {
              request.current?.abort();
              setFrame(null);
              setMessage('');
              setShow(opaque);
            }}
          >
            {frame ? 'Back to hierarchy' : 'Close options'}
          </Button>
        )}
      </div>
      {capable && !allowed && <p>Enable device control in Permissions to annotate.</p>}
      <div role="status">{busy ? 'Working…' : message}</div>
      {frame && (
        <>
          <h3>
            {frame.annotated ? 'Annotated screenshot' : 'ADB screenshot'} · {frame.width} × {frame.height} px
          </h3>
          {frame.annotated && cli?.capabilities.screenResolve && (
            <>
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  lookup('#' + number);
                }}
              >
                <label>
                  Label #{' '}
                  <Input
                    className="w-20"
                    inputMode="numeric"
                    pattern="[1-9][0-9]{0,3}"
                    required
                    value={number}
                    onChange={(e) => setNumber(e.target.value)}
                  />
                </label>
                <Button variant="outline" type="submit" disabled={!allowed || busy}>
                  Resolve
                </Button>
                <span>
                  Device bounds · {frame.deviceWidth} × {frame.deviceHeight} px
                </span>
              </form>
              <table className="annotation-table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>Image x, y</th>
                    <th>Device x, y</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(frame.points).map(([label, p]) => (
                    <tr key={label} data-selected={frame.selected === label}>
                      <td>
                        <Button
                          variant="ghost"
                          aria-pressed={frame.selected === label}
                          onClick={() => setFrame({ ...frame, selected: label })}
                        >
                          {label}
                        </Button>
                      </td>
                      <td>
                        <span className="coord-caption">Image </span>
                        {p.shotX}, {p.shotY}
                      </td>
                      <td>
                        <span className="coord-caption">Device </span>
                        {p.deviceX}, {p.deviceY}
                      </td>
                      <td>
                        <Button
                          variant="outline"
                          disabled={!allowed || busy}
                          onClick={() => lookup(label, true)}
                        >
                          Tap
                        </Button>{' '}
                        <CopyButton label="Copy coords" text={() => p.deviceX + ', ' + p.deviceY} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </section>
  );
}
