import { Tooltip } from '@base-ui/react/tooltip';
import { ArrowRight, Info } from 'lucide-react';
import type { ReportBottleneck } from '@lionscope/protocol/report';
import {
  confidenceBadgeLabel,
  mapFindingSeverity,
  type ExecutiveVerdict,
  type ReportKpiCard,
  type ReportSeverity,
} from '../../lib/reportDerived.ts';
import type { FlameViewMode } from '../flame/FlameView.tsx';
import styles from './ReportWorkspace.module.css';

function badgeToneClass(severity: ReportSeverity): string {
  switch (severity) {
    case 'critical':
      return styles.badgeCritical ?? '';
    case 'warning':
      return styles.badgeWarning ?? '';
    case 'good':
      return styles.badgeGood ?? '';
    default:
      return styles.badgeNeutral ?? '';
  }
}

function verdictToneClass(severity: ReportSeverity): string {
  switch (severity) {
    case 'critical':
      return styles.verdictCritical ?? '';
    case 'warning':
      return styles.verdictWarning ?? '';
    case 'good':
      return styles.verdictGood ?? '';
    default:
      return '';
  }
}

function kpiToneClass(severity: ReportSeverity): string {
  switch (severity) {
    case 'critical':
      return styles.kpiCritical ?? '';
    case 'warning':
      return styles.kpiWarning ?? '';
    case 'good':
      return styles.kpiGood ?? '';
    default:
      return '';
  }
}

export interface ExecutiveBriefSectionProps {
  scopeSubtitle: string;
  verdict: ExecutiveVerdict;
  kpis: readonly ReportKpiCard[];
  bottlenecks: readonly ReportBottleneck[];
  hasVisits: boolean;
  portalContainer: HTMLElement | null;
  onJumpToBottleneck: (bottleneck: ReportBottleneck, preferredMode: FlameViewMode) => void;
}

export function ExecutiveBriefSection({
  scopeSubtitle,
  verdict,
  kpis,
  bottlenecks,
  hasVisits,
  portalContainer,
  onJumpToBottleneck,
}: ExecutiveBriefSectionProps) {
  const topBottlenecks = bottlenecks.slice(0, 6);

  return (
    <section className={`${styles.card} ${styles.section}`} aria-label="Executive Verdict and KPIs">
      <div className={styles.sectionHead}>
        <h2 className={styles.sectionTitle}>1. Executive Verdict &amp; Key Readouts</h2>
        <span className={styles.sectionSub}>{scopeSubtitle}</span>
      </div>

      {/* Verdict Banner */}
      <div className={`${styles.verdict} ${verdictToneClass(verdict.severity)}`} role="status">
        <div className={styles.verdictCopy}>
          <div className={styles.verdictHeadline}>
            <span className={`${styles.badge} ${badgeToneClass(verdict.severity)}`}>
              {verdict.badgeLabel}
            </span>
            <span>{verdict.headline}</span>
          </div>
          <p className={styles.verdictDesc}>{verdict.description}</p>
        </div>
      </div>

      {/* 5 KPI Cards with Base UI Tooltip */}
      <Tooltip.Provider delay={150}>
        <div className={styles.kpiGrid} data-testid="report-kpi-grid">
          {kpis.map((kpi) => (
            <article key={kpi.id} className={`${styles.kpiCard} ${kpiToneClass(kpi.severity)}`}>
              <div className={styles.kpiTop}>
                <span className={styles.kpiLabel}>{kpi.label}</span>
                <Tooltip.Root>
                  <Tooltip.Trigger className={styles.tooltipTrigger} aria-label={`About ${kpi.label}`}>
                    <Info size={13} aria-hidden="true" />
                  </Tooltip.Trigger>
                  <Tooltip.Portal container={portalContainer}>
                    <Tooltip.Positioner sideOffset={6} className={styles.selectPositioner}>
                      <Tooltip.Popup className={styles.tooltipPopup}>{kpi.tooltip}</Tooltip.Popup>
                    </Tooltip.Positioner>
                  </Tooltip.Portal>
                </Tooltip.Root>
              </div>
              <div className={`${styles.kpiValue} ${styles.mono}`}>{kpi.value}</div>
              <div className={styles.kpiSub}>{kpi.subtext}</div>
              <div className={styles.kpiFoot}>
                <span
                  className={`${styles.badge} ${
                    kpi.confidence === 'approximate' ? styles.badgeApprox : styles.badgeNeutral
                  }`}
                >
                  {kpi.confidenceLabel}
                </span>
              </div>
            </article>
          ))}
        </div>
      </Tooltip.Provider>

      {/* Top Impact Bottlenecks */}
      <div className={styles.sectionHead}>
        <h3 className={styles.sectionSubTitle}>Top Impact Bottlenecks</h3>
        <span className={styles.sectionSub}>
          Ranked by main-thread and frame impact — jump directly into the matching screen flame view
        </span>
      </div>

      {topBottlenecks.length === 0 ? (
        <p className={styles.emptyNote}>
          No high-impact bottlenecks matched the current screen and attribution filters.
        </p>
      ) : (
        <div className={styles.findingsGrid} data-testid="report-bottlenecks">
          {topBottlenecks.map((finding) => {
            const sev = mapFindingSeverity(finding.severity);
            const preferredMode: FlameViewMode =
              finding.category === 'third_party_sdk' || finding.category === 'main_thread_blocked'
                ? 'left-heavy'
                : 'time-order';
            const canJump = hasVisits && (finding.visitId != null || finding.screen != null);
            return (
              <article key={finding.id} className={styles.findingCard}>
                <div className={styles.findingHead}>
                  <span className={`${styles.badge} ${badgeToneClass(sev)}`}>
                    {finding.severity === 'critical'
                      ? 'Critical'
                      : finding.severity === 'warning'
                        ? 'Warning'
                        : 'Info'}{' '}
                    · {confidenceBadgeLabel(finding.confidence)}
                  </span>
                  {finding.screen && (
                    <span className={`${styles.badge} ${styles.badgeNeutral} ${styles.mono}`}>
                      {finding.screen}
                    </span>
                  )}
                </div>
                <h4 className={styles.findingTitle}>{finding.title}</h4>
                <p className={styles.findingDesc}>{finding.detail}</p>
                <div className={styles.findingFoot}>
                  <span className={`${styles.findingSources} ${styles.mono}`}>
                    {finding.sources.join(' + ')}
                  </span>
                  {canJump && (
                    <button
                      type="button"
                      className={styles.ctaLink}
                      onClick={() => onJumpToBottleneck(finding, preferredMode)}
                    >
                      <span>
                        {preferredMode === 'left-heavy' ? 'Open Left-Heavy Flame' : 'Inspect in Time Order'}
                      </span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
