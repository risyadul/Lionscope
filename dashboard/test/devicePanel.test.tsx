import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BootMode } from '@lionscope/protocol/wire';
import { DevicePanel } from '../src/components/device/DevicePanel.tsx';
import { PASTE_TRUNCATED_NOTE } from '../src/components/device/useScreenInput.ts';
import { LAYOUT_KEYS } from '../src/lib/layoutPrefs.ts';
import type { DeviceTarget, PendingEmulatorAction } from '../src/lib/emulators.ts';
import {
  binaryMessage,
  emulator,
  FakeScreenSocket,
  installCanvasStubs,
  SCREEN_INFO,
  type CanvasStubs,
} from './screenFakes.ts';

let canvas: CanvasStubs;
let frames: FrameRequestCallback[];

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  FakeScreenSocket.reset();
  vi.stubGlobal('WebSocket', FakeScreenSocket);
  canvas = installCanvasStubs();
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const RUNNING = emulator();

function renderPanel(
  target: DeviceTarget,
  { isVisible = true, pending = null }: { isVisible?: boolean; pending?: PendingEmulatorAction | null } = {},
) {
  const onBoot = vi.fn<(avdName: string, mode: BootMode) => void>();
  const view = render(
    <DevicePanel target={target} isOnline isVisible={isVisible} pending={pending} onBoot={onBoot} />,
  );
  return { ...view, onBoot };
}

function runFrames() {
  const queued = frames;
  frames = [];
  for (const cb of queued) cb(0);
}

/** Opens the socket and delivers info plus one decoded frame. */
async function goLive() {
  const socket = FakeScreenSocket.latest();
  act(() => {
    socket.open();
    socket.receiveJson(SCREEN_INFO);
    socket.receive(binaryMessage('frame'));
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return socket;
}

const screenCanvas = () => screen.getByLabelText('Pixel 9a screen');
/** Canvas client point for frame coordinates (box: 270 × 606 at 10, 20; same aspect as the frame). */
const at = (x: number, y: number) => ({ clientX: 10 + x * 270, clientY: 20 + y * 606 });

describe('DevicePanel states', () => {
  it('asks for a device when none is selected', () => {
    renderPanel({ serial: null, emulator: null });
    expect(screen.getByText('No device selected')).toBeTruthy();
  });

  it('offers Quick and Cold boot for an AVD that is off', () => {
    const { onBoot } = renderPanel({ serial: null, emulator: emulator({ state: 'off', serial: null }) });
    expect(screen.getByText('Pixel 9a is off')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cold boot' }));
    fireEvent.click(screen.getByRole('button', { name: 'Quick boot' }));
    expect(onBoot.mock.calls).toEqual([
      ['Pixel_9a', 'cold'],
      ['Pixel_9a', 'quick'],
    ]);
  });

  it('shows booting while a boot request is in flight, and shutting down from the server state', () => {
    const off = emulator({ state: 'off', serial: null });
    const view = renderPanel(
      { serial: null, emulator: off },
      { pending: { avdName: 'Pixel_9a', action: 'boot' } },
    );
    expect(screen.getByText('Booting Pixel 9a…')).toBeTruthy();
    view.rerender(
      <DevicePanel
        target={{ serial: 'emulator-5554', emulator: emulator({ state: 'shutting_down' }) }}
        isOnline
        isVisible
        pending={null}
        onBoot={view.onBoot}
      />,
    );
    expect(screen.getByText('Shutting down Pixel 9a…')).toBeTruthy();
  });

  it('explains an emulator without a gRPC endpoint, and waits for adb', () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: emulator({ canMirror: false }) });
    expect(screen.getByText('Can’t mirror Pixel 9a')).toBeTruthy();
    view.unmount();
    renderPanel({ serial: null, emulator: emulator({ serial: null }) });
    expect(screen.getByText('Waiting for adb to see Pixel 9a…')).toBeTruthy();
    expect(FakeScreenSocket.instances).toHaveLength(0);
  });

  it('says it is offline without the server', () => {
    render(
      <DevicePanel
        target={{ serial: 'emulator-5554', emulator: RUNNING }}
        isOnline={false}
        isVisible
        pending={null}
        onBoot={() => {}}
      />,
    );
    expect(screen.getByText('Offline — waiting for the server')).toBeTruthy();
  });
});

