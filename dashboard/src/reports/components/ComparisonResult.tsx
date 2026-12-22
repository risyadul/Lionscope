import { useId } from 'react';
import type { SessionComparisonAnalysis } from '@lionscope/protocol/reports';
import type { ReportsSessionListItem } from '../lib/api.ts';
import {
  buildComparabilityBanner,
  buildCompareRows,
  buildDeltaTiles,
  buildDriverPanels,
  buildExcludedSessions,
  buildPairCard,
  buildTechnicalRows,
  compareBarScaleMs,
  type ComparabilityLine,
  type CompareTableRow,
} from '../lib/compareModel.ts';
import {
  DataTable,
  Disclosure,
  EvidenceChip,
  Panel,
  StatusChip,
  createReportsColumnHelper,
} from '../ui/index.ts';

export interface ComparisonResultProps {
  comparison: SessionComparisonAnalysis;
  before: ReportsSessionListItem;
  after: ReportsSessionListItem;
  sessions: readonly ReportsSessionListItem[];
}

/** Everything below the pickers once both sessions are loaded: banner, tiles, table, drivers and details. */
export function ComparisonResult({ comparison, before, after, sessions }: ComparisonResultProps) {
  const banner = buildComparabilityBanner(comparison);
  const excluded = buildExcludedSessions(sessions, before, after);
  const beforeCard = buildPairCard('Before', before);
  const afterCard = buildPairCard('After', after);

  return (
    <>
      <section className="r-panel r-cmp-pair" aria-label="Compared sessions and conditions">
        {[beforeCard, afterCard].map((card) => (
          <div key={card.role} className="r-cmp-side">
            <span
              className={card.role === 'Before' ? 'r-cmp-swatch r-cmp-swatch--before' : 'r-cmp-swatch'}
              aria-hidden="true"
            />
            <div className="r-cmp-side-text">
              <p className="r-cmp-side-role">{card.role}</p>
              <p className="r-cmp-side-title">{card.title}</p>
              <p className="r-cmp-side-meta r-mono">{card.meta}</p>
              <p className="r-cmp-side-meta">{card.started}</p>
            </div>
          </div>
        ))}
        <div
          className={banner.comparable ? 'r-cmp-banner' : 'r-cmp-banner r-cmp-banner--blocked'}
          role={banner.comparable ? undefined : 'alert'}
        >
          <p className="r-cmp-banner-head">
            <StatusChip tone={banner.comparable ? 'good' : 'slow'} label={banner.statusLabel} />
            <span>{banner.heading}</span>
          </p>
          {banner.conditions && <p className="r-cmp-banner-sub">{banner.conditions}</p>}
          {banner.reasons.length > 0 && (
            <ComparabilityList lines={banner.reasons} label="Why not comparable" />
          )}
          {!banner.comparable && (
            <p className="r-cmp-banner-sub">
              Per-screen changes are not shown because these numbers would not be a fair comparison. Pick two
              sessions recorded under the same conditions.
            </p>
          )}
          {banner.notices.length > 0 && (
            <ComparabilityList lines={banner.notices} label="Worth knowing" muted />
          )}
        </div>
      </section>

      {banner.comparable && <ComparableDetails comparison={comparison} />}

      {excluded.length > 0 && (
        <p className="r-panel r-cmp-excluded">
          <strong>Not offered as a fair before for “{after.title}”:</strong>{' '}
          {excluded.map((item, index) => (
            <span key={item.id}>
              {index > 0 && '; '}“{item.title}” ({item.reason})
            </span>
          ))}
          .
        </p>
      )}
    </>
  );
}

function ComparabilityList({
  lines,
  label,
  muted = false,
}: {
  lines: ComparabilityLine[];
  label: string;
  muted?: boolean;
}) {
  return (
    <ul className={muted ? 'r-cmp-lines r-cmp-lines--muted' : 'r-cmp-lines'} aria-label={label}>
      {lines.map((line) => (
        <li key={line.key}>
          <strong>{line.title}.</strong> {line.message}
          {line.values && <span className="r-cmp-line-values r-mono"> {line.values}</span>}
        </li>
      ))}
    </ul>
  );
}

const rowHelper = createReportsColumnHelper<CompareTableRow & { scaleMs: number }>();
const COMPARE_COLUMNS = rowHelper.columns([
  rowHelper.accessor('label', { header: 'Screen or action', enableSorting: false }),
  rowHelper.display({
    id: 'bars',
    header: 'Before (hatched) · after (solid)',
    cell: (info) => <CompareBars row={info.row.original} />,
  }),
  rowHelper.display({
    id: 'change',
    header: 'Change',
    cell: (info) => {
      const row = info.row.original;
      return row.deltaText === null ? (
        <span className="r-cmp-delta r-cmp-delta--none">—</span>
      ) : (
        <span className={`r-cmp-delta r-cmp-delta--${row.deltaTone}`}>{row.deltaText}</span>
      );
    },
    meta: { align: 'right', numeric: true },
  }),
  rowHelper.display({
    id: 'meaning',
    header: 'Meaning',
    cell: (info) => (
      <span className="r-cmp-meaning">
        <StatusChip tone={info.row.original.chipTone} label={info.row.original.verdictLabel} />
        {info.row.original.note && <span className="r-cmp-note">{info.row.original.note}</span>}
      </span>
    ),
  }),
]);

function percent(value: number | null, scaleMs: number): string {
  if (value === null || value <= 0) return '0%';
  return `${Math.max(1, Math.min(100, (value / scaleMs) * 100)).toFixed(2)}%`;
}

