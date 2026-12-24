import { Button, Card, Badge } from '../../ui/primitives/index.ts';
import { PanelHelp } from '../performance/PanelHelp.tsx';
import { useMemo, useState } from 'react';
import type {
  AppStartupPhaseKind,
  AppStartupRun,
  AppStartupSource,
  AppStartupType,
  InflateSample,
  StallSample,
} from '@lionscope/protocol/wire';
import {
  APP_STARTUP_PHASE_LABELS,
  summarizeAppStartups,
  type AppStartupEnrichedRun,
  type StartupSourceSummary,
  type StartupTypeSummary,
} from '@lionscope/protocol/insights';
import { EMPTY, formatClock, formatFixed } from '../../lib/format.ts';
import './startup.css';

type FilterType = 'all' | AppStartupType;

type Props = {
  runs: readonly AppStartupRun[];
  stalls: readonly StallSample[];
  inflates: readonly InflateSample[];
  isSdkCapable: boolean;
};

const COMPARE_TYPES: readonly { type: AppStartupType; label: string }[] = [
  { type: 'cold', label: 'Cold' },
  { type: 'warm', label: 'Warm' },
  { type: 'hot', label: 'Hot' },
  { type: 'unknown', label: 'Unknown' },
];

const CLASSIFICATION_LABELS: Readonly<Record<AppStartupRun['classificationSource'], string>> = {
  application_start_info: 'ApplicationStartInfo',
  am_start: 'am start -W',
  sdk_lifecycle: 'SDK lifecycle',
  process_start: 'Process start',
  unknown: 'Unclassified',
};

const CLASSIFICATION_RANK: Readonly<Record<AppStartupRun['classificationSource'], number>> = {
  unknown: 0,
  process_start: 1,
  sdk_lifecycle: 2,
  am_start: 3,
  application_start_info: 4,
};

function formatDurationMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return EMPTY;
  if (value >= 1000) return `${formatFixed(value / 1000, 2)} s`;
  return `${formatFixed(value, 0)} ms`;
}

function simpleActivityName(activity: string | null): string {
  if (activity === null) return 'Launcher activity';
  const dot = activity.lastIndexOf('.');
  return dot >= 0 ? activity.slice(dot + 1) : activity;
}

function sourceTotalCount(summary: StartupSourceSummary): number {
  return summary.cold.count + summary.warm.count + summary.hot.count + summary.unknown.count;
}

function Twist() {
  return (
    <span className="startup-twist" aria-hidden="true">
      <svg width="8" height="8" viewBox="0 0 8 8">
        <path d="M2 1l4 3-4 3z" fill="currentColor" />
      </svg>
    </span>
  );
}

function CompareCard({ label, summary }: { label: string; summary: StartupTypeSummary }) {
  const isEmpty = summary.count === 0;
  return (
    <Card className="startup-card" data-type={summary.type} data-empty={isEmpty || undefined}>
      <div className="startup-card-head">
        <Badge className="startup-badge" data-type={summary.type}>
          {label}
        </Badge>
        <span className="startup-card-count startup-muted mono">
          {summary.count === 0 ? '0 runs' : `${summary.count} ${summary.count === 1 ? 'run' : 'runs'}`}
        </span>
      </div>
      <div className="startup-card-metric">
        <span className="startup-card-label startup-muted">{summary.count > 1 ? 'Med TTID' : 'TTID'}</span>
        <span className="startup-card-value mono">{formatDurationMs(summary.medianTtidMs)}</span>
      </div>
      <div className="startup-card-sub startup-muted mono">
        {summary.medianTtfdMs !== null
          ? `${summary.count > 1 ? 'Med TTFD' : 'TTFD'} ${formatDurationMs(summary.medianTtfdMs)}`
          : isEmpty
            ? 'No runs yet'
            : 'TTFD —'}
      </div>
      {summary.count > 1 && summary.latestTtidMs !== null && (
        <div className="startup-card-sub startup-muted mono">
          latest TTID {formatDurationMs(summary.latestTtidMs)}
        </div>
      )}
    </Card>
  );
}