describe('ScreenView stream', () => {
  it('streams only while visible, at 540 px and 30 fps by default, and draws decoded frames', async () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: RUNNING }, { isVisible: false });
    expect(FakeScreenSocket.instances).toHaveLength(0);
    view.rerender(
      <DevicePanel
        target={{ serial: 'emulator-5554', emulator: RUNNING }}
        isOnline
        isVisible
        pending={null}
        onBoot={view.onBoot}
      />,
    );
    const socket = FakeScreenSocket.latest();
    expect(socket.url).toMatch(/\/ws\/screen\?serial=emulator-5554&size=540&fps=30&codec=png$/);
    expect(screen.getByText('Connecting to the screen…')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true);

    await goLive();
    expect(canvas.drawImage).toHaveBeenCalledOnce();
    expect(canvas.closed).toHaveBeenCalledOnce();
    expect(screen.queryByText('Connecting to the screen…')).toBeNull();

    view.rerender(
      <DevicePanel
        target={{ serial: 'emulator-5554', emulator: RUNNING }}
        isOnline
        isVisible={false}
        pending={null}
        onBoot={view.onBoot}
      />,
    );
    expect(socket.readyState).toBe(3);
  });

  it('sends toolbar and navigation buttons and the frame size', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    for (const name of ['Back', 'Home', 'Recents', 'Power', 'Rotate left', 'Rotate right', 'Screenshot']) {
      if (name === 'Rotate left' || (name === 'Screenshot' && !screen.queryByRole('button', { name })))
        fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));
      fireEvent.click(screen.getByRole('button', { name }));
    }
    fireEvent.click(screen.getByRole('radio', { name: '720p' }));
    expect(socket.messages()).toEqual([
      { type: 'nav', button: 'back' },
      { type: 'nav', button: 'home' },
      { type: 'nav', button: 'recents' },
      { type: 'nav', button: 'power' },
      { type: 'rotate', direction: 'left' },
      { type: 'rotate', direction: 'right' },
      { type: 'screenshot' },
      { type: 'setSize', size: 720 },
    ]);
  });

  it('downloads a screenshot as <avd>-<timestamp>.png', async () => {
    // jsdom has no blob URLs.
    const createUrl = vi.fn(() => 'blob:screenshot');
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    act(() => socket.receive(binaryMessage('screenshot')));
    expect(createUrl).toHaveBeenCalledOnce();
    expect(clicked).toHaveLength(1);
    expect(clicked[0]).toMatch(/^Pixel_9a-\d{8}-\d{6}\.png$/);
    expect(canvas.drawImage).toHaveBeenCalledOnce();
  });

  it('shows errors a retry can’t fix inline', () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    act(() => {
      const socket = FakeScreenSocket.latest();
      socket.open();
      socket.receiveJson({ type: 'screenError', code: 'auth', message: 'bad token' });
    });
    expect(screen.getByText(/rejected Lionscope’s gRPC token/)).toBeTruthy();
  });

  it('maps the not_emulator error to a device that isn’t ready in adb', () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    act(() => {
      FakeScreenSocket.latest().receiveJson({ type: 'screenError', code: 'not_emulator', message: 'x' });
    });
    expect(screen.getByText(/adb doesn’t list it as ready/)).toBeTruthy();
  });
});

