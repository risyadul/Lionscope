import type { useSystemTraceCapture } from '../../hooks/useSystemTraceCapture.ts';
import { useState, type ReactNode } from 'react';
import { Activity, Database } from 'lucide-react';
import type { AndroidCliCapabilities } from '@lionscope/protocol/wire';
import {
  Button,
  PageHeader,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Switch,
} from '../../ui/primitives/index.ts';
import { Select } from '../ui/Select.tsx';
import { mutate, traceSchema, useResource } from './api.ts';
import { formatBytesCompact } from '../../lib/screenVisits.ts';

type Target = { serial: string; packageName: string };
type Props = {
  mirror?: ReactNode;
  target: Target | null;
  api: number | null;
  cli?: Pick<AndroidCliCapabilities, 'systemtrace' | 'systemtracePrepare' | 'heapdump' | 'composeTracing'>;
  onHeap: () => void;
  control: ReturnType<typeof useSystemTraceCapture>;
};
const unsupported = 'Requires Android 10 (API 29+); SDK spans remain active';

export function CaptureTools({ mirror, target, api, cli, onHeap, control }: Props) {
  const [open, setOpen] = useState<'trace' | 'heap' | null>(null);
  const [duration, setDuration] = useState(30000);
  const [preset, setPreset] = useState('default');
  const [compose, setCompose] = useState(false);
  const [graph, setGraph] = useState(false);
  const [gc, setGc] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const watch = control.phase === 'recording';
  const traceBusy = control.phase !== 'idle' && !watch;
  const same = (t: Target) => t.serial === target?.serial && t.packageName === target.packageName;
  const status = useResource(
    target && !traceBusy && (open === 'trace' || watch) ? '/api/system-trace' : null,
    traceSchema,
    JSON.stringify([target, control.phase]),
    watch ? 2500 : 0,
    (data) => control.syncRecording(data.activeCaptures.some(same)),
  );
  const active = status.data?.activeCaptures.some(same);
  const prepared = status.data?.preparedSessions.some(same);
  const occupied = [...(status.data?.activeCaptures ?? []), ...(status.data?.preparedSessions ?? [])].some(
    (t) => t.serial === target?.serial && !same(t),
  );
  const processor = status.data?.traceProcessor;
  const reason = api !== null && api < 29 ? unsupported : !target ? 'Start profiling an app first.' : null;
  const heapReason = api !== null && api < 29 ? 'Requires Android 10 (API 29+)' : reason;
  const advanced = (api ?? 0) >= 31 && cli?.systemtrace;
  const perfetto = graph && (api ?? 0) >= 31;
  const config = {
    ...target,
    durationMs: duration,
    ...(prepared ? {} : advanced ? { preset, compose: compose && cli.composeTracing } : { engine: 'adb' }),
  };
  async function run(action: 'capture' | 'start' | 'prepare' | 'stop' | 'trace-processor/download') {
    if (!target || pending || traceBusy) return;
    setPending(action);
    setError('');
    try {
      if (action === 'capture') {
        await mutate('/api/heap-dumps/capture', {
          ...target,
          type: perfetto ? 'perfetto' : 'hprof',
          gc: !perfetto && gc,
        });
        setOpen(null);
        onHeap();
      } else {
        control.clearError();
        if (action === 'start') await control.start(config);
        else if (action === 'stop') await control.stop(target.serial);
        else if (action === 'trace-processor/download') await control.confirmTraceProcessorDownload();
        else await mutate('/api/system-trace/prepare', config);
        status.refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Capture failed.');
    } finally {
      setPending('');
    }
  }
  const change = (tool: 'trace' | 'heap', show: boolean) => {
    setOpen(show ? tool : null);
    if (show) setError('');
  };
  const busy = Boolean(pending) || traceBusy;
  return (
    <PageHeader className="perf-head" title="Performance">
      {mirror}
      <Popover open={open === 'trace'} onOpenChange={(v) => change('trace', v)}>
        <span title={reason ?? undefined}>
          <PopoverTrigger
            title={reason ?? undefined}
            disabled={!!reason}
            render={<Button variant="primary" shape="pill" className="perf-action" size="sm" />}
          >
            <Activity aria-hidden />
            {watch ? 'Recording trace' : 'Record trace'}
          </PopoverTrigger>
        </span>
        <PopoverContent align="end" className="perf-popup">
          <PopoverTitle>Perfetto system trace</PopoverTitle>
          {occupied ? (
            <p>Another app has a trace on this device.</p>
          ) : active ? (
            <Button disabled={busy} onClick={() => void run('stop')}>
              Stop
            </Button>
          ) : (
            <>
              <label>
                Duration
                <Select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
                  {[10, 30, 60, 120].map((s) => (
                    <option key={s} value={s * 1000}>
                      {s === 120 ? 'Manual up to 120 s' : s + ' s'}
                    </option>
                  ))}
                </Select>
              </label>
              {prepared ? (
                <p>Prepared · Start with the saved trace options.</p>
              ) : advanced ? (
                <>
                  <label>
                    Preset
                    <Select value={preset} onChange={(e) => setPreset(e.target.value)}>
                      <option>default</option>
                      <option>graphics</option>
                    </Select>
                  </label>
                  <label>
                    Trace Jetpack Compose
                    <Switch
                      checked={compose && cli.composeTracing}
                      disabled={!cli.composeTracing}
                      onCheckedChange={setCompose}
                    />
                  </label>
                  {!cli.composeTracing && <p>This CLI lacks Compose tracing.</p>}
                </>
              ) : (
                <p>ADB CPU frames only · Compose/GPU tracing requires Android 12+ and Android CLI</p>
              )}
              <div className="flex flex-wrap gap-2">
                {prepared ? (
                  <Button variant="outline" disabled={busy} onClick={() => void run('stop')}>
                    Cancel preparation
                  </Button>
                ) : (
                  advanced && (
                    <Button
                      variant="outline"
                      disabled={busy || !cli.systemtracePrepare || !status.data}
                      onClick={() => void run('prepare')}
                    >
                      Prepare
                    </Button>
                  )
                )}
                <Button disabled={busy || !status.data} onClick={() => void run('start')}>
                  Start trace
                </Button>
              </div>
            </>
          )}
          {!watch && processor?.status === 'confirmation_required' && (
            <>
              <p>
                Analysis needs a one-time download of trace_processor_shell {processor.version}{' '}
                {processor.sizeBytes !== undefined ? '(' + formatBytesCompact(processor.sizeBytes) + ')' : ''}
                . Capture works without it.
              </p>
              <Button variant="outline" disabled={busy} onClick={() => void run('trace-processor/download')}>
                Confirm download
              </Button>
            </>
          )}
          {status.error && (
            <p role="alert">
              {status.error}{' '}
              <Button variant="outline" onClick={status.refresh}>
                Retry
              </Button>
            </p>
          )}
          {busy && <p role="status">Working…</p>}
          {(error || control.error) && <p role="alert">{error || control.error}</p>}
        </PopoverContent>
      </Popover>
      <Popover open={open === 'heap'} onOpenChange={(v) => change('heap', v)}>
        <span title={heapReason ?? undefined}>
          <PopoverTrigger
            title={heapReason ?? undefined}
            disabled={!!heapReason}
            render={<Button variant="outline" size="sm" />}
          >
            <Database aria-hidden />
            Dump heap
          </PopoverTrigger>
        </span>
        <PopoverContent align="end" className="perf-popup">
          <PopoverTitle>Dump heap</PopoverTitle>
          <fieldset>
            <legend>Format</legend>
            <label>
              <input type="radio" name="heap-format" checked={!perfetto} onChange={() => setGraph(false)} />
              HPROF · API 29+
            </label>
            <label>
              <input
                type="radio"
                name="heap-format"
                checked={perfetto}
                disabled={(api ?? 0) < 31}
                onChange={() => setGraph(true)}
              />
              Perfetto heap graph · API 31+
            </label>
          </fieldset>
          <label>
            Force GC before dump (--gc)
            <Switch disabled={perfetto} checked={gc && !perfetto} onCheckedChange={setGc} />
          </label>
          {perfetto && <p>HPROF only · GC is off</p>}
          {!cli?.heapdump && <p>CLI optional for profiling. Install Android CLI with heapdump to capture.</p>}
          <p>The app may pause. Keep raw dumps private.</p>
          <Button disabled={busy || !cli?.heapdump} onClick={() => void run('capture')}>
            {busy ? 'Working…' : perfetto ? 'Capture heap graph' : 'Capture HPROF'}
          </Button>
          {error && <p role="alert">{error}</p>}
        </PopoverContent>
      </Popover>
    </PageHeader>
  );
}
