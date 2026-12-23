import { useRef, useState } from 'react';
import { Upload, Zap } from 'lucide-react';
import { Button, Input, Switch } from '../../ui/primitives/index.ts';
import { request, failure } from './appSetup.ts';

export type InstallProps = { serial: string | null; delta: boolean; enabled: boolean };
export function InstallApk({
  serial,
  delta,
  enabled,
  onInstalled,
}: InstallProps & { onInstalled?: () => void }) {
  const filePicker = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [grant, setGrant] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const disabled = !enabled || !serial || busy;
  async function install() {
    if (disabled || (!file && !path.trim())) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (!/\.apk$/i.test(file?.name ?? path.trim())) throw new Error('Choose an .apk file.');
      if (file && (!file.size || file.size > 512 * 1024 * 1024))
        throw new Error('Choose a nonempty APK up to 512 MiB.');
      const route = 'app-setup/install-apk';
      const result = file
        ? await request(
            route +
              '?' +
              new URLSearchParams({ serial, filename: file.name, grantPermissions: String(grant) }),
            file,
          )
        : await request(route, { serial, apkPath: path.trim(), grantPermissions: grant });
      if (
        result.installed !== true ||
        result.serial !== serial ||
        typeof result.durationMs !== 'number' ||
        (result.method !== 'adb' && result.method !== 'android-cli-delta')
      )
        throw new Error('Installation could not be confirmed.');
      const mode =
        result.method === 'android-cli-delta'
          ? 'Fast Delta Install (--use-delta-install)'
          : 'ADB full install';
      setStatus(
        mode +
          ' · ' +
          result.durationMs +
          ' ms' +
          (result.fallbackReason ? ' · Delta unavailable, installed with ADB.' : '') +
          (typeof result.warning === 'string' ? ' ' + result.warning : ''),
      );
      onInstalled?.();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="apk-install grid min-w-0 gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void install();
      }}
    >
      <strong className="flex items-center gap-2">
        <Zap size={16} className="text-link" />
        {delta ? 'Fast Delta Install' : 'ADB full install'}
      </strong>
      <small>{delta ? 'Delta install is supported.' : 'Delta unavailable. Full install uses ADB.'}</small>
      <Input
        aria-label="Local APK path"
        placeholder="/path/to/app.apk"
        disabled={disabled}
        value={path}
        onChange={(e) => {
          if (file) {
            setFile(null);
            if (filePicker.current) filePicker.current.value = '';
          }
          setPath(e.target.value);
        }}
        autoComplete="off"
        maxLength={4096}
      />
      <input
        ref={filePicker}
        type="file"
        className="min-w-0 w-full text-xs"
        accept=".apk"
        aria-label="APK file"
        disabled={disabled}
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          setPath('');
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="touch-target flex items-center gap-2">
          Grant permissions
          <Switch checked={grant} disabled={disabled} onCheckedChange={setGrant} />
        </label>
        <Button type="submit" disabled={disabled || (!file && !path.trim())}>
          <Upload /> {busy ? 'Installing…' : 'Install APK'}
        </Button>
      </div>
      {!serial ? (
        <p>Select a device to install an APK.</p>
      ) : !enabled ? (
        <p>Connect and enable device control in Permissions.</p>
      ) : null}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