describe('ScreenView input', () => {
  it('sends a tap: down, one coalesced move per frame, lift — in normalized frame coordinates', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, ...at(0.5, 0.5) });
    fireEvent.pointerMove(target, { pointerId: 1, pointerType: 'mouse', ...at(0.6, 0.5) });
    fireEvent.pointerMove(target, { pointerId: 1, pointerType: 'mouse', ...at(0.7, 0.5) });
    expect(socket.messages()).toHaveLength(1);
    act(runFrames);
    fireEvent.pointerMove(target, { pointerId: 1, pointerType: 'mouse', ...at(0.8, 0.25) });
    fireEvent.pointerUp(target, { pointerId: 1, pointerType: 'mouse', ...at(0.8, 0.25) });
    const touches = socket.messages().map((m) => (m as { touches: unknown[] }).touches);
    expect(touches).toEqual([
      [{ id: 0, x: 0.5, y: 0.5, pressure: 1 }],
      [{ id: 0, x: expect.closeTo(0.7) as number, y: 0.5, pressure: 1 }],
      [{ id: 0, x: expect.closeTo(0.8) as number, y: 0.25, pressure: 1 }],
      [{ id: 0, x: expect.closeTo(0.8) as number, y: 0.25, pressure: 0 }],
    ]);
    expect(document.activeElement).toBe(target);
  });

  it('Alt+drag pinches with a second finger mirrored around the centre and shows the hint', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      altKey: true,
      ...at(0.25, 0.25),
    });
    expect(socket.messages()[0]).toEqual({
      type: 'touch',
      touches: [
        { id: 0, x: 0.25, y: 0.25, pressure: 1 },
        { id: 1, x: 0.75, y: 0.75, pressure: 1 },
      ],
    });
    expect(document.querySelectorAll('.pinch-dot')).toHaveLength(2);
    fireEvent.pointerUp(target, { pointerId: 1, pointerType: 'mouse', ...at(0.25, 0.25) });
    expect(socket.messages()[1]).toMatchObject({
      touches: [
        { id: 0, pressure: 0 },
        { id: 1, pressure: 0 },
      ],
    });
    expect(document.querySelector('.pinch-hint')).toBeNull();
  });

  it('gives concurrent touch pointers their own ids and ignores taps in the letterbox', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, { pointerId: 7, pointerType: 'touch', ...at(0.2, 0.2) });
    fireEvent.pointerDown(target, { pointerId: 9, pointerType: 'touch', ...at(0.8, 0.8) });
    fireEvent.pointerUp(target, { pointerId: 7, pointerType: 'touch', ...at(0.2, 0.2) });
    fireEvent.pointerDown(target, { pointerId: 11, pointerType: 'touch', ...at(0.4, 0.4) });
    const ids = socket.messages().map((m) => (m as { touches: { id: number }[] }).touches.map((t) => t.id));
    expect(ids).toEqual([[0], [1], [0], [0]]);
    // Right-click and points outside the frame never start a gesture.
    fireEvent.pointerDown(target, { pointerId: 2, pointerType: 'mouse', button: 2, ...at(0.5, 0.5) });
    fireEvent.pointerDown(target, { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 0, clientY: 0 });
    expect(socket.messages()).toHaveLength(4);
  });

  it('lifts every finger when the screen loses focus', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'touch', ...at(0.5, 0.5) });
    fireEvent.blur(target);
    expect(socket.messages()[1]).toMatchObject({ touches: [{ id: 0, pressure: 0 }] });
  });

  it('scrolls with the wheel, one message per frame, 120 per notch', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.wheel(target, { deltaY: -50, deltaMode: 0, ...at(0.5, 0.5) });
    fireEvent.wheel(target, { deltaY: -50, deltaMode: 0, ...at(0.5, 0.5) });
    fireEvent.wheel(target, { deltaY: -50, deltaMode: 0, ctrlKey: true, ...at(0.5, 0.5) });
    act(runFrames);
    expect(socket.messages()).toEqual([{ type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120 }]);
  });

  it('types, sends named keys, maps Escape to Back and keeps browser shortcuts', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.keyDown(target, { key: 'h' });
    fireEvent.keyUp(target, { key: 'h' });
    fireEvent.keyDown(target, { key: 'Enter' });
    fireEvent.keyUp(target, { key: 'Enter' });
    const escape = fireEvent.keyDown(target, { key: 'Escape' });
    const reload = fireEvent.keyDown(target, { key: 'r', metaKey: true });
    fireEvent.keyDown(target, { key: 'Tab' });
    expect(escape).toBe(false);
    expect(reload).toBe(true);
    expect(socket.messages()).toEqual([
      { type: 'text', text: 'h' },
      { type: 'key', key: 'Enter', eventType: 'keydown' },
      { type: 'key', key: 'Enter', eventType: 'keyup' },
      { type: 'nav', button: 'back' },
    ]);
  });

  it('pastes clipboard text as one paste message, Unicode included', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    act(() => screenCanvas().focus());
    fireEvent.paste(screenCanvas(), { clipboardData: { getData: () => 'héllo 😀' } });
    expect(socket.messages().filter((m) => (m as { type: string }).type === 'paste')).toEqual([
      { type: 'paste', text: 'héllo 😀' },
    ]);
  });

  it('sizes the glass from the stage content box so the whole bezel stays visible', async () => {
    class StageResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        const entry = { contentRect: { width: 346, height: 700 } } as ResizeObserverEntry;
        this.callback([entry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', StageResizeObserver);
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    await goLive();
    const glass = screenCanvas().parentElement as HTMLElement;
    // 700 px minus 2 × (7 px bezel + 4 px ring margin) of height, 540:1212 aspect.
    expect(glass.style.height).toBe('678px');
    expect(glass.style.width).toBe('302px');
  });

  it('keeps the fps unit in the readout for screen readers (narrow columns hide it visually)', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    await goLive();
    const readout = screen.getByTitle('Frames per second');
    expect(readout.textContent).toMatch(/^\d+ fps$/);
  });

  it('names the screen and tells how to use it', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    await goLive();
    const target = screenCanvas();
    expect(target.getAttribute('tabindex')).toBe('0');
    const hint = document.getElementById(target.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toContain('Click to interact');
    expect(hint?.textContent).toContain('Esc = Back');
  });
});

