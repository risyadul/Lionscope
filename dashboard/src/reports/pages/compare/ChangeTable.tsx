import {
  TIME_TO_READY_OK_MAX_MS,
  TIME_TO_READY_SLOW_THRESHOLD_MS,
  formatAxisTimePlain,
  type SessionComparisonAnalysis,
} from '@lionscope/protocol/reports';
import { NoValue, VerdictLabel } from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { buildCompareRows, compareBarScaleMs, type CompareTableRow } from '../../lib/compareModel.ts';

const CELL = 'border-t border-divider px-2 py-0 max-[359px]:px-1';
const HEAD = 'px-2 pb-1 font-normal max-[359px]:px-1';
const LIMITS = [TIME_TO_READY_OK_MAX_MS, TIME_TO_READY_SLOW_THRESHOLD_MS];
const AXIS_STEP_MS = 500;

/** Thin bar before, thick bar after. Added time is red; saved time is an empty dashed outline. */
function ChangeBar({ row, scaleMs }: { row: CompareTableRow; scaleMs: number }) {
  const pct = (ms: number) => `${Math.max(0, (ms / scaleMs) * 100).toFixed(2)}%`;
  const before = row.beforeMs;
  const after = row.afterMs;
  const isDecided = row.verdict === 'slower' || row.verdict === 'faster' || row.verdict === 'no_real_change';
  const solidMs = row.verdict === 'slower' ? before : after;

  return (
    <svg
      width="100%"
      height="24"
      role="img"
      aria-label={row.barsAriaLabel}
      className="block overflow-visible"
    >
      {LIMITS.map((ms) => (
        <line key={ms} x1={pct(ms)} x2={pct(ms)} y1={-10} y2={34} stroke="var(--divider)" />
      ))}
      {before !== null && <rect width={pct(before)} y={2} height={5} rx={1} fill="var(--data-2)" />}
      {solidMs !== null && after !== null && (
        <rect
          width={pct(solidMs)}
          y={10}
          height={10}
          rx={2}
          fill={isDecided ? 'var(--data-1)' : 'var(--data-2)'}
        />
      )}
      {row.verdict === 'slower' && before !== null && after !== null && after > before && (
        <rect x={pct(before)} width={pct(after - before)} y={10} height={10} rx={2} fill="var(--slow)" />
      )}
      {row.verdict === 'faster' && before !== null && after !== null && before > after && (
        <rect
          x={pct(after)}
          width={pct(before - after)}
          y={10.75}
          height={8.5}
          rx={2}
          fill="none"
          stroke="var(--data-1)"
          strokeWidth={1.5}
          strokeDasharray="3 2"
        />
      )}
    </svg>
  );
}

function SideTime({ text }: { text: string | null }) {
  return text === null ? <NoValue /> : <>{text}</>;
}

export interface ChangeTableProps {
  comparison: SessionComparisonAnalysis;
  before: ReportsSessionListItem;
  after: ReportsSessionListItem;
  onOpenScreen: (screenKey: string, sessionId: string) => void;
}

