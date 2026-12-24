import { Card } from '../../ui/primitives/index.ts';
import type { HttpExchange } from '@lionscope/protocol/wire';
import type { StatsInput } from '../../lib/stats.ts';
import type { ReactNode } from 'react';
import { EMPTY, formatFixed, formatInteger, formatMb } from '../../lib/format.ts';
import { JANK_FLAG_PERCENT, type LiveStats } from '../../lib/stats.ts';
import './stats.css';

type ReadoutProps = {
  label: string;
  value: string;
  unit?: string;
  /** Replaces the number with a short phrase when a number would mislead (e.g. 0 FPS). */
  note?: string;
  /** Measurement caveat: tooltip on hover, description for screen readers. */
  hint?: string;
  detail?: ReactNode;
  /** A second sub-line under `detail`. */
  subDetail?: ReactNode;
  flag?: ReactNode;
  values: number[];
};

function Readout({ label, value, unit, note, hint, detail, subDetail, flag, values }: ReadoutProps) {
  const isEmpty = value === EMPTY && note === undefined;
  return (
    <Card className="readout" data-empty={isEmpty || undefined} title={hint}>
      <dt className="overline">{label}</dt>
      <dd className="readout-body">
        {note === undefined ? (
          <span className="readout-value">
            {value}
            {unit && !isEmpty && <span className="readout-unit">{unit}</span>}
          </span>
        ) : (
          <span className="readout-note">{note}</span>
        )}
        <Sparkline values={values} />
        {flag}
        {detail && <span className="readout-detail mono">{detail}</span>}
        {subDetail && <span className="readout-detail mono">{subDetail}</span>}
        {hint && <span className="sr-only">{hint}</span>}
      </dd>
    </Card>
  );
}

function WarningFlag({ children }: { children: ReactNode }) {
  return (
    <span className="readout-flag">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 0.8 9.6 9.2H0.4Z" fill="currentColor" />
      </svg>
      <span className="readout-flag-label">{children}</span>
    </span>
  );
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const low = Math.min(...values);
  const range = Math.max(...values) - low;
  const points = values
    .map((v, i) => [(100 * i) / (values.length - 1), range ? 22 - (20 * (v - low)) / range : 12].join(','))
    .join(' ');
  return (
    <svg className="spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden>
      <polygon points={'0,24 ' + points + ' 100,24'} fill="currentColor" opacity=".12" />
      <polyline
        points={points}
        stroke="currentColor"
        strokeWidth="1.6"
        vectorEffect="non-scaling-stroke"
        fill="none"
      />
    </svg>
  );
}

type Props = {
  series?: StatsInput & { http: readonly HttpExchange[] };
  network?: boolean;
  now?: number;
  stats: LiveStats;
};

export function StatStrip({ stats, series, network, now = 0 }: Props) {
  const cpu = series?.cpu.slice(-30) ?? [];
  const frames = series?.frames.slice(-30) ?? [];
  const requests = Array<number>(30).fill(0);
  if (network)
    for (const exchange of series?.http ?? []) {
      const index = 29 - Math.floor((now - exchange.ts) / 1000);
      if (index >= 0 && index < 30) requests[index] = (requests[index] ?? 0) + 1;
    }

  const jankFlag =
    stats.jankPercent !== null && stats.jankPercent >= JANK_FLAG_PERCENT ? (
      <WarningFlag>janky</WarningFlag>
    ) : null;
  const overBudget =
    stats.p90Ms !== null && stats.p90Ms > stats.frameIntervalMs ? (
      <WarningFlag>over budget</WarningFlag>
    ) : null;

  return (
    <div className="stat-strip">
      <dl className="readouts" aria-label="Live readouts">
        <Readout
          label="CPU"
          values={cpu.map((x) => x.percent)}
          value={formatFixed(stats.cpuPercent, 1)}
          unit="%"
          detail={
            stats.cpuSingleCorePercent === null
              ? null
              : `${formatFixed(stats.cpuSingleCorePercent, 0)}% 1-core`
          }
        />

        <Readout
          label="Memory (PSS)"
          values={series?.memory.slice(-30).map((x) => x.totalPssKb) ?? []}
          value={formatMb(stats.pssMb)}
          unit="MB"
          detail={
            stats.javaMb === null ? null : (
              <>
                J {formatMb(stats.javaMb)} · N {formatMb(stats.nativeMb)}
              </>
            )
          }
        />
        <Readout
          label="FPS"
          values={frames.map((x) => x.fps)}
          flag={overBudget}
          detail={stats.p90Ms !== null ? 'p90 ' + formatFixed(stats.p90Ms, 1) + ' ms' : null}
          subDetail={
            stats.p90Ms !== null ? (
              <>
                <span>{'budget ' + formatFixed(stats.frameIntervalMs, 1) + ' ms'}</span>
                {stats.isFrameIntervalAssumed && <span className="block">assumed — no vsync data yet</span>}
              </>
            ) : null
          }
          value={formatFixed(stats.fps, 0)}
          note={stats.fps === 0 ? stats.noFramesLabel : undefined}
          hint={stats.fps === 0 ? stats.noFramesHint : undefined}
        />
        <Readout
          label="Late frames"
          values={frames.filter((x) => x.frameCount > 0).map((x) => (100 * x.jankCount) / x.frameCount)}
          value={formatFixed(stats.jankPercent, 1)}
          unit="%"
          flag={jankFlag}
          hint={stats.hasNoUiFrames ? stats.noFramesHint : 'Jank · 30 s'}
          detail={
            stats.renderedFrames > 0
              ? `${formatInteger(stats.jankFrames)} / ${formatInteger(stats.renderedFrames)} frames`
              : stats.hasNoUiFrames
                ? stats.noFramesLabel
                : 'no frames'
          }
          subDetail={stats.renderedFrames > 0 ? 'slow ' + formatInteger(stats.slowFrames) : null}
        />
        <Readout
          label="Network"
          values={network ? requests : []}
          value={network ? formatInteger(requests.reduce((a, b) => a + b, 0)) : EMPTY}
          detail={network ? 'HTTP · 30 s' : 'Needs HTTP SDK'}
        />
        <Readout label="Threads" values={cpu.map((x) => x.threads)} value={formatInteger(stats.threads)} />
      </dl>
    </div>
  );
}
