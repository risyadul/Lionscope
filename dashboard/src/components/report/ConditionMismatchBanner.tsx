import { AlertOctagon, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type {
  ComparisonWarning,
  ComparisonWarningSeverity,
  ReportDiffSideSummary,
} from '@lionscope/protocol/report';
import styles from './ReportWorkspace.module.css';

export interface ConditionMismatchBannerProps {
  warnings: readonly ComparisonWarning[];
  before?: ReportDiffSideSummary;
  after?: ReportDiffSideSummary;
}

const SEVERITY_GROUPS: readonly {
  severity: ComparisonWarningSeverity;
  heading: string;
  badgeLabel: string;
}[] = [
  {
    severity: 'critical',
    heading: 'Critical mismatches — deltas may not be comparable',
    badgeLabel: 'Critical',
  },
  {
    severity: 'warning',
    heading: 'Environment & capture warnings',
    badgeLabel: 'Warning',
  },
  {
    severity: 'info',
    heading: 'Informational notes',
    badgeLabel: 'Info',
  },
];

function severityBadgeClass(severity: ComparisonWarningSeverity): string {
  if (severity === 'critical') return styles.badgeCritical ?? '';
  if (severity === 'warning') return styles.badgeWarning ?? '';
  return styles.badgeInfo ?? '';
}

function severityGroupClass(severity: ComparisonWarningSeverity): string {
  if (severity === 'critical') return styles.mismatchGroupCritical ?? '';
  if (severity === 'warning') return styles.mismatchGroupWarning ?? '';
  return styles.mismatchGroupInfo ?? '';
}

function SeverityIcon({ severity }: { severity: ComparisonWarningSeverity }) {
  if (severity === 'critical') return <AlertOctagon size={14} aria-hidden="true" />;
  if (severity === 'warning') return <AlertTriangle size={14} aria-hidden="true" />;
  return <Info size={14} aria-hidden="true" />;
}

/**
 * Surfaces `ComparisonWarning[]` grouped by severity (`critical`, `warning`, `info`),
 * or a compact "Conditions matched" strip when both snapshots were captured under comparable conditions.
 */
export function ConditionMismatchBanner({ warnings, before, after }: ConditionMismatchBannerProps) {
  if (warnings.length === 0) {
    const matchedContext =
      before && after
        ? [
            before.packageName,
            before.deviceModel ?? before.deviceSerial,
            before.apiLevel !== null ? `API ${before.apiLevel}` : null,
            `Frames: ${before.frameSource.toUpperCase()}`,
            before.deviceProtocolVersion !== null ? `SDK v${before.deviceProtocolVersion}` : 'ADB-only',
          ]
            .filter(Boolean)
            .join(' · ')
        : 'Same app, device environment, frame source, and complete capture bounds.';

    return (
      <div
        className={`${styles.noticeStrip} ${styles.noticeGood}`}
        role="status"
        data-testid="condition-matched-banner"
      >
        <span className={styles.noticeLead}>
          <CheckCircle2 size={15} aria-hidden="true" />
          <span>
            <strong>Conditions matched</strong> — {matchedContext}
          </span>
        </span>
        <span className={`${styles.badge} ${styles.badgeGood}`}>Comparable</span>
      </div>
    );
  }

  const grouped = SEVERITY_GROUPS.map((group) => ({
    ...group,
    items: warnings.filter((w) => w.severity === group.severity),
  })).filter((group) => group.items.length > 0);

  const criticalCount = warnings.filter((w) => w.severity === 'critical').length;
  const warningCount = warnings.filter((w) => w.severity === 'warning').length;
  const infoCount = warnings.filter((w) => w.severity === 'info').length;

  return (
    <section
      className={`${styles.card} ${styles.mismatchBanner}`}
      aria-label="Comparison condition checks"
      data-testid="condition-mismatch-banner"
    >
      <div className={styles.mismatchHeader}>
        <div className={styles.mismatchTitleRow}>
          <AlertTriangle size={15} aria-hidden="true" />
          <h2 className={styles.sectionSubTitle}>Condition &amp; Capture Checks</h2>
        </div>
        <div className={styles.mismatchCounts}>
          {criticalCount > 0 && (
            <span className={`${styles.badge} ${styles.badgeCritical}`}>{criticalCount} Critical</span>
          )}
          {warningCount > 0 && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              {warningCount} Warning{warningCount === 1 ? '' : 's'}
            </span>
          )}
          {infoCount > 0 && <span className={`${styles.badge} ${styles.badgeInfo}`}>{infoCount} Info</span>}
        </div>
      </div>

      <div className={styles.mismatchGroups}>
        {grouped.map((group) => (
          <div
            key={group.severity}
            className={`${styles.mismatchGroup} ${severityGroupClass(group.severity)}`}
            data-severity={group.severity}
          >
            <div className={styles.mismatchGroupHead}>
              <SeverityIcon severity={group.severity} />
              <span>{group.heading}</span>
            </div>
            <ul className={styles.mismatchList}>
              {group.items.map((item) => (
                <li key={item.code} className={styles.mismatchItem} data-warning-code={item.code}>
                  <div className={styles.mismatchItemTop}>
                    <span className={`${styles.badge} ${severityBadgeClass(item.severity)}`}>
                      {group.badgeLabel}
                    </span>
                    <strong className={styles.mismatchItemTitle}>{item.title}</strong>
                    {(item.beforeValue != null || item.afterValue != null) && (
                      <span className={`${styles.mismatchDiffChip} ${styles.mono}`}>
                        {item.beforeValue ?? '—'} → {item.afterValue ?? '—'}
                      </span>
                    )}
                  </div>
                  <p className={styles.mismatchItemMsg}>{item.message}</p>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
