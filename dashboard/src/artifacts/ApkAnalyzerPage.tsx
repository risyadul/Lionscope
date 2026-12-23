import { useEffect, useRef, useState } from 'react';
import { Activity, FileJson, Package, Upload } from 'lucide-react';
import type { AndroidCliStatusView } from '@lionscope/protocol/wire';
import { CliPopover } from '../components/topbar/Commands.tsx';
import { Select } from '../components/ui/Select.tsx';
import { Help } from '../ui/console/Help.tsx';
import { Button, Input } from '../ui/primitives/index.ts';
import { analyze, importAnalysis, MissingCli, recent, type Mode, type Report } from './analysis.ts';
import { AnalysisResults } from './AnalysisResults.tsx';

const picker =
  'touch-target h-9 w-full min-w-0 rounded-full border border-control-line bg-panel pl-3 text-[1rem] sm:text-sm';

function History({
  label,
  items,
  value,
  choose,
}: {
  label: string;
  items: Report[];
  value: string;
  choose: (id: string) => void;
}) {
  return (
    <label className="flex w-full min-w-0 items-center gap-2 text-ink-muted sm:max-w-80 [&>.select-wrap]:flex-1">
      <span className="shrink-0">{label}</span>
      <Select
        aria-label={label}
        className={picker + ' text-ink'}
        value={value}
        onChange={(event) => choose(event.target.value)}
      >
        {label === 'Baseline' && <option value="">None</option>}
        {items.map((item) => (
          <option key={item.id} value={item.id}>
            {[
              item.fileName,
              item.imported ? 'Imported' : null,
              item.analysisMode,
              item.analyzedAt && new Date(item.analyzedAt).toLocaleString(),
            ]
              .filter(Boolean)
              .join(' · ')}
          </option>
        ))}
      </Select>
    </label>
  );
}

