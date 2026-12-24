import { useEffect, useRef, useState } from 'react';
import { ArrowRight, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import {
  Button,
  PageHeader,
  Input,
  Switch,
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogClose,
} from '../../ui/primitives/index.ts';
import './workspace.css';
import { AgentPanel } from './AgentPanel.tsx';
import { InstallApk, type InstallProps } from './InstallApk.tsx';
import { permissions, notifications, request, failure, type Target } from './appSetup.ts';

function useList<T>(
  load: (target: Target, signal: AbortSignal) => Promise<T[]>,
  target: Target | null,
  revision: number,
) {
  const [result, setResult] = useState<{ key: string; items: T[]; error: string } | null>(null);
  const serial = target?.serial;
  const packageName = target?.packageName;
  const key = JSON.stringify([serial, packageName, revision]);
  useEffect(() => {
    if (!serial || !packageName) return;
    const controller = new AbortController();
    const { signal } = controller;
    void load({ serial, packageName }, signal).then(
      (items) => {
        if (!signal.aborted) setResult({ key, items, error: '' });
      },
      (error) => {
        if (!signal.aborted) setResult({ key, items: [], error: failure(error) });
      },
    );
    return () => controller.abort();
  }, [key, load, serial, packageName]);
  return result?.key === key ? { ...result, pending: false } : { items: [], error: '', pending: !!target };
}

function ClearData({
  target,
  disabled,
  onClear,
}: {
  target: Target;
  disabled: boolean;
  onClear: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog>
      <AlertDialogTrigger disabled={disabled} render={<Button variant="destructive" />}>
        <TriangleAlert />
        Clear App Data
      </AlertDialogTrigger>
      <AlertDialogContent initialFocus={cancel}>
        <AlertDialogTitle>Clear app data?</AlertDialogTitle>
        <AlertDialogDescription className="break-all">
          This stops {target.packageName} on {target.serial}, deletes its local files, settings and databases,
          and resets permissions. This cannot be undone.
        </AlertDialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <AlertDialogClose ref={cancel} render={<Button variant="outline" />}>
            Cancel
          </AlertDialogClose>
          <AlertDialogClose disabled={disabled} render={<Button variant="destructive" />} onClick={onClear}>
            Clear App Data
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function DeviceWorkspace({
  serial,
  packageName,
  enabled,
  delta,
  sessionTarget,
}: InstallProps & { packageName: string | null; sessionTarget: boolean }) {
  const [uri, setUri] = useState('');
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const target = enabled && serial && packageName && sessionTarget ? { serial, packageName } : null;
  const access = useList(permissions, target, revision);
  const alerts = useList(notifications, target, revision);
  const reload = () => refresh((v) => v + 1);
  const blocked = !enabled
    ? 'Connect and enable device control in Permissions.'
    : 'Start a session for this app to manage permissions and read notifications.';
  async function perform(action: 'deep-link' | 'permissions' | 'clear-data', args: Record<string, unknown>) {
    if (!enabled || !serial || busy || (action !== 'deep-link' && !target)) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await request('app-setup/' + action, {
        serial,
        ...(packageName ? { packageName } : {}),
        ...args,
      });
      if (
        result.serial !== serial ||
        (packageName && result.packageName !== packageName) ||
        (action === 'clear-data' && result.cleared !== true)
      )
        throw new Error('Could not confirm the device response.');
      setMessage(
        action === 'clear-data'
          ? 'App data cleared.'
          : action === 'deep-link'
            ? 'Deep link opened.'
            : 'Permissions updated.',
      );
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
      if (action !== 'deep-link') reload();
    }
  }
  return (
    <section className="device-workspace tabular-nums" aria-label="Device & E2E">
      <PageHeader title="Device &amp; E2E" />
      <section className="device-card setup-card">
        <header>
          <h2>App Setup</h2>
          <code>{packageName ?? 'No app selected'}</code>
        </header>
        <div className="setup-tools">
          <InstallApk serial={serial} enabled={enabled} delta={delta} onInstalled={reload} />
          <div className="setup-actions">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (uri.trim()) void perform('deep-link', { uri: uri.trim() });
              }}
            >
              <label className="overline" htmlFor="deep-uri">
                Deep Link
              </label>
              <div className="flex gap-2">
                <Input
                  id="deep-uri"
                  placeholder="shopdemo://checkout/cart"
                  autoComplete="off"
                  value={uri}
                  maxLength={2048}
                  disabled={!enabled || !serial || busy}
                  onChange={(e) => setUri(e.target.value)}
                />
                <Button variant="outline" type="submit" disabled={!enabled || !serial || busy || !uri.trim()}>
                  <ArrowRight />
                  Open
                </Button>
              </div>
            </form>
            <h3 className="overline">Runtime permissions</h3>
            {!target ? (
              <p>{blocked}</p>
            ) : access.error ? (
              <p role="alert">{access.error}</p>
            ) : access.pending ? (
              <p>Reading permissions…</p>
            ) : !access.items.length ? (
              <p>No runtime permissions.</p>
            ) : (
              <div className="permission-list">
                {access.items.map((p) => (
                  <label key={p.name} title={p.name} className="touch-target">
                    {p.name.replace(/^android\.permission\./, '')}
                    <Switch
                      aria-label={p.name}
                      checked={p.granted}
                      disabled={busy}
                      onCheckedChange={(grant) =>
                        void perform('permissions', { [grant ? 'grant' : 'revoke']: [p.name] })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
        <footer>
          <div>
            <strong>Reset app storage</strong>
            <p>Deletes local files and settings.</p>
          </div>
          {target ? (
            <ClearData target={target} disabled={busy} onClear={() => void perform('clear-data', {})} />
          ) : (
            <Button variant="destructive" disabled>
              Clear App Data
            </Button>
          )}
        </footer>
        {error && <p role="alert">{error}</p>}
        {(busy || message) && <p role="status">{busy ? 'Working…' : message}</p>}
      </section>
      <section className="device-card notifications">
        <header>
          <h2>Active Notifications</h2>
          <span className="flex items-center gap-1">
            <ShieldCheck size={15} />
            Credentials redacted
          </span>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Refresh notifications and permissions"
            disabled={!target || busy || alerts.pending || access.pending}
            onClick={reload}
          >
            <RefreshCw />
          </Button>
        </header>
        {!target ? (
          <p>{blocked}</p>
        ) : alerts.error ? (
          <p role="alert">{alerts.error}</p>
        ) : alerts.pending ? (
          <p>Reading notifications…</p>
        ) : !alerts.items.length ? (
          <p>No active notifications.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Package</th>
                <th>Title</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {alerts.items.map((n, i) => (
                <tr key={i}>
                  <td>
                    <code>{packageName}</code>
                  </td>
                  <td>
                    {n.title ?? 'Untitled'}
                    {n.systemRedacted && ' · Hidden by Android'}
                  </td>
                  <td>
                    {n.postTime ? (
                      <time dateTime={n.postTime} title={n.postTime}>
                        {new Date(n.postTime).toLocaleTimeString()}
                      </time>
                    ) : (
                      'Unknown'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <AgentPanel />
    </section>
  );
}
