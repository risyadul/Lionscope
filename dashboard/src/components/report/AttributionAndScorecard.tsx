import type { ReportLibraryKind, ReportScreenScorecardRow } from '@lionscope/protocol/report';
import { formatBlockMs } from '../../lib/format.ts';
import type { AttributionFilter, AttributionSummary } from '../../lib/reportDerived.ts';
import { ScreenScorecardTable } from './ReportTables.tsx';
import styles from './ReportWorkspace.module.css';

function libraryColorVar(kind: ReportLibraryKind): string {
  if (kind === 'app') return 'var(--rpt-cat-app)';
  if (kind === 'androidx') return 'var(--rpt-cat-androidx)';
  return 'var(--rpt-cat-sdk)';
}

function libraryKindLabel(kind: ReportLibraryKind): string {
  if (kind === 'app') return 'App code';
  if (kind === 'androidx') return 'AndroidX';
  return '3rd-Party SDK';
}

export interface AttributionAndScorecardProps {
  attribution: AttributionSummary;
  attrFilter: AttributionFilter;
  onAttrFilterChange: (next: AttributionFilter) => void;
  scorecardRows: readonly ReportScreenScorecardRow[];
  selectedScreenKey: string | null;
  onSelectScreen: (screenKey: string) => void;
}

export function AttributionAndScorecard({
  attribution,
  attrFilter,
  onAttrFilterChange,
  scorecardRows,
  selectedScreenKey,
  onSelectScreen,
}: AttributionAndScorecardProps) {
  const maxLibMs = attribution.libraries.reduce((max, row) => Math.max(max, row.mainThreadSelfMs), 1);

  return (
    <div className={styles.twoCol}>
      {/* Section 2A: Where Main-Thread Time Went */}
      <section className={`${styles.card} ${styles.section}`} aria-label="Where Main-Thread Time Went">
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>2A. Where Main-Thread Time Went</h2>
          <span className={`${styles.sectionSub} ${styles.mono}`}>
            {attribution.totalMs > 0
              ? `${formatBlockMs(attribution.totalMs)} self time`
              : 'No span self time'}
          </span>
        </div>

        {attribution.totalMs > 0 ? (
          <>
            <div className={styles.budgetBar} role="group" aria-label="Main-thread time by ownership">
              {attribution.segments
                .filter((seg) => seg.ms > 0)
                .map((seg) => {
                  const isDim = attrFilter !== 'all' && attrFilter !== seg.id;
                  return (
                    <button
                      key={seg.id}
                      type="button"
                      className={`${styles.budgetSeg} ${isDim ? styles.budgetSegDim : ''}`}
                      style={{
                        width: `${Math.max(2, seg.sharePercent)}%`,
                        backgroundColor: seg.colorVar,
                      }}
                      title={`${seg.label}: ${formatBlockMs(seg.ms)} (${seg.sharePercent.toFixed(1)}%) — click to filter`}
                      aria-label={`Filter by ${seg.label} (${seg.sharePercent.toFixed(1)}%)`}
                      aria-pressed={attrFilter === seg.id}
                      onClick={() => onAttrFilterChange(attrFilter === seg.id ? 'all' : seg.id)}
                    />
                  );
                })}
            </div>

            <div className={styles.budgetLegend}>
              {attribution.segments.map((seg) => (
                <span key={seg.id} className={styles.legendItem}>
                  <span className={styles.dot} style={{ backgroundColor: seg.colorVar }} aria-hidden="true" />
                  <span>{seg.label}</span>
                  <strong className={styles.mono}>{seg.sharePercent.toFixed(1)}%</strong>
                </span>
              ))}
            </div>
          </>
        ) : (
          <p className={styles.emptyNote}>
            {attribution.fallbackToStalls
              ? 'Watchdog stalls were captured, but per-library span attribution requires a protocol 16 SDK.'
              : 'No main-thread span attribution captured for this scope.'}
          </p>
        )}

        <div className={styles.sectionHead}>
          <h3 className={styles.sectionSubTitle}>Top Expensive Libraries / SDKs</h3>
          <span className={styles.sectionSub}>Main-thread self time</span>
        </div>

        {attribution.libraries.length === 0 ? (
          <p className={styles.emptyNote}>No libraries match the active screen and attribution filters.</p>
        ) : (
          <div className={styles.libList}>
            {attribution.libraries.map((lib) => {
              const pct = maxLibMs > 0 ? Math.min(100, (lib.mainThreadSelfMs / maxLibMs) * 100) : 0;
              return (
                <div key={lib.lib} className={styles.libRow}>
                  <div className={styles.libNameWrap}>
                    <span className={`${styles.libPkg} ${styles.mono}`} title={lib.lib}>
                      {lib.displayName}
                    </span>
                    <span className={styles.libMeta}>
                      {libraryKindLabel(lib.kind)} · {lib.spanCount} span{lib.spanCount === 1 ? '' : 's'}
                      {lib.httpCount > 0 ? ` · ${lib.httpCount} HTTP` : ''}
                      {lib.dbQueryCount > 0 ? ` · ${lib.dbQueryCount} DB` : ''}
                    </span>
                  </div>
                  <div className={styles.barTrack} aria-hidden="true">
                    <div
                      className={styles.barFill}
                      style={{
                        width: `${Math.max(4, pct)}%`,
                        backgroundColor: libraryColorVar(lib.kind),
                      }}
                    />
                  </div>
                  <span className={`${styles.libMs} ${styles.mono}`}>
                    {formatBlockMs(lib.mainThreadSelfMs)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2B: Screen Pain Scorecard (isolated leaf TanStack Table) */}
      <section className={`${styles.card} ${styles.section}`} aria-label="Screen Pain Scorecard">
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>2B. Screen Pain Scorecard</h2>
          <span className={styles.sectionSub}>
            Click a screen row to filter the brief and inspect its flame view below
          </span>
        </div>
        <ScreenScorecardTable
          rows={scorecardRows}
          selectedScreenKey={selectedScreenKey}
          onSelectScreen={onSelectScreen}
        />
      </section>
    </div>
  );
}