export default function ApkAnalyzerPage({ cli }: { cli: AndroidCliStatusView | null }) {
  const [reports, setReports] = useState<Report[]>([]);
  const [selected, select] = useState('');
  const [baseline, compare] = useState('');
  const [available, setAvailable] = useState<boolean>();
  const [loadError, setLoadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<Mode>('all');
  const [path, setPath] = useState('');
  const [status, setStatus] = useState('');
  const active = useRef<AbortController | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const json = useRef<HTMLInputElement>(null);
  const current = reports.find((item) => item.id === selected) ?? reports[0];
  const others = reports.filter((item) => item !== current);
  const before = others.find((item) => item.id === baseline);
  const results = current && <AnalysisResults key={current.id} report={current} before={before} />;

  useEffect(() => {
    const controller = new AbortController();
    historyRequest.current = controller;
    const signal = controller.signal;
    void recent(signal)
      .then(({ androidCli, analyses }) => {
        if (signal.aborted) return;
        setLoadError(false);
        setAvailable(androidCli.capabilities.analyze);
        setReports((previous) => [...previous.filter((item) => item.imported), ...analyses].slice(0, 20));
      })
      .catch(() => {
        if (!signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
  }, [cli, retry]);

  useEffect(() => () => active.current?.abort(), []);
  function cancel() {
    active.current?.abort();
    active.current = null;
    setStatus('');
  }
  async function run(source: string | File, importing = false) {
    if (active.current || (!importing && !available)) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setError('');
    setStatus(importing ? 'Reading JSON…' : typeof source === 'string' ? 'Analyzing…' : 'Uploading…');
    try {
      const report =
        importing && typeof source !== 'string'
          ? await importAnalysis(source)
          : await analyze(source, mode, signal, (percent) => {
              if (!signal.aborted) setStatus(percent === 100 ? 'Analyzing…' : 'Uploading ' + percent + '%');
            });
      if (signal.aborted) return;
      // A history request started before this POST can return a stale cache snapshot.
      if (!importing) historyRequest.current?.abort();
      setReports((previous) => [report, ...previous.filter((item) => item.id !== report.id)].slice(0, 20));
      select(report.id);
      compare('');
    } catch (reason) {
      if (signal.aborted) return;
      if (reason instanceof MissingCli) {
        historyRequest.current?.abort();
        setAvailable(false);
      }
      setError(reason instanceof Error ? reason.message : 'Analysis failed. Try again.');
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setStatus('');
      }
    }
  }

  return (
    <div className="mx-auto grid max-w-[1400px] min-w-0 grid-cols-1 gap-3 text-sm text-ink tabular-nums [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto">
          <h1>APK Analyzer</h1>
          <p className="flex items-center gap-1.5 text-ink-muted">
            <Package size={15} aria-hidden />
            Local files · No device required
          </p>
        </div>
        {current && (
          <History
            label="Recent"
            items={reports}
            value={current.id}
            choose={(id) => {
              select(id);
              compare('');
            }}
          />
        )}
        {others.length > 0 && (
          <History label="Baseline" items={others} value={before?.id ?? ''} choose={compare} />
        )}
      </div>
      {available && (
        <form
          className="flex flex-col gap-3 rounded-xl border border-divider bg-panel p-4 lg:flex-row lg:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            if (path.trim()) void run(path.trim());
          }}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            const file = event.dataTransfer.files[0];
            if (file) void run(file);
          }}
        >
          <div className="flex items-center gap-1">
            <Select
              aria-label="Analysis mode"
              className={picker}
              disabled={!!status}
              value={mode}
              onChange={(event) => setMode(event.target.value === 'basic' ? 'basic' : 'all')}
            >
              <option value="all">Full (D8/R8)</option>
              <option value="basic">Basic (offline)</option>
            </Select>
            <Help label="About analysis modes">
              Full analysis downloads the R8 optimization pack on the first Android CLI run. If the pack is
              unavailable offline, analysis automatically falls back to Basic. Upload an APK, AAB, AAR or JAR
              up to 512 MiB.
            </Help>
          </div>
          <input
            hidden
            ref={upload}
            aria-label="Artifact file"
            type="file"
            accept=".apk,.aab,.aar,.jar"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void run(file);
            }}
          />
          <Button
            type="button"
            disabled={!!status}
            variant="outline"
            className="h-11 rounded-full border-dashed border-link bg-wash px-4 text-link"
            onClick={() => upload.current?.click()}
          >
            <Upload />
            Drop file or browse
          </Button>
          <span className="hidden text-ink-muted lg:block">or</span>
          <label className="flex min-w-0 items-center gap-2 text-ink-muted lg:flex-1">
            Host path
            <Input
              className="h-11 min-w-0 flex-1 rounded-full bg-raised px-4 font-mono text-ink"
              placeholder="/build/app.apk"
              value={path}
              disabled={!!status}
              onChange={(event) => setPath(event.target.value)}
            />
          </label>
          <Button
            className="h-11 rounded-full px-5 hover:bg-link"
            type="submit"
            disabled={!!status || !path.trim()}
          >
            <Activity />
            Analyze
          </Button>
        </form>
      )}
      {status && (
        <div className="flex items-center gap-3" role="status">
          {status}
          <Button variant="outline" onClick={cancel}>
            Cancel
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-slow-text">
          {error}
        </p>
      )}
      {loadError && (
        <p role="alert">
          Could not load recent analyses.{' '}
          <Button variant="link" onClick={() => setRetry((n) => n + 1)}>
            Retry
          </Button>
        </p>
      )}
      {available === undefined && !loadError && <p role="status">Loading recent analyses…</p>}
      {available && results}
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-divider bg-panel p-4">
        {!available && (
          <div className="mr-auto">
            <h2 className="font-semibold">Android CLI is optional</h2>
            <p className="text-ink-muted">
              Set up Android CLI to analyze files, or open a report in this browser.
            </p>
          </div>
        )}
        <input
          hidden
          ref={json}
          type="file"
          accept=".json,application/json"
          aria-label="Analysis JSON file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void run(file, true);
          }}
        />
        <Button variant="link" className="px-0" disabled={!!status} onClick={() => json.current?.click()}>
          <FileJson />
          Import analysis JSON
        </Button>
        {available === false && <CliPopover status={cli} setupLabel="Set up Android CLI" />}
      </div>
      {!available && results}
    </div>
  );
}
