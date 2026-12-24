import { Badge, StatCard } from '../../ui/primitives/index.ts';
import type { AppStartupRun } from '@lionscope/protocol/wire';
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
    <StatCard
      className="readout"
      data-empty={isEmpty || undefined}
      title={hint}
      label={<span className="overline">{label}</span>}
      value={
        note === undefined ? (
          <span className="readout-value">
            {value}
            {unit && !isEmpty && <span className="readout-unit">{unit}</span>}
          </span>
        ) : (
          <span className="readout-note">{note}</span>
        )
      }
    >
      <Sparkline values={values} />
      <div className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {flag}
        {detail && <span className="readout-detail mono">{detail}</span>}
        {subDetail && <span className="readout-detail mono">{subDetail}</span>}
        {hint && <span className="sr-only">{hint}</span>}
      </div>
    </StatCard>
  );
}

function WarningFlag({ children }: { children: ReactNode }) {
  return (
    <Badge className="readout-flag" variant="slow">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 0.8 9.6 9.2H0.4Z" fill="currentColor" />
      </svg>
      <span className="readout-flag-label">{children}</span>
    </Badge>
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
  series?: StatsInput;
  startups?: readonly AppStartupRun[];
  stats: LiveStats;
};

export function StatStrip({ stats, series, startups = [] }: Props) {
  const cpu = series?.cpu.slice(-30) ?? [];
  const frames = series?.frames.slice(-30) ?? [];
  const launch = startups.findLast((run) => run.ttidMs !== null);
  const timings = startups
    .filter((run) => run.type === launch?.type && run.source === launch?.source)
    .slice(-30)
    .flatMap((run) => run.ttidMs ?? []);
  const jankFlag =
    stats.jankPercent !== null && stats.jankPercent >= JANK_FLAG_PERCENT ? (
      <WarningFlag>Janky</WarningFlag>
    ) : null;
  const overBudget =
    stats.p90Ms !== null && stats.p90Ms > stats.frameIntervalMs ? (
      <WarningFlag>Over Budget</WarningFlag>
    ) : null;

  return (
    <div className="stat-strip">
      <div className="readouts grid grid-cols-4" aria-label="Live readouts">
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
          label="Frame rate"
          unit="FPS"
          values={frames.map((x) => x.fps)}
          flag={
            <>
              {overBudget}
              {jankFlag}
            </>
          }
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
          label="App startup"
          values={timings}
          value={formatInteger(launch?.ttidMs ?? null)}
          unit="ms"
          detail={launch ? launch.source.toUpperCase() + ' · ' + launch.type + ' TTID' : 'Awaiting launch'}
        />
      </div>
    </div>
  );
}
