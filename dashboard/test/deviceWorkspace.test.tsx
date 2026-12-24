import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceWorkspace } from '../src/components/device/DeviceWorkspace.tsx';
import { InstallApk } from '../src/components/device/InstallApk.tsx';
import { ReportsCspProvider } from '../src/ui/primitives/index.ts';

const target = { serial: 'synthetic-device', packageName: 'com.example.shop' };
const permission = 'android.permission.CAMERA';
const ok = (value: Record<string, unknown>) => Response.json({ ok: true, result: { ...target, ...value } });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(['adb', 'android-cli-delta'])(
  'reports the actual %s method and duration for a local install',
  async (method) => {
    const fetch = vi.fn().mockResolvedValue(ok({ method, installed: true, durationMs: 721 }));
    vi.stubGlobal('fetch', fetch);
    render(<InstallApk serial={target.serial} delta={method !== 'adb'} enabled />);
    fireEvent.change(screen.getByLabelText('Local APK path'), { target: { value: '/tmp/example.apk' } });
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'Install APK' }));
    expect((await screen.findByRole('status')).textContent).toContain(
      method === 'adb' ? 'ADB full install · 721 ms' : 'Fast Delta Install (--use-delta-install) · 721 ms',
    );
    expect(fetch).toHaveBeenCalledWith('/api/app-setup/install-apk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lionscope-Settings': '1' },
      body: JSON.stringify({ serial: target.serial, apkPath: '/tmp/example.apk', grantPermissions: true }),
    });
  },
);

it('sends the File directly, reports fallback and surfaces upload failures', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      ok({ method: 'adb', fallbackReason: 'delta failed', durationMs: 914, installed: true }),
    )
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'Empty APK' }, { status: 400 }));
  vi.stubGlobal('fetch', fetch);
  render(<InstallApk serial={target.serial} delta enabled />);
  const file = new File(['test'], 'test app.apk');
  fireEvent.change(screen.getByLabelText('APK file'), { target: { files: [file] } });
  const install = screen.getByRole('button', { name: 'Install APK' });
  fireEvent.click(install);
  expect((await screen.findByRole('status')).textContent).toContain('ADB full install · 914 ms');
  expect(fetch.mock.calls[0]?.[0]).toContain('filename=test+app.apk');
  expect(fetch.mock.calls[0]?.[1].body).toBe(file);
  expect(fetch.mock.calls[0]?.[1].headers['Content-Type']).toBe('application/octet-stream');
  fireEvent.click(install);
  expect((await screen.findByRole('alert')).textContent).toBe('Empty APK');
});

it('accepts an APK drop and clears the selection when a local path replaces it', () => {
  render(<InstallApk serial={target.serial} delta enabled />);
  const trigger = screen.getByRole('button', { name: 'Choose or drop APK file' });
  const path = screen.getByLabelText('Local APK path') as HTMLInputElement;
  fireEvent.change(path, { target: { value: '/tmp/first.apk' } });
  fireEvent.drop(trigger, { dataTransfer: { files: [new File(['apk'], 'second.apk')] } });
  expect(path.value).toBe('');
  expect(trigger.textContent).toContain('second.apk');
  fireEvent.change(path, { target: { value: '/tmp/third.apk' } });
  expect(trigger.textContent).toContain('Choose or drop APK file');
});
it('reads redacted notifications as text, opens a URI, refreshes permissions and confirms only after Cancel receives focus', async () => {
  let granted = false;
  const mutations: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === 'GET')
        return url.includes('notifications')
          ? ok({
              notifications: [
                { title: '<img src=x> [redacted]', systemRedacted: true, postTime: '2026-01-01T01:02:03Z' },
              ],
            })
          : ok({ permissions: [{ name: permission, granted }] });
      expect(init.headers).toMatchObject({ 'X-Lionscope-Settings': '1' });
      mutations.push([url, JSON.parse(String(init.body))]);
      if (url.endsWith('/permissions')) granted = true;
      return ok({ cleared: true });
    }),
  );
  render(
    <ReportsCspProvider>
      <DeviceWorkspace {...target} enabled sessionTarget delta={false} />
    </ReportsCspProvider>,
  );
  expect((await screen.findByText(/<img src=x>/)).querySelector('img')).toBeNull();
  expect(screen.getByText('Credentials redacted')).toBeTruthy();
  expect(document.querySelector('time')?.dateTime).toBe('2026-01-01T01:02:03Z');
  const uri = 'demo://checkout/42';
  fireEvent.change(screen.getByLabelText('Deep Link'), { target: { value: uri } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  await screen.findByText('Deep link opened.');
  fireEvent.click(screen.getByRole('switch', { name: permission }));
  await screen.findByRole('switch', { name: permission, checked: true });
  const trigger = screen.getByRole('button', { name: 'Clear App Data' });
  fireEvent.click(trigger);
  const cancel = await screen.findByRole('button', { name: 'Cancel' });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  fireEvent.click(cancel);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(mutations).toHaveLength(2);
  fireEvent.click(trigger);
  fireEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Clear App Data' }),
  );
  await screen.findByText('App data cleared.');
  expect(mutations).toEqual([
    ['/api/app-setup/deep-link', { ...target, uri }],
    ['/api/app-setup/permissions', { ...target, grant: [permission] }],
    ['/api/app-setup/clear-data', target],
  ]);
});

it('does not read or mutate when device control is disabled', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<DeviceWorkspace {...target} enabled={false} sessionTarget delta={false} />);
  for (const name of ['Install APK', 'Clear App Data', 'Open'])
    expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['test.zip', 1],
  ['empty.apk', 0],
  ['large.apk', 512 * 1024 * 1024 + 1],
] as const)('rejects %s before sending any bytes', async (name, size) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<InstallApk serial={target.serial} delta enabled />);
  const file = new File([], name);
  Object.defineProperty(file, 'size', { value: size });
  fireEvent.change(screen.getByLabelText('APK file'), { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: 'Install APK' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/\.apk|512 MiB/);
  expect(fetch).not.toHaveBeenCalled();
});

it('accepts the upload limit and handles a non-JSON response without exposing its body', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('<html>proxy error</html>', { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  render(<InstallApk serial={target.serial} delta enabled />);
  const file = new File([], 'exact.APK');
  Object.defineProperty(file, 'size', { value: 512 * 1024 * 1024 });
  fireEvent.change(screen.getByLabelText('APK file'), { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: 'Install APK' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The device request failed.');
  expect(fetch).toHaveBeenCalledTimes(1);
});