function SourceComparisonGroup({
  source,
  title,
  summary,
}: {
  source: AppStartupSource;
  title: string;
  summary: StartupSourceSummary;
}) {
  return (
    <div className="startup-source-group" data-source={source}>
      <div className="startup-source-group-head">
        <span className="startup-source mono" data-source={source}>
          {source.toUpperCase()}
        </span>
        <span className="startup-muted">{title}</span>
      </div>
      <div className="startup-compare" aria-label={`Startup comparison (${title})`}>
        {COMPARE_TYPES.map(({ type, label }) => (
          <CompareCard key={type} label={label} summary={summary[type]} />
        ))}
      </div>
    </div>
  );
}

function PhaseBreakdown({ sdkRun, linked }: { sdkRun: AppStartupRun; linked: boolean }) {
  const totalMs =
    sdkRun.ttfdMs ??
    sdkRun.ttidMs ??
    sdkRun.phases.reduce((sum, phase) => Math.max(sum, phase.startMs + phase.durationMs), 0);
  if (sdkRun.phases.length === 0) return null;
  return (
    <div className="startup-phases">
      {linked && (
        <p className="startup-muted startup-note">
          In-app phases and milestones below are relative to the SDK launch origin ({formatClock(sdkRun.ts)}).
        </p>
      )}
      <div className="startup-phase-bar" role="img" aria-label="Startup phase proportions">
        {sdkRun.phases.map((phase) => {
          const pct = totalMs > 0 ? Math.max(1, (phase.durationMs / totalMs) * 100) : 0;
          return (
            <span
              key={`${phase.kind}-${phase.startMs}`}
              className="startup-phase-seg"
              data-phase={phase.kind}
              style={{ width: `${pct}%` }}
              title={`${APP_STARTUP_PHASE_LABELS[phase.kind]}: ${formatDurationMs(phase.durationMs)}`}
            />
          );
        })}
      </div>
      <table className="startup-table">
        <thead>
          <tr>
            <th scope="col">Phase</th>
            <th scope="col">Start</th>
            <th scope="col">Duration</th>
          </tr>
        </thead>
        <tbody>
          {sdkRun.phases.map((phase) => {
            const share = totalMs > 0 ? (phase.durationMs / totalMs) * 100 : 0;
            return (
              <tr key={`${phase.kind}-${phase.startMs}`}>
                <td>
                  <span className="startup-phase-name">
                    <span className="startup-phase-dot" data-phase={phase.kind} aria-hidden="true" />
                    <span>{APP_STARTUP_PHASE_LABELS[phase.kind]}</span>
                  </span>
                </td>
                <td className="mono startup-muted">+{formatFixed(phase.startMs, 0)} ms</td>
                <td className="mono">
                  {formatDurationMs(phase.durationMs)}{' '}
                  <span className="startup-muted">({formatFixed(share, 0)}%)</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RunRow({
  entry,
  open,
  onToggle,
}: {
  entry: AppStartupEnrichedRun;
  open: boolean;
  onToggle: () => void;
}) {
  const { run, linkedAdbRun, linked, stalls, inflates } = entry;
  const systemRun = linkedAdbRun ?? (run.source === 'adb' ? run : null);
  const sdkRun = run.source === 'sdk' ? run : null;
  const primary = linkedAdbRun ?? run;
  const activity = run.activity ?? linkedAdbRun?.activity ?? null;
  const pid = run.pid ?? linkedAdbRun?.pid ?? null;
  const classificationSource =
    linkedAdbRun &&
    CLASSIFICATION_RANK[linkedAdbRun.classificationSource] > CLASSIFICATION_RANK[run.classificationSource]
      ? linkedAdbRun.classificationSource
      : run.classificationSource;
  const displayTs = primary.displayedTs ?? primary.fullyDrawnTs ?? primary.ts;
  const hasKv =
    (systemRun !== null &&
      (systemRun.amStart !== null || systemRun.displayedMs !== null || systemRun.fullyDrawnLogMs !== null)) ||
    (linked && sdkRun !== null && (sdkRun.ttidMs !== null || sdkRun.ttfdMs !== null));

  return (
    <li className="startup-run">
      <Button
        variant="ghost"
        shape="pill"
        size="sm"
        type="button"
        className="startup-run-head h-auto whitespace-normal"
        aria-expanded={open}
        onClick={onToggle}
        title={activity ?? undefined}
      >
        <Twist />
        <Badge className="startup-badge" data-type={run.type}>
          {run.type.toUpperCase()}
        </Badge>
        <span className="startup-run-name">{simpleActivityName(activity)}</span>
        <span className="startup-source mono" data-source={linked ? 'merged' : run.source}>
          {linked ? 'SDK + ADB' : run.source.toUpperCase()}
        </span>
        <span className="startup-run-metrics mono">
          <span>TTID {formatDurationMs(primary.ttidMs)}</span>
          {primary.ttfdMs !== null && (
            <span className="startup-muted"> · TTFD {formatDurationMs(primary.ttfdMs)}</span>
          )}
        </span>
        <time className="startup-run-time startup-muted mono">{formatClock(displayTs)}</time>
      </Button>
      {open && (
        <div className="startup-run-body">
          <p className="startup-muted startup-meta-line" title={activity ?? undefined}>
            {activity ?? 'Unknown activity'}
            {pid !== null && ` · pid ${pid}`} · {CLASSIFICATION_LABELS[classificationSource]}
          </p>
          {hasKv && (
            <dl className="startup-kv mono">
              {systemRun?.amStart?.totalTimeMs !== null && systemRun?.amStart?.totalTimeMs !== undefined && (
                <div>
                  <dt>am start TotalTime</dt>
                  <dd>{formatDurationMs(systemRun.amStart.totalTimeMs)}</dd>
                </div>
              )}
              {systemRun?.amStart?.waitTimeMs !== null && systemRun?.amStart?.waitTimeMs !== undefined && (
                <div>
                  <dt>am start WaitTime</dt>
                  <dd>{formatDurationMs(systemRun.amStart.waitTimeMs)}</dd>
                </div>
              )}
              {systemRun !== null && systemRun.displayedMs !== null && (
                <div>
                  <dt>Logcat Displayed</dt>
                  <dd>
                    {formatDurationMs(systemRun.displayedMs)}
                    {systemRun.displayedTotalMs !== null &&
                      ` (total ${formatDurationMs(systemRun.displayedTotalMs)})`}
                  </dd>
                </div>
              )}
              {systemRun !== null && systemRun.fullyDrawnLogMs !== null && (
                <div>
                  <dt>Logcat Fully drawn</dt>
                  <dd>{formatDurationMs(systemRun.fullyDrawnLogMs)}</dd>
                </div>
              )}
              {linked && sdkRun !== null && sdkRun.ttidMs !== null && (
                <div>
                  <dt>SDK TTID</dt>
                  <dd>{formatDurationMs(sdkRun.ttidMs)}</dd>
                </div>
              )}
              {linked && sdkRun !== null && sdkRun.ttfdMs !== null && (
                <div>
                  <dt>SDK TTFD</dt>
                  <dd>{formatDurationMs(sdkRun.ttfdMs)}</dd>
                </div>
              )}
            </dl>
          )}
          {sdkRun !== null && sdkRun.phases.length > 0 ? (
            <PhaseBreakdown sdkRun={sdkRun} linked={linked} />
          ) : (
            <p className="startup-muted startup-note">
              ADB-only launch timing. Link the debug SDK (device protocol 15+) for in-app phase breakdown
              (ContentProviders, Application.onCreate, Activity.onCreate, first frame).
            </p>
          )}
          {sdkRun !== null && sdkRun.milestones.length > 0 && (
            <div className="startup-milestones" aria-label="Startup milestones">
              <span className="startup-milestones-label startup-muted">Milestones</span>
              <ul className="startup-milestone-list">
                {sdkRun.milestones.map((milestone, index) => (
                  <li
                    key={`${milestone.name}-${milestone.offsetMs}-${index}`}
                    className="startup-milestone-chip mono"
                  >
                    <span>{milestone.name}</span>
                    <span className="startup-muted">+{formatFixed(milestone.offsetMs, 0)} ms</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(stalls.count > 0 || inflates.sampleCount > 0) && (
            <div className="startup-diag">
              {stalls.count > 0 && (
                <p className="startup-diag-line">
                  <strong>Main-thread stalls during startup:</strong>{' '}
                  <span className="mono">
                    {stalls.count} ({formatFixed(stalls.totalMs, 0)} ms total, worst{' '}
                    {formatFixed(stalls.worstMs, 0)} ms)
                  </span>
                  {stalls.topCulprit && <span className="startup-muted"> · {stalls.topCulprit}</span>}
                </p>
              )}
              {inflates.sampleCount > 0 && (
                <p className="startup-diag-line">
                  <strong>Layout inflations during startup:</strong>{' '}
                  <span className="mono">
                    {inflates.windowCount === inflates.sampleCount
                      ? `${inflates.sampleCount} (${formatFixed(inflates.confirmedMs, 1)} ms, max ${formatFixed(inflates.maxMs, 1)} ms)`
                      : `${inflates.sampleCount} overlapping ${inflates.sampleCount === 1 ? 'sample' : 'samples'} (${formatFixed(inflates.confirmedMs, 1)} ms confirmed, max ${formatFixed(inflates.maxMs, 1)} ms; ${inflates.windowCount} / ${formatFixed(inflates.windowTotalMs, 1)} ms in flush window)`}
                  </span>
                  {inflates.slowestLayout && (
                    <span className="startup-muted"> · {inflates.slowestLayout}</span>
                  )}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Profiler Startup tab: per-source Cold/Warm/Hot comparison cards plus expandable launch runs and phase breakdown. */
export function StartupPanel({ runs, stalls, inflates, isSdkCapable }: Props) {
  const [filter, setFilter] = useState<FilterType>('all');
  const [openId, setOpenId] = useState<number | null>(null);

  const summary = useMemo(() => summarizeAppStartups(runs, stalls, inflates), [runs, stalls, inflates]);
  const visibleRuns = useMemo(
    () => (filter === 'all' ? summary.runs : summary.runs.filter((entry) => entry.run.type === filter)),
    [summary.runs, filter],
  );
  const activeOpenId = openId ?? visibleRuns[0]?.run.id ?? null;

  const sdkCount = sourceTotalCount(summary.bySource.sdk);
  const adbCount = sourceTotalCount(summary.bySource.adb);
  const showSdkGroup = sdkCount > 0 || (adbCount === 0 && isSdkCapable);
  const showAdbGroup = adbCount > 0 || !showSdkGroup;

  return (
    <section className="startup" aria-label="App startup">
      <div className="startup-head">
        <PanelHelp title="Launch timing">
          <p className="startup-muted">
            Measures cold, warm, and hot app launches (TTID and TTFD). Stats are kept separate per source (SDK
            in-app vs ADB system); cold runs with matching PID and process start ticks link at read time.
          </p>
        </PanelHelp>
      </div>
      <div className="startup-body">
        <h3 className="overline startup-section">Cold / Warm / Hot comparison</h3>
        <div className="startup-compare-groups" aria-label="Startup comparison by source and launch type">
          {showSdkGroup && (
            <SourceComparisonGroup source="sdk" title="In-app SDK timings" summary={summary.bySource.sdk} />
          )}
          {showAdbGroup && (
            <SourceComparisonGroup source="adb" title="System ADB timings" summary={summary.bySource.adb} />
          )}
        </div>

        <div className="startup-runs-head">
          <h3 className="overline startup-section">Recorded launches ({visibleRuns.length})</h3>
          <div className="segmented startup-filter" role="group" aria-label="Filter launch type">
            {(['all', 'cold', 'warm', 'hot', 'unknown'] as const).map((value) => (
              <Button
                variant="ghost"
                shape="pill"
                size="sm"
                key={value}
                type="button"
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {value === 'all' ? 'All' : value[0]!.toUpperCase() + value.slice(1)}
              </Button>
            ))}
          </div>
        </div>

        {visibleRuns.length === 0 ? (
          <p className="startup-muted startup-empty">
            {runs.length === 0
              ? isSdkCapable
                ? 'No app launches recorded in this session yet: cold-start or reopen the app to capture TTID, TTFD, and phase timings.'
                : 'No app launches recorded in this session yet: launch or restart the app (works without the SDK; add SDK v15+ for phase breakdowns).'
              : `No ${filter} launches recorded yet.`}
          </p>
        ) : (
          <ul className="startup-runs">
            {visibleRuns.map((entry) => (
              <RunRow
                key={entry.run.id}
                entry={entry}
                open={activeOpenId === entry.run.id}
                onToggle={() => setOpenId(activeOpenId === entry.run.id ? -1 : entry.run.id)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export type { AppStartupPhaseKind };
