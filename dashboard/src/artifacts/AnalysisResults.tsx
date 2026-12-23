import { useState, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { NOT_AVAILABLE_YET as unavailable } from '@lionscope/protocol/reports';
import { Input } from '../ui/primitives/index.ts';
import type { Report } from './analysis.ts';

const panel = 'min-w-0 rounded-xl border border-divider bg-panel p-4';
const title = 'text-base font-semibold';
type Value = number | null | undefined;
function count(n: Value) {
  return n == null ? unavailable : n.toLocaleString('en-US');
}
function size(n: Value) {
  if (n == null) return unavailable;
  const unit = Math.abs(n) >= 1048576 ? 2 : Math.abs(n) >= 1024 ? 1 : 0;
  return (
    (n / 1024 ** unit).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' ' + ['B', 'KiB', 'MiB'][unit]
  );
}

function Metric({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <section className={panel + ' grid grid-cols-1 content-between gap-2'}>
      <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">{label}</h2>
      <strong
        className={
          value === unavailable
            ? 'text-base font-medium text-ink-muted'
            : 'text-[clamp(22px,2.2vw,34px)] leading-tight tracking-tight'
        }
      >
        {value}
      </strong>
      <div className="text-xs text-ink-muted">{children}</div>
    </section>
  );
}

function DEXBar({ d8, r8 }: { d8: Value; r8: Value }) {
  if (d8 == null || r8 == null || Math.max(d8, r8) === 0) return null;
  const smaller = Math.min(d8, r8);
  const larger = Math.max(d8, r8);
  const split = (100 * smaller) / larger;
  return (
    <figure className="mt-3">
      <svg width="100%" height="24" className="rounded-md" aria-hidden>
        <rect width={split + '%'} height="24" fill="var(--data-1)" />
        <rect
          x={split + '%'}
          width={100 - split + '%'}
          height="24"
          fill="var(--data-2)"
          stroke="var(--panel)"
          strokeWidth="2"
        />
      </svg>
      <figcaption className="mt-1 flex flex-wrap justify-between gap-1 text-xs text-ink-muted">
        <span>
          {d8 >= r8 ? 'R8' : 'D8'} · {size(smaller)}
        </span>
        <span>
          {d8 >= r8 ? 'Saved' : 'Increase'} · {size(larger - smaller)}
        </span>
      </figcaption>
    </figure>
  );
}

function Breakdown({ report, before }: { report: Report; before?: Report }) {
  const { manifest: m, dex: d } = report;
  const b = before?.dex;
  const rows: [string, Value, Value, typeof count][] = [
    ['Artifact size', report.fileSizeBytes, before?.fileSizeBytes, size],
    ['Uncompressed DEX', d?.uncompressedDexSizeBytes, b?.uncompressedDexSizeBytes, size],
    ['D8 DEX', d?.d8DexSizeBytes, b?.d8DexSizeBytes, size],
    ['R8 DEX', d?.r8DexSizeBytes, b?.r8DexSizeBytes, size],
    ['Methods', d?.methodsCount, b?.methodsCount, count],
    ['Classes', d?.classesCount, b?.classesCount, count],
  ];
  const metadata = [
    ['Package', m?.packageName],
    ['Version name', m?.versionName],
    ['Version code', m?.versionCode],
    ['Min SDK', m?.minSdk],
    ['Target SDK', m?.targetSdk],
    ['Debuggable', m?.debuggable],
    ['Profileable', m?.profileable],
  ];
  return (
    <section className={panel}>
      <h2 className={title}>Artifact breakdown</h2>
      <DEXBar d8={d?.d8DexSizeBytes} r8={d?.r8DexSizeBytes} />
      <table className="mt-3 w-full table-fixed text-right text-xs">
        <thead className="text-ink-muted">
          <tr>
            <th className="text-left">Metric</th>
            <th>Current</th>
            {before && <th>Change</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, value, base, format]) => {
            const delta = value != null && base != null ? value - base : null;
            return (
              <tr key={label} className="border-t border-divider">
                <th scope="row" className="py-2 pr-1 text-left font-medium">
                  {label}
                </th>
                <td
                  className="font-mono"
                  title={format === size && value != null ? count(value) + ' bytes' : undefined}
                >
                  {format(value)}
                </td>
                {before && (
                  <td className="pl-1 font-mono">
                    {delta === null
                      ? unavailable
                      : (delta < 0 ? '−' : delta > 0 ? '+' : '') + format(Math.abs(delta))}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <h3 className={title + ' mt-3 border-t border-divider pt-3'}>Manifest</h3>
      <dl className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
        {metadata.map(([label, value]) => (
          <div key={String(label)} className={label === 'Package' ? 'col-span-full' : ''}>
            <dt className="text-xs text-ink-muted">{label}</dt>
            <dd className="font-mono">{value == null ? unavailable : String(value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Diagnostics({ report }: { report: Report }) {
  const warnings = report.keepRuleWarnings;
  return (
    <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={title}>R8 diagnostics</h2>
        {warnings.length > 0 && (
          <span className="flex items-center gap-1 text-mid-text">
            <TriangleAlert size={15} aria-hidden />
            {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-ink-muted">R8 version · {report.r8Version ?? unavailable}</p>
      {warnings.length === 0 && (
        <p className="mt-3">
          {report.partial || report.analysisMode === 'basic' || report.dex?.r8DexSizeBytes == null
            ? unavailable
            : 'No keep-rule warnings'}
        </p>
      )}
      {warnings.map(({ message, rule, code }, index) => (
        <div key={index} className="mt-3 border-t border-divider pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-dashed border-control-line px-1.5 text-xs">Suspected</span>
            <strong className="font-medium">{message}</strong>
          </div>
          {rule && (
            <details>
              <summary className="touch-target mt-2 cursor-pointer py-1">
                <span className="mr-2 rounded border border-control-line px-1.5 text-xs">Measured</span>
                Reported rule
              </summary>
              <code className="block rounded bg-raised p-2">{rule}</code>
            </details>
          )}
          <span className="font-mono text-xs text-ink-muted">{code}</span>
        </div>
      ))}
    </section>
  );
}

function Permissions({ report, before }: { report: Report; before?: Report }) {
  const [search, setSearch] = useState('');
  const current = new Set(report.manifest?.permissions);
  const previous = new Set(before?.manifest?.permissions);
  const comparing = !!(before?.manifest && report.manifest);
  const permissions = [...new Set([...current, ...previous])].filter(
    (p) => (comparing || current.has(p)) && p.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className={panel}>
      <h2 className={title}>Permissions{comparing ? ' diff' : ''}</h2>
      {before && !comparing && <p className="text-ink-muted">Comparison · {unavailable}</p>}
      {!report.manifest ? (
        <p>{unavailable}</p>
      ) : (
        <>
          <Input
            type="search"
            className="mt-3 rounded-full"
            aria-label="Filter permissions"
            placeholder="Filter permissions"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <ul className="mt-3 max-h-72 overflow-auto">
            {permissions.map((p) => (
              <li
                key={p}
                className="flex items-center justify-between gap-2 border-t border-divider py-3 text-xs"
              >
                <code>{p}</code>
                {comparing && (
                  <span
                    className={
                      !previous.has(p)
                        ? 'shrink-0 text-slow-text'
                        : !current.has(p)
                          ? 'shrink-0 text-ok-text'
                          : 'shrink-0 text-ink-muted'
                    }
                  >
                    {!previous.has(p) ? '+ Added' : !current.has(p) ? '− Removed' : 'Unchanged'}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {!permissions.length && (
            <p className="text-ink-muted">{search ? 'No matching permissions' : 'No permissions reported'}</p>
          )}
        </>
      )}
    </section>
  );
}

export function AnalysisResults({ report, before }: { report: Report; before?: Report }) {
  const d = report.dex;
  const savings = d?.estimatedSavingsBytes;
  const ratio = d?.estimatedSavingsRatio;
  return (
    <>
      {report.partial && (
        <p role="status" className="rounded-xl bg-raised p-3">
          The R8 optimization pack was unavailable offline. Showing Basic results.
        </p>
      )}
      <div className="grid gap-3 min-[520px]:grid-cols-2 lg:grid-cols-4">
        <Metric label="Artifact size" value={size(report.fileSizeBytes)}>
          {report.imported ? 'Imported · ' : ''}
          {report.fileName}
        </Metric>
        <Metric label="D8 vs R8 DEX" value={size(d?.d8DexSizeBytes)}>
          <div className="flex items-center justify-between gap-2">
            R8 · {size(d?.r8DexSizeBytes)}
            {d?.d8DexSizeBytes != null &&
              d.r8DexSizeBytes != null &&
              Math.max(d.d8DexSizeBytes, d.r8DexSizeBytes) > 0 && (
                <svg aria-hidden width="72" height="18">
                  {[d.d8DexSizeBytes, d.r8DexSizeBytes].map((bytes, index) => (
                    <rect
                      key={index}
                      y={index * 11}
                      height="7"
                      rx="3"
                      width={(72 * bytes) / Math.max(d.d8DexSizeBytes!, d.r8DexSizeBytes!)}
                      fill={index ? 'var(--data-1)' : 'var(--data-2)'}
                    />
                  ))}
                </svg>
              )}
          </div>
        </Metric>
        <Metric
          label="R8 savings"
          value={
            ratio == null || (savings != null && savings < 0) ? unavailable : (ratio * 100).toFixed(1) + '%'
          }
        >
          {savings == null ? (
            unavailable
          ) : (
            <span className="flex items-center gap-2">
              <span
                aria-hidden
                className={
                  savings < 0 ? 'size-2 rotate-45 bg-mid' : 'size-2 rounded-full border-2 border-data-1'
                }
              />
              {size(Math.abs(savings))} {savings < 0 ? 'increase' : 'saved'}
            </span>
          )}
        </Metric>
        <Metric label="DEX methods / classes" value={count(d?.methodsCount)}>
          Classes · {count(d?.classesCount)}
        </Metric>
      </div>
      <div className="grid min-w-0 items-start gap-3 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <Breakdown report={report} before={before} />
        <div className="grid min-w-0 gap-3">
          <Diagnostics report={report} />
          <Permissions report={report} before={before} />
        </div>
      </div>
    </>
  );
}