/** One raised panel comparing every screen before and after. Deltas appear only when allowed. */
export function ChangeTable({ comparison, before, after, onOpenScreen }: ChangeTableProps) {
  const rows = buildCompareRows(comparison, before, after);
  const scaleMs = compareBarScaleMs(rows);
  const { outcome } = comparison.verdict;
  const hasSlower = outcome === 'slower' || outcome === 'mixed';
  const hasFaster = outcome === 'faster' || outcome === 'mixed';

  return (
    <section aria-labelledby="changes-heading" className="min-w-0 rounded-[8px] bg-panel px-2 pt-3 pb-2">
      <div className="px-2">
        <h2 id="changes-heading" className="text-base font-semibold text-ink-strong">
          Typical visit
        </h2>
        <details className="text-xs text-ink-muted">
          <summary aria-label="Reading the bars" className="cursor-pointer">
            ⓘ
          </summary>
          <p>
            Time to ready on a typical visit. Thin bar: before. Thick bar: after.
            {hasSlower && ' Red: time added.'}
            {hasFaster && ' Dashed: time saved.'}
          </p>
        </details>
      </div>
      {rows.length === 0 ? (
        <p className="px-2 pt-3 pb-2 text-sm text-ink-muted">Neither session recorded a screen visit.</p>
      ) : (
        <div className="mt-2 overflow-x-auto" role="region" aria-label="Per-screen comparison" tabIndex={0}>
          <table className="w-full table-fixed border-collapse text-sm max-[359px]:text-xs">
            <colgroup>
              <col className="w-[35%] sm:w-[128px]" />
              <col className="max-sm:hidden" />
              <col className="w-[20%] sm:w-[76px]" />
              <col className="w-[20%] sm:w-[76px]" />
              <col className="w-[25%] sm:w-[84px]" />
              <col className="max-md:hidden md:w-[188px]" />
            </colgroup>
            <thead className="text-left text-xs text-ink-muted">
              <tr>
                <th scope="col" className={HEAD}>
                  Screen
                </th>
                <th scope="col" className={`${HEAD} max-sm:hidden`}>
                  <span className="sr-only">Bars</span>
                  <svg width="100%" height="14" aria-hidden="true" className="block overflow-visible">
                    {LIMITS.map((ms) => (
                      <text
                        key={ms}
                        x={`${(ms / scaleMs) * 100}%`}
                        y={11}
                        textAnchor="middle"
                        fill="currentColor"
                      >
                        {formatAxisTimePlain(ms, AXIS_STEP_MS)}
                      </text>
                    ))}
                  </svg>
                </th>
                <th scope="col" className={`${HEAD} text-right`}>
                  Before
                </th>
                <th scope="col" className={`${HEAD} text-right`}>
                  After
                </th>
                <th scope="col" className={`${HEAD} text-right`}>
                  Change
                </th>
                <th scope="col" className={`${HEAD} pl-4 max-md:hidden`}>
                  Verdict
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const isDecided = row.verdict === 'slower' || row.verdict === 'faster';
                const targetSessionId = row.verdict === 'before_only' ? before.id : after.id;
                return (
                  <tr key={row.screenKey} className="h-14">
                    <th scope="row" className={`${CELL} text-left font-normal`}>
                      <button
                        type="button"
                        onClick={() => onOpenScreen(row.screenKey, targetSessionId)}
                        className="touch-target text-left font-medium break-words text-ink-strong hover:underline"
                      >
                        {row.label}
                      </button>
                      <span className="block pb-1 md:hidden">
                        <VerdictLabel
                          verdict={row.verdict}
                          label={row.verdictLabel}
                          className="whitespace-normal"
                        />
                      </span>
                      <span className="block sm:hidden">
                        <ChangeBar row={row} scaleMs={scaleMs} />
                      </span>
                    </th>
                    <td className={`${CELL} max-sm:hidden`}>
                      <ChangeBar row={row} scaleMs={scaleMs} />
                    </td>
                    <td className={`${CELL} text-right whitespace-nowrap`}>
                      <SideTime text={row.beforeText} />
                    </td>
                    <td className={`${CELL} text-right whitespace-nowrap text-ink-strong`}>
                      <SideTime text={row.afterText} />
                    </td>
                    <td
                      className={`${CELL} text-right whitespace-nowrap ${
                        isDecided
                          ? row.verdict === 'slower'
                            ? 'font-semibold text-slow-text'
                            : 'font-semibold text-ink-strong'
                          : 'text-ink-muted'
                      }`}
                    >
                      {row.deltaText === null ? <span aria-label="No verdict">–</span> : row.deltaText}
                    </td>
                    <td className={`${CELL} pl-4 max-md:hidden`}>
                      <VerdictLabel verdict={row.verdict} label={row.verdictLabel} />
                      {row.note && (
                        <details className="inline-block text-xs text-ink-muted">
                          <summary aria-label={row.label + ' verdict'} className="cursor-pointer">
                            ⓘ
                          </summary>
                          {row.note}
                        </details>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
