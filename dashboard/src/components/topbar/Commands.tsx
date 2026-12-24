import { useContext, useState } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { Check, Copy, RotateCcw, X, Zap, Terminal } from 'lucide-react';
import type { AndroidCliStatusView } from '@lionscope/protocol/wire';
import { ServicesContext } from '../../app/services.ts';
import {
  Button,
  buttonVariants,
  Popover,
  PopoverContent,
  PopoverTrigger,
  PopoverTitle,
} from '../../ui/primitives/index.ts';
import { InstallApk, type InstallProps } from '../device/InstallApk.tsx';
import { loadCli } from '../../lib/androidCli.ts';

const commands = 'brew tap android/tap\nbrew install android-cli';
const capabilities = {
  deltaInstall: 'Delta install',
  analyze: 'APK & R8 analysis',
  annotatedScreenshot: 'Annotated screenshots',
  systemtrace: 'System trace',
  heapdump: 'JVM heap dump',
  screenResolve: 'Screen resolution',
  systemtracePrepare: 'Trace preparation',
  composeTracing: 'Compose tracing',
  profilerSession: 'Profiler session',
} as const;
function Heading({ title }: { title: string }) {
  return (
    <div className="command-row">
      <PopoverTitle>{title}</PopoverTitle>
      <BasePopover.Close className="touch-target" aria-label="Close">
        <X size={16} />
      </BasePopover.Close>
    </div>
  );
}

export function CliPopover({
  status,
  setupLabel,
}: {
  status: AndroidCliStatusView | null;
  setupLabel?: string;
}) {
  const services = useContext(ServicesContext);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [hint, setHint] = useState(true);
  async function refresh() {
    if (!services || busy) return;
    setBusy(true);
    setMessage('');
    try {
      await loadCli(services.store, true);
      setMessage('Status updated.');
    } catch {
      setMessage('Could not check Android CLI. Try again.');
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(commands);
      setMessage('Commands copied.');
    } catch {
      setMessage('Select and copy the commands above.');
    }
  }
  return (
    <Popover>
      <PopoverTrigger
        className={buttonVariants({ variant: 'ghost', shape: 'pill', className: 'cli-trigger' })}
        data-ready={!!status?.installed}
      >
        <Terminal size={17} className="cli-icon" aria-hidden />
        {setupLabel ??
          (status?.installed ? (
            <>
              <span className="ready-dot" />
              CLI{' '}
              {status.version
                ? 'v' + status.version.replace(/^v/, '').split('.').slice(0, 2).join('.')
                : 'ready'}
            </>
          ) : (
            'CLI optional'
          ))}
      </PopoverTrigger>
      <PopoverContent className="command-card">
        <Heading title="Android CLI" />
        {status?.installed ? (
          <>
            {status.version && <strong className="break-all">Version {status.version}</strong>}
            {Object.entries(capabilities).map(([key, label]) => {
              const ready = status.capabilities[key as keyof typeof capabilities];
              return (
                <div className="command-row" key={key}>
                  <span>{label}</span>
                  <span data-ready={ready}>{ready ? 'Ready' : 'Unavailable'}</span>
                </div>
              );
            })}
          </>
        ) : (
          <>
            <strong>ADB profiling still works.</strong>
            {hint && (
              <div className="command-row">
                Add the CLI for tracing and APK analysis.
                <button aria-label="Dismiss hint" onClick={() => setHint(false)}>
                  <X size={14} />
                </button>
              </div>
            )}
            <span className="overline">macOS · Homebrew</span>
            <pre>{commands}</pre>
            <a
              href="https://developer.android.com/tools/agents/android-cli/download"
              target="_blank"
              rel="noreferrer"
            >
              Installation instructions
            </a>
          </>
        )}
        {status?.hints
          ?.filter((h) => h.code !== 'install_android_cli')
          .map((h) => (
            <p key={h.code}>{h.message}</p>
          ))}
        <div className="command-row">
          <Button variant="outline" shape="pill" disabled={busy} onClick={() => void refresh()}>
            <RotateCcw size={14} />
            {busy ? 'Checking…' : 'Re-check'}
          </Button>
          {!status?.installed && (
            <Button shape="pill" onClick={() => void copy()}>
              {message === 'Commands copied.' ? <Check size={14} /> : <Copy size={14} />}Copy commands
            </Button>
          )}
        </div>
        {message && <p role="status">{message}</p>}
      </PopoverContent>
    </Popover>
  );
}

export function InstallPopover({ delta, serial, enabled }: InstallProps) {
  return (
    <Popover>
      <PopoverTrigger
        className={buttonVariants({ variant: 'secondary', shape: 'pill', className: 'install-trigger' })}
      >
        <Zap size={15} />
        Install APK{delta ? ' · Delta' : ''}
      </PopoverTrigger>
      <PopoverContent className="command-card">
        <Heading title="Install APK" />
        <InstallApk serial={serial} enabled={enabled} delta={delta} />
      </PopoverContent>
    </Popover>
  );
}
