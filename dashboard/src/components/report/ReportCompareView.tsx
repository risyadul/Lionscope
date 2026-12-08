import { useMemo } from 'react';
import { Tooltip } from '@base-ui/react/tooltip';
import { ArrowRight, HelpCircle, Info, Minus, TrendingDown, TrendingUp } from 'lucide-react';
import {
  diffReportSnapshots,
  type MetricDirection,
  type ReportDiffSideSummary,
  type ReportDiffVerdict,
  type ReportSnapshotV1,
} from '@lionscope/protocol/report';
import { formatBlockMs, formatDuration, formatFixed } from '../../lib/format.ts';
import {
  buildAttributionComparison,
  buildCompareKpiCards,
  directionBadgeLabel,
  formatSignedCompareDelta,
  libraryOwnershipLabel,
  verdictBadgeLabel,
} from '../../lib/reportCompare.ts';
import { ConditionMismatchBanner } from './ConditionMismatchBanner.tsx';
import { LibraryDeltaTable } from './LibraryDeltaTable.tsx';
import { ScreenDeltaTable } from './ScreenDeltaTable.tsx';
import styles from './ReportWorkspace.module.css';

export interface ReportCompareViewProps {
  before: ReportSnapshotV1;
  after: ReportSnapshotV1;
  portalContainer: HTMLElement | null;
}

function verdictToneClass(verdict: ReportDiffVerdict): string {
  if (verdict === 'improved') return styles.verdictGood ?? '';
  if (verdict === 'regressed') return styles.verdictCritical ?? '';
  if (verdict === 'mixed') return styles.verdictWarning ?? '';
  return '';
}

function verdictBadgeClass(verdict: ReportDiffVerdict): string {
  if (verdict === 'improved') return styles.badgeGood ?? '';
  if (verdict === 'regressed') return styles.badgeCritical ?? '';
  if (verdict === 'mixed') return styles.badgeWarning ?? '';
  return styles.badgeNeutral ?? '';
}

function directionCardClass(direction: MetricDirection): string {
  if (direction === 'improved') return styles.kpiGood ?? '';
  if (direction === 'regressed') return styles.kpiCritical ?? '';
  if (direction === 'unavailable') return styles.kpiUnavailable ?? '';
  return '';
}

function directionBadgeClass(direction: MetricDirection): string {
  if (direction === 'improved') return styles.badgeGood ?? '';
  if (direction === 'regressed') return styles.badgeCritical ?? '';
  if (direction === 'unavailable') return styles.badgeApprox ?? '';
  return styles.badgeNeutral ?? '';
}

function DirectionIcon({ direction, delta }: { direction: MetricDirection; delta: number | null }) {
  if (direction === 'unavailable') return <HelpCircle size={12} aria-hidden="true" />;
  if (direction === 'unchanged' || delta === null || delta === 0)
    return <Minus size={12} aria-hidden="true" />;
  return delta > 0 ? (
    <TrendingUp size={12} aria-hidden="true" />
  ) : (
    <TrendingDown size={12} aria-hidden="true" />
  );
}

function ProvenanceCard({
  roleLabel,
  side,
  screenCount,
  visitCount,
}: {
  roleLabel: 'Before (Baseline)' | 'After (Candidate)';
  side: ReportDiffSideSummary;
  screenCount: number;
  visitCount: number;
}) {
  const isLive = side.id === 'live';
  return (
    <article className={styles.provenanceCard}>
      <div className={styles.provenanceTop}>
        <span
          className={`${styles.badge} ${roleLabel.startsWith('Before') ? styles.badgeNeutral : styles.badgeInfo}`}
        >
          {roleLabel}
        </span>
        <span className={`${styles.metaPill} ${styles.mono}`}>
          {isLive ? 'Live Session' : 'Saved Snapshot'}
        </span>
        {side.ongoingAtCapture && <span className={`${styles.badge} ${styles.badgeWarning}`}>Ongoing</span>}
      </div>
      <h3 className={styles.provenanceTitle}>{side.title}</h3>
      <div className={styles.provenanceMeta}>
        <span className={styles.mono}>
          {side.packageName}
          {side.appVersion ? ` ${side.appVersion}` : ''}
        </span>
        <span className={styles.metaDot} aria-hidden="true">
          •
        </span>
        <span>
          {side.deviceModel ?? side.deviceSerial}
          {side.apiLevel !== null ? ` · API ${side.apiLevel}` : ''}
          {side.isEmulator ? ' (Emulator)' : ''}
        </span>
        <span className={styles.metaDot} aria-hidden="true">
          •
        </span>
        <span>
          {side.deviceProtocolVersion !== null ? `SDK v${side.deviceProtocolVersion}` : 'ADB-only'} · Frames:{' '}
          <strong>{side.frameSource.toUpperCase()}</strong>
        </span>
        <span className={styles.metaDot} aria-hidden="true">
          •
        </span>
        <span className={styles.mono}>
          {formatDuration(side.durationMs)} · {screenCount} screen{screenCount === 1 ? '' : 's'} ·{' '}
          {visitCount} visit{visitCount === 1 ? '' : 's'}
        </span>
      </div>
    </article>
  );
}