function CompareBars({ row }: { row: CompareTableRow & { scaleMs: number } }) {
  const patternId = `r-cmp-hatch-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <div className="r-cmp-bars" role="img" aria-label={row.barsAriaLabel}>
      <span className="r-cmp-bar-row">
        <svg className="r-cmp-bar" height="10" aria-hidden="true">
          <defs>
            <pattern
              id={patternId}
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="6" height="6" className="r-cmp-hatch-a" />
              <rect width="2" height="6" className="r-cmp-hatch-b" />
            </pattern>
          </defs>
          <rect
            x="0"
            y="0"
            height="10"
            width={percent(row.beforeMs, row.scaleMs)}
            fill={`url(#${patternId})`}
          />
        </svg>
        <span className="r-cmp-bar-val r-mono">{row.beforeText}</span>
      </span>
      <span className="r-cmp-bar-row">
        <svg className="r-cmp-bar" height="10" aria-hidden="true">
          <rect
            x="0"
            y="0"
            height="10"
            width={percent(row.afterMs, row.scaleMs)}
            className="r-cmp-bar-after"
          />
        </svg>
        <span className="r-cmp-bar-val r-cmp-bar-val--after r-mono">{row.afterText}</span>
      </span>
    </div>
  );
}

function ComparableDetails({ comparison }: { comparison: SessionComparisonAnalysis }) {
  const tiles = buildDeltaTiles(comparison);
  const rows = buildCompareRows(comparison);
  const scaleMs = compareBarScaleMs(rows);
  const tableRows = rows.map((row) => ({ ...row, scaleMs }));
  const drivers = buildDriverPanels(comparison);
  const technical = buildTechnicalRows(comparison);
  const changed = comparison.pairedSummary.fasterCount + comparison.pairedSummary.slowerCount > 0;

  return (
    <>
      <p className="r-cmp-headline">{comparison.verdict.headline}</p>

      {tiles.length > 0 && (
        <div className="r-cmp-tiles" role="group" aria-label="Comparison highlights">
          {tiles.map((tile) => (
            <div key={tile.key} className="r-stat-tile r-cmp-tile">
              <p className="r-stat-title">{tile.title}</p>
              {tile.deltaText === null ? (
                <p className="r-stat-unavailable">{tile.verdictLabel}</p>
              ) : (
                <p className={`r-mono r-stat-value r-stat-value--${tile.valueTone}`}>{tile.deltaText}</p>
              )}
              <p className="r-stat-sub r-mono">{tile.fromToText}</p>
              {tile.note && <p className="r-stat-sub">{tile.note}</p>}
              {tile.deltaText !== null && <StatusChip tone={tile.chipTone} label={tile.verdictLabel} />}
            </div>
          ))}
        </div>
      )}

      <Panel
        padding="none"
        className="r-cmp-table-panel"
        title="Screens and actions"
        meta="median time to ready"
      >
        <DataTable
          data={tableRows}
          columns={COMPARE_COLUMNS}
          getRowId={(row) => row.screenKey}
          ariaLabel="Per-screen comparison"
          emptyMessage="Neither session recorded a screen visit."
          minTableWidth="standard"
        />
      </Panel>

      <div className="r-cmp-drivers">
        <Panel
          headingLevel={3}
          title={
            <span className="r-cmp-driver-title">
              <EvidenceChip level="MEASURED" />
              Why it changed
            </span>
          }
        >
          {drivers.measured.length > 0 ? (
            <ul className="r-cmp-driver-list">
              {drivers.measured.map((driver) => (
                <li key={driver.key}>
                  <strong>{driver.heading}:</strong> {driver.summary}
                </li>
              ))}
            </ul>
          ) : (
            <p className="r-placeholder-copy">
              {changed
                ? 'No measured cause was recorded for these changes. Only spans measured on the waiting path count here.'
                : 'No screen got faster or slower, so there is nothing to explain.'}
            </p>
          )}
        </Panel>
        {drivers.suspected.length > 0 && (
          <Panel
            variant="suspected"
            headingLevel={3}
            title={<EvidenceChip level="SUSPECTED" label="SUSPECTED · NOT PROVEN" />}
          >
            <ul className="r-cmp-driver-list">
              {drivers.suspected.map((driver) => (
                <li key={driver.key}>
                  <strong>{driver.heading}:</strong> {driver.summary}
                  {driver.confirmNote && (
                    <span className="r-cmp-confirm">What would confirm it: {driver.confirmNote}</span>
                  )}
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>

      <Disclosure label="Show details" openLabel="Hide details" subtitle="technical metrics side by side">
        <div className="r-table-scroll" role="region" aria-label="Technical comparison" tabIndex={0}>
          <table className="r-table r-table--width-standard r-cmp-tech">
            <thead>
              <tr>
                <th scope="col">Metric</th>
                <th scope="col" data-align="right">
                  Before
                </th>
                <th scope="col" data-align="right">
                  After
                </th>
                <th scope="col" data-align="right">
                  Δ
                </th>
              </tr>
            </thead>
            <tbody>
              {technical.map((row) => (
                <tr key={row.key}>
                  <th scope="row" className="r-mono">
                    {row.metric}
                  </th>
                  <td data-align="right" className="r-mono">
                    {row.before}
                  </td>
                  <td data-align="right" className="r-mono">
                    {row.after}
                  </td>
                  <td data-align="right" className="r-mono">
                    {row.delta}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Disclosure>
    </>
  );
}