describe('ScreenView review fixes', () => {
  const touchIds = (socket: FakeScreenSocket) =>
    socket
      .messages()
      .filter((m) => (m as { type: string }).type === 'touch')
      .map((m) => (m as { touches: { id: number; pressure: number }[] }).touches);

  it('is an application with a device-screen role description', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    await goLive();
    const target = screenCanvas();
    expect(target.getAttribute('role')).toBe('application');
    expect(target.getAttribute('aria-roledescription')).toBe('device screen');
  });

  it('a size picked while connecting is sent once the socket opens, and remembered', async () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    fireEvent.click(screen.getByRole('radio', { name: '720p' }));
    const socket = FakeScreenSocket.latest();
    expect(socket.sent).toEqual([]);
    act(() => socket.open());
    expect(socket.messages()).toEqual([{ type: 'setSize', size: 720 }]);
    expect(window.localStorage.getItem(LAYOUT_KEYS.screenSize)).toBe('720');

    view.unmount();
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    expect(FakeScreenSocket.latest().url).toContain('size=720');
    expect(screen.getByRole('radio', { name: '720p' }).getAttribute('aria-checked')).toBe('true');
  });

  it('caps the emulator at 30 fps by default; a cap picked goes to the live stream and is remembered', async () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    const socket = await goLive();
    expect(socket.url).toContain('fps=30');
    const cap = screen.getByRole('combobox', { name: 'Frame rate cap' });
    expect((cap as HTMLSelectElement).value).toBe('30');
    expect([...(cap as HTMLSelectElement).options].map((option) => option.value)).toEqual([
      '15',
      '30',
      '60',
      'custom',
    ]);
    fireEvent.change(cap, { target: { value: '60' } });
    expect(socket.messages()).toEqual([{ type: 'setFpsCap', fps: 60 }]);
    expect(window.localStorage.getItem(LAYOUT_KEYS.screenFpsCap)).toBe('60');

    view.unmount();
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    expect(FakeScreenSocket.latest().url).toContain('fps=60');
    expect((screen.getByRole('combobox', { name: 'Frame rate cap' }) as HTMLSelectElement).value).toBe('60');
  });

  it('takes a custom cap from the field (Enter or leaving it), live on the same socket, and remembers it', async () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    const socket = await goLive();
    const select = () => screen.getByRole('combobox', { name: 'Frame rate cap' }) as HTMLSelectElement;
    fireEvent.change(select(), { target: { value: 'custom' } });
    const field = screen.getByRole('textbox', { name: 'Custom frame rate cap' }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('30');
    expect(screen.queryByRole('combobox', { name: 'Frame rate cap' })).toBeNull();
    fireEvent.change(field, { target: { value: '45' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(socket.messages()).toEqual([{ type: 'setFpsCap', fps: 45 }]);
    expect(window.localStorage.getItem(LAYOUT_KEYS.screenFpsCap)).toBe('45');
    // Back to the select, which now lists the custom cap among the presets.
    expect(document.activeElement).toBe(select());
    expect(select().value).toBe('45');
    expect([...select().options].map((option) => option.value)).toEqual(['15', '30', '45', '60', 'custom']);
    expect([...select().options].map((option) => option.text)).toEqual([
      '≤15 fps',
      '≤30 fps',
      '≤45 fps',
      '≤60 fps',
      'Other…',
    ]);

    // Custom -> preset -> custom, all on the socket that is already open; the last custom cap stays one choice away.
    fireEvent.change(select(), { target: { value: '60' } });
    expect([...select().options].map((option) => option.value)).toEqual(['15', '30', '45', '60', 'custom']);
    fireEvent.change(select(), { target: { value: '45' } });
    fireEvent.change(select(), { target: { value: '60' } });
    fireEvent.change(select(), { target: { value: 'custom' } });
    const again = screen.getByRole('textbox', { name: 'Custom frame rate cap' });
    fireEvent.change(again, { target: { value: '20' } });
    fireEvent.blur(again);
    expect(socket.messages()).toEqual([
      { type: 'setFpsCap', fps: 45 },
      { type: 'setFpsCap', fps: 60 },
      { type: 'setFpsCap', fps: 45 },
      { type: 'setFpsCap', fps: 60 },
      { type: 'setFpsCap', fps: 20 },
    ]);
    expect(FakeScreenSocket.instances).toHaveLength(1);
    expect([...select().options].map((option) => option.value)).toEqual(['15', '20', '30', '60', 'custom']);

    view.unmount();
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    expect(FakeScreenSocket.latest().url).toContain('fps=20');
    expect(select().value).toBe('20');
  });

  it('clamps and rounds a custom cap into 5–60 with a note, refuses text, and Esc cancels', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

    const socket = await goLive();
    const select = () => screen.getByRole('combobox', { name: 'Frame rate cap' }) as HTMLSelectElement;
    const custom = (text: string, key: 'Enter' | 'Escape' = 'Enter') => {
      fireEvent.change(select(), { target: { value: 'custom' } });
      const field = screen.getByRole('textbox', { name: 'Custom frame rate cap' });
      fireEvent.change(field, { target: { value: text } });
      fireEvent.keyDown(field, { key });
    };

    custom('120');
    expect(select().value).toBe('60');
    expect(screen.getByText('Set to 60 fps: the cap is 5–60 fps')).toBeTruthy();
    custom('2');
    expect(select().value).toBe('5');
    expect(screen.getByText('Set to 5 fps: the cap is 5–60 fps')).toBeTruthy();
    custom('44.6');
    expect(select().value).toBe('45');
    expect(screen.getByText('Rounded to 45 fps')).toBeTruthy();
    expect(socket.messages()).toEqual([
      { type: 'setFpsCap', fps: 60 },
      { type: 'setFpsCap', fps: 5 },
      { type: 'setFpsCap', fps: 45 },
    ]);

    // Not a number: Enter keeps the field open and marks it, nothing is sent; Esc cancels and keeps 45.
    custom('fast');
    const field = screen.getByRole('textbox', { name: 'Custom frame rate cap' });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Enter a whole number from 5–60 fps')).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(select().value).toBe('45');
    expect(screen.queryByText('Enter a whole number from 5–60 fps')).toBeNull();
    // Leaving a field with text in it also keeps the cap it had.
    fireEvent.change(select(), { target: { value: 'custom' } });
    const left = screen.getByRole('textbox', { name: 'Custom frame rate cap' });
    fireEvent.change(left, { target: { value: '' } });
    fireEvent.blur(left);
    expect(select().value).toBe('45');
    // Esc with a valid number cancels too.
    custom('50', 'Escape');
    expect(select().value).toBe('45');
    expect(socket.messages()).toHaveLength(3);
    expect(window.localStorage.getItem(LAYOUT_KEYS.screenFpsCap)).toBe('45');
  });

  it('falls back to 30 fps for a stored cap that is missing, broken or out of range, and keeps a valid one', () => {
    const urlFor = (stored: string | null) => {
      cleanup();
      window.localStorage.clear();
      if (stored !== null) window.localStorage.setItem(LAYOUT_KEYS.screenFpsCap, stored);
      renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
      fireEvent.click(screen.getByRole('button', { name: 'Mirror settings' }));

      const fps = new URL(FakeScreenSocket.latest().url).searchParams.get('fps');
      expect((screen.getByRole('combobox', { name: 'Frame rate cap' }) as HTMLSelectElement).value).toBe(fps);
      return fps;
    };
    expect(urlFor(null)).toBe('30');
    for (const broken of [
      '',
      'abc',
      '120',
      '4',
      '0',
      '-30',
      '45.5',
      ' 45',
      '045',
      '1e1',
      'null',
      '{"fps":45}',
    ])
      expect(urlFor(broken)).toBe('30');
    // Presets stored by the earlier picker, and custom caps.
    for (const kept of ['15', '30', '60', '5', '45']) expect(urlFor(kept)).toBe(kept);
  });

  it('pointercancel and lostpointercapture release their touch ids', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'touch', ...at(0.5, 0.5) });
    fireEvent.pointerCancel(target, { pointerId: 1, pointerType: 'touch' });
    fireEvent.pointerDown(target, { pointerId: 2, pointerType: 'touch', ...at(0.5, 0.5) });
    fireEvent.lostPointerCapture(target, { pointerId: 2, pointerType: 'touch' });
    fireEvent.pointerDown(target, { pointerId: 3, pointerType: 'touch', ...at(0.5, 0.5) });
    expect(touchIds(socket)).toEqual([
      [{ id: 0, x: 0.5, y: 0.5, pressure: 1 }],
      [{ id: 0, x: 0.5, y: 0.5, pressure: 0 }],
      [{ id: 0, x: 0.5, y: 0.5, pressure: 1 }],
      [{ id: 0, x: 0.5, y: 0.5, pressure: 0 }],
      [{ id: 0, x: 0.5, y: 0.5, pressure: 1 }],
    ]);
  });

  it('a repeated down for the same pointer lifts the old gesture instead of leaking its id', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    for (let i = 0; i < 12; i++) {
      fireEvent.pointerDown(target, { pointerId: 1, pointerType: 'mouse', button: 0, ...at(0.5, 0.5) });
    }
    const downs = touchIds(socket).filter((t) => t[0]?.pressure === 1);
    expect(downs).toHaveLength(12);
    expect(downs.every((t) => t[0]?.id === 0)).toBe(true);
  });

  it('when the stream drops mid-drag, the gesture ends and its ids are free after reconnecting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const first = await goLive();
    const target = screenCanvas();
    fireEvent.pointerDown(target, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      altKey: true,
      ...at(0.3, 0.3),
    });
    expect(document.querySelector('.pinch-hint')).not.toBeNull();
    act(() => first.drop());
    expect(screen.getByText(/reconnecting/)).toBeTruthy();
    expect(document.querySelector('.pinch-hint')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    const second = await goLive();
    expect(second).not.toBe(first);
    fireEvent.pointerMove(target, { pointerId: 1, pointerType: 'mouse', ...at(0.4, 0.4) });
    fireEvent.pointerDown(target, { pointerId: 2, pointerType: 'mouse', button: 0, ...at(0.6, 0.6) });
    expect(touchIds(second)).toEqual([
      [{ id: 0, x: expect.closeTo(0.6) as number, y: expect.closeTo(0.6) as number, pressure: 1 }],
    ]);
  });

  it('releases held named keys on blur, types AltGr characters and keeps Alt keyup from the menu bar', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    const target = screenCanvas();
    fireEvent.keyDown(target, { key: 'ArrowLeft' });
    fireEvent.keyDown(target, { key: 'Backspace' });
    fireEvent.keyUp(target, { key: 'Backspace' });
    fireEvent.blur(target);
    fireEvent.keyDown(target, { key: '@', ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(fireEvent.keyUp(target, { key: 'Alt' })).toBe(false);
    expect(socket.messages()).toEqual([
      { type: 'key', key: 'ArrowLeft', eventType: 'keydown' },
      { type: 'key', key: 'Backspace', eventType: 'keydown' },
      { type: 'key', key: 'Backspace', eventType: 'keyup' },
      { type: 'key', key: 'ArrowLeft', eventType: 'keyup' },
      { type: 'text', text: '@' },
    ]);
  });

  it('cuts a large paste to 32 KB in one message, with a visible note', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    const socket = await goLive();
    act(() => screenCanvas().focus());
    fireEvent.paste(screenCanvas(), { clipboardData: { getData: () => 'x'.repeat(40_000) } });
    expect(screen.getByText(PASTE_TRUNCATED_NOTE)).toBeTruthy();
    const pastes = socket.messages().filter((m) => (m as { type: string }).type === 'paste');
    expect(pastes).toHaveLength(1);
    expect((pastes[0] as { text: string }).text).toHaveLength(32 * 1024);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByText(PASTE_TRUNCATED_NOTE)).toBeNull();
  });

  it('offers Try again after an error a retry can’t fix', async () => {
    renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    act(() => {
      const socket = FakeScreenSocket.latest();
      socket.open();
      socket.receiveJson({ type: 'screenError', code: 'unavailable', message: 'no grpc' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(FakeScreenSocket.instances).toHaveLength(2);
    expect(screen.getByText('Connecting to the screen…')).toBeTruthy();
  });

  it('a re-opened panel starts as connecting, not as the old live stream', async () => {
    const view = renderPanel({ serial: 'emulator-5554', emulator: RUNNING });
    await goLive();
    const rerender = (isVisible: boolean) =>
      view.rerender(
        <DevicePanel
          target={{ serial: 'emulator-5554', emulator: RUNNING }}
          isOnline
          isVisible={isVisible}
          pending={null}
          onBoot={view.onBoot}
        />,
      );
    rerender(false);
    rerender(true);
    expect(screen.getByText('Connecting to the screen…')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