/**
 * Before vs After snapshot comparison brief (#140, closes #41).
 * Purely memoized over `diffReportSnapshots(before, after)` inside the Editorial Performance Brief surface.
 */
export function ReportCompareView({ before, after, portalContainer }: ReportCompareViewProps) {
  const diff = useMemo(() => diffReportSnapshots(before, after), [before, after]);
  const kpiCards = useMemo(() => buildCompareKpiCards(before, after, diff), [before, after, diff]);
  const attribution = useMemo(() => buildAttributionComparison(before, after, diff), [before, after, diff]);

  const tpDelta = attribution.thirdPartyShareDeltaPp;

  return (
    <div className={styles.compareStack} data-testid="report-compare-view">
      {/* Snapshot Provenance Strip */}
      <section className={styles.provenanceGrid} aria-label="Compared snapshots">
        <ProvenanceCard
          roleLabel="Before (Baseline)"
          side={diff.before}
          screenCount={before.aggregates.byScreen.length}
          visitCount={before.visits.length}
        />
        <div className={styles.provenanceArrow} aria-hidden="true">
          <ArrowRight size={16} />
        </div>
        <ProvenanceCard
          roleLabel="After (Candidate)"
          side={diff.after}
          screenCount={after.aggregates.byScreen.length}
          visitCount={after.visits.length}
        />
      </section>

      {/* Condition Mismatch Banner (grouped Critical -> Warning -> Info, or Conditions matched) */}
      <ConditionMismatchBanner warnings={diff.warnings} before={diff.before} after={diff.after} />

      {/* 1. Executive Comparison Verdict & KPI Deltas */}
      <section
        className={`${styles.card} ${styles.section}`}
        aria-label="Executive Comparison Verdict and KPIs"
      >
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>1. Executive Comparison Verdict &amp; KPI Deltas</h2>
          <span className={styles.sectionSub}>
            Deterministic Before → After deltas honoring per-unit deadband noise floors
          </span>
        </div>

        <div
          className={`${styles.verdict} ${verdictToneClass(diff.verdict.verdict)}`}
          role="status"
          data-testid="compare-verdict"
          data-verdict={diff.verdict.verdict}
        >
          <div className={styles.verdictCopy}>
            <div className={styles.verdictHeadline}>
              <span className={`${styles.badge} ${verdictBadgeClass(diff.verdict.verdict)}`}>
                {verdictBadgeLabel(diff.verdict.verdict)}
              </span>
              {diff.verdict.hasCriticalWarnings && (
                <span className={`${styles.badge} ${styles.badgeCritical}`}>Critical Condition Mismatch</span>
              )}
              <span>{diff.verdict.headline}</span>
            </div>
            <p className={styles.verdictDesc}>
              Across all directional session KPIs: {diff.verdict.improvedKpis.length} improved,{' '}
              {diff.verdict.regressedKpis.length} regressed, {diff.verdict.unchangedKpis.length} unchanged,{' '}
              {diff.verdict.unavailableKpis.length} unavailable.
            </p>
          </div>
        </div>

        <Tooltip.Provider delay={150}>
          <div className={styles.compareKpiGrid} data-testid="compare-kpi-grid">
            {kpiCards.map((card) => (
              <article
                key={card.id}
                className={`${styles.kpiCard} ${directionCardClass(card.direction)}`}
                data-kpi-id={card.id}
                data-kpi-direction={card.direction}
              >
                <div className={styles.kpiTop}>
                  <span className={styles.kpiLabel}>{card.label}</span>
                  <Tooltip.Root>
                    <Tooltip.Trigger
                      className={styles.tooltipTrigger}
                      aria-label={`About ${card.label} delta`}
                    >
                      <Info size={13} aria-hidden="true" />
                    </Tooltip.Trigger>
                    <Tooltip.Portal container={portalContainer}>
                      <Tooltip.Positioner sideOffset={6} className={styles.selectPositioner}>
                        <Tooltip.Popup className={styles.tooltipPopup}>{card.tooltip}</Tooltip.Popup>
                      </Tooltip.Positioner>
                    </Tooltip.Portal>
                  </Tooltip.Root>
                </div>

                <div className={styles.compareKpiValueRow}>
                  <span className={`${styles.kpiValue} ${styles.mono}`}>{card.primaryDeltaText}</span>
                  {card.percentText && card.direction !== 'unavailable' && (
                    <span className={`${styles.comparePctChip} ${styles.mono}`}>{card.percentText}</span>
                  )}
                </div>

                <div className={`${styles.compareRange} ${styles.mono}`}>{card.beforeAfterText}</div>
                <div className={styles.kpiSub}>{card.subtext}</div>

                <div className={styles.kpiFoot}>
                  <span className={`${styles.badge} ${directionBadgeClass(card.direction)}`}>
                    <DirectionIcon direction={card.direction} delta={card.delta.delta} />
                    <span>{directionBadgeLabel(card.direction)}</span>
                  </span>
                  <span
                    className={`${styles.badge} ${
                      card.evidence === 'Unavailable' ? styles.badgeApprox : styles.badgeNeutral
                    }`}
                  >
                    {card.evidence}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </Tooltip.Provider>
      </section>

      {/* 2. Main-Thread Attribution & Library Share Shift (pp) */}
      <section
        className={`${styles.card} ${styles.section}`}
        aria-label="Main-Thread Attribution and Library Share Shift"
        data-testid="compare-attribution"
      >
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>2. Main-Thread Attribution &amp; Library Share Shift</h2>
          <div className={styles.attributionHeadMeta}>
            {tpDelta.direction !== 'unavailable' ? (
              <span className={`${styles.badge} ${directionBadgeClass(tpDelta.direction)} ${styles.mono}`}>
                3rd-Party + AndroidX share: {formatSignedCompareDelta(tpDelta.delta, 'pp')} (
                {directionBadgeLabel(tpDelta.direction)})
              </span>
            ) : (
              <span className={`${styles.badge} ${styles.badgeApprox}`}>3rd-Party share unavailable</span>
            )}
          </div>
        </div>

        {attribution.hasData ? (
          <div className={styles.compareAttrGrid}>
            <div className={styles.compareAttrBars}>
              {/* Before stacked bar */}
              <div className={styles.compareBarGroup}>
                <div className={styles.compareBarMeta}>
                  <span className={styles.compareBarLabel}>Before</span>
                  <span className={styles.mono}>{formatBlockMs(attribution.beforeTotalMs)} self</span>
                </div>
                <div className={styles.budgetBar} role="img" aria-label="Before main-thread share breakdown">
                  {attribution.buckets
                    .filter((b) => b.beforeSharePercent > 0)
                    .map((b) => (
                      <div
                        key={b.id}
                        className={styles.budgetSegStatic}
                        style={{
                          width: `${Math.max(2, b.beforeSharePercent)}%`,
                          backgroundColor: b.colorVar,
                        }}
                        title={`Before ${b.label}: ${b.beforeSharePercent.toFixed(1)}% (${formatBlockMs(b.beforeMs)})`}
                      />
                    ))}
                </div>
              </div>

              {/* After stacked bar */}
              <div className={styles.compareBarGroup}>
                <div className={styles.compareBarMeta}>
                  <span className={styles.compareBarLabel}>After</span>
                  <span className={styles.mono}>{formatBlockMs(attribution.afterTotalMs)} self</span>
                </div>
                <div className={styles.budgetBar} role="img" aria-label="After main-thread share breakdown">
                  {attribution.buckets
                    .filter((b) => b.afterSharePercent > 0)
                    .map((b) => (
                      <div
                        key={b.id}
                        className={styles.budgetSegStatic}
                        style={{
                          width: `${Math.max(2, b.afterSharePercent)}%`,
                          backgroundColor: b.colorVar,
                        }}
                        title={`After ${b.label}: ${b.afterSharePercent.toFixed(1)}% (${formatBlockMs(b.afterMs)})`}
                      />
                    ))}
                </div>
              </div>

              {/* Bucket pp shift cards */}
              <div className={styles.bucketShiftGrid}>
                {attribution.buckets.map((bucket) => (
                  <div key={bucket.id} className={styles.bucketShiftCard} data-bucket-id={bucket.id}>
                    <div className={styles.bucketShiftHead}>
                      <span className={styles.legendItem}>
                        <span
                          className={styles.dot}
                          style={{ backgroundColor: bucket.colorVar }}
                          aria-hidden="true"
                        />
                        <strong>{bucket.label}</strong>
                      </span>
                      <span className={`${styles.mono} ${styles.bucketShiftPp}`}>
                        {formatSignedCompareDelta(bucket.deltaPp, 'pp')}
                      </span>
                    </div>
                    <div className={`${styles.deltaSub} ${styles.mono}`}>
                      {formatFixed(bucket.beforeSharePercent, 1)}% →{' '}
                      {formatFixed(bucket.afterSharePercent, 1)}%
                    </div>
                    <div className={`${styles.deltaSub} ${styles.mono}`}>
                      {formatBlockMs(bucket.beforeMs)} → {formatBlockMs(bucket.afterMs)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Top library share movers */}
            <div className={styles.compareMovers}>
              <div className={styles.sectionHead}>
                <h3 className={styles.sectionSubTitle}>Largest Library Share Shifts</h3>
                <span className={styles.sectionSub}>Neutral pp shifts alongside self-time deltas</span>
              </div>
              <div className={styles.libList}>
                {attribution.topMovers.map((lib) => {
                  const isPaired = lib.presence === 'both';
                  const shareText = isPaired
                    ? formatSignedCompareDelta(lib.metrics.sharePercent.delta, 'pp')
                    : lib.presence === 'after_only'
                      ? `+${formatFixed(lib.after?.sharePercent ?? 0, 1)} pp`
                      : `-${formatFixed(lib.before?.sharePercent ?? 0, 1)} pp`;
                  const selfText = isPaired
                    ? formatSignedCompareDelta(lib.metrics.mainThreadSelfMs.delta, 'blockMs')
                    : lib.presence === 'after_only'
                      ? `+${formatBlockMs(lib.after?.mainThreadSelfMs ?? 0)}`
                      : `-${formatBlockMs(lib.before?.mainThreadSelfMs ?? 0)}`;
                  return (
                    <div key={lib.lib} className={styles.moverRow}>
                      <div className={styles.libNameWrap}>
                        <span className={`${styles.libPkg} ${styles.mono}`} title={lib.lib}>
                          {lib.displayName}
                        </span>
                        <span className={styles.libMeta}>
                          {libraryOwnershipLabel(lib.kind)}
                          {!isPaired && (
                            <>
                              {' '}
                              ·{' '}
                              <strong>{lib.presence === 'after_only' ? 'After only' : 'Before only'}</strong>
                            </>
                          )}
                        </span>
                      </div>
                      <div className={styles.moverMetrics}>
                        <span className={`${styles.badge} ${styles.badgeNeutral} ${styles.mono}`}>
                          {shareText}
                        </span>
                        <strong
                          className={`${styles.mono} ${
                            isPaired
                              ? lib.metrics.mainThreadSelfMs.direction === 'improved'
                                ? styles.deltaGood
                                : lib.metrics.mainThreadSelfMs.direction === 'regressed'
                                  ? styles.deltaCritical
                                  : styles.deltaNeutral
                              : styles.deltaNeutral
                          }`}
                        >
                          {selfText}
                        </strong>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : (
          <p className={styles.emptyNote}>
            Neither snapshot contains Protocol 16 main-thread span attribution. Connect a Protocol 16 SDK to
            compare 3rd-party SDK vs app code share shifts.
          </p>
        )}
      </section>

      {/* 3. Per-Screen Deltas */}
      <section className={`${styles.card} ${styles.section}`} aria-label="Per-Screen Deltas">
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>3. Per-Screen Deltas</h2>
          <span className={styles.sectionSub}>
            Matched by composite screen key — unpaired screens stay outside paired rollups
          </span>
        </div>
        <ScreenDeltaTable rows={diff.screens} pairedSummary={diff.pairedScreens} />
      </section>

      {/* 4. Per-Library Deltas */}
      <section className={`${styles.card} ${styles.section}`} aria-label="Per-Library Attribution Deltas">
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>4. Per-Library Attribution Deltas</h2>
          <span className={styles.sectionSub}>
            Matched by exact library coordinate — per-library share shifts stay neutral
          </span>
        </div>
        <LibraryDeltaTable summary={diff.libraries} />
      </section>

      <footer className={styles.footerNote}>
        <span>
          Lionscope Profiling Report Comparison (<code>?view=report&amp;compare=1</code>) · Deterministic
          local diff over privacy-filtered snapshots
        </span>
        <span className={styles.mono}>
          Before {diff.before.id} → After {diff.after.id}
        </span>
      </footer>
    </div>
  );
}
