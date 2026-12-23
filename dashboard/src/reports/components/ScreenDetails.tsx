import {
  NOT_AVAILABLE_YET,
  type RecordedDetailRecord,
  type ScreenAnalysis,
  type SessionReportAnalysis,
} from '@lionscope/protocol/reports';
import { useEffect, useMemo, useState } from 'react';
import {
  ReportsDetailNotFoundError,
  fetchReportsVisitDetail,
  type ReportsVisitDetailResponse,
} from '../lib/api.ts';
import { cn } from '../lib/cn.ts';
import { buildFunctionTimes } from '../lib/functionTimes.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import {
  buildDetailNotes,
  buildDetailTechTiles,
  buildDetailVisitOptions,
  describeNoStepsReason,
  prepareDetailSpans,
} from '../lib/visitDetailModel.ts';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../primitives/index.ts';
import { FunctionTimesTable } from '../../ui/waterfall/FunctionTimesTable.tsx';
import { VisitWaterfall } from '../../ui/waterfall/VisitWaterfall.tsx';

type DetailLoadState =
  | { status: 'loading'; key: string }
  | { status: 'ready'; key: string; data: ReportsVisitDetailResponse }
  | { status: 'not_found'; key: string }
  | { status: 'error'; key: string; message: string };

function useVisitDetail(sessionId: string, visitId: number | null): DetailLoadState | null {
  const key = visitId === null ? null : `${sessionId}:${visitId}`;
  const [state, setState] = useState<DetailLoadState | null>(null);

  useEffect(() => {
    if (visitId === null || key === null) return;
    const controller = new AbortController();
    fetchReportsVisitDetail(sessionId, visitId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ status: 'ready', key, data });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ReportsDetailNotFoundError) {
          setState({ status: 'not_found', key });
        } else {
          const message = error instanceof Error ? error.message : 'Failed to load visit details';
          setState({ status: 'error', key, message });
        }
      });
    return () => controller.abort();
  }, [sessionId, visitId, key]);

  if (key === null) return null;
  return state && state.key === key ? state : { status: 'loading', key };
}

export interface ScreenDetailsProps {
  sessionId: string;
  analysis: SessionReportAnalysis;
  screen: ScreenAnalysis;
  resolvedTheme: ResolvedReportsTheme;
}

/** Show details body: visit picker, technical metrics, virtualised waterfall, and Time per function. */
export function ScreenDetails({
  sessionId,
  analysis,
  screen,
  resolvedTheme: _resolvedTheme,
}: ScreenDetailsProps) {
  const options = useMemo(() => buildDetailVisitOptions(analysis, screen), [analysis, screen]);
  const [pickedVisit, setPickedVisit] = useState<number | null>(null);
  const selectedOption = options.find((option) => option.visitId === pickedVisit) ?? options[0] ?? null;
  const load = useVisitDetail(sessionId, selectedOption?.visitId ?? null);

  if (options.length === 0 || selectedOption === null || load === null) {
    return (
      <div className="r-details-root min-w-0 text-sm text-ink">
        <p className="text-xs leading-relaxed text-ink-muted" role="status">
          {NOT_AVAILABLE_YET}. No step-by-step timings were kept for {screen.label} in this session.
        </p>
      </div>
    );
  }

  return (
    <div className="r-details-root min-w-0 space-y-4 text-sm text-ink">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {options.length > 1 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-xs text-ink-muted">Visit</span>
            <Select
              value={String(selectedOption.visitId)}
              onValueChange={(value) => {
                if (typeof value === 'string') setPickedVisit(Number(value));
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label="Visit shown in details"
                className="max-w-full border-control-line bg-panel text-xs"
              >
                <SelectValue>{selectedOption.label}</SelectValue>
              </SelectTrigger>
              <SelectContent
                align="start"
                alignItemWithTrigger={false}
                className="w-72 max-w-[calc(100vw-2rem)]"
              >
                {options.map((option) => (
                  <SelectItem key={option.visitId} value={String(option.visitId)}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <p className="text-xs text-ink-muted">
            {selectedOption.label}.{' '}
            {load.status === 'ready' &&
            load.data.detail.spans.length === 0 &&
            (load.data.detail.methodStats === null || load.data.detail.methodStats.rows.length === 0)
              ? 'Only this visit was kept for this screen.'
              : 'Only this visit has step-by-step timings.'}
          </p>
        )}
      </div>

      {load.status === 'loading' && (
        <p className="text-xs text-ink-muted" role="status">
          Loading steps for this visit…
        </p>
      )}
      {load.status === 'not_found' && (
        <p className="text-xs text-ink-muted" role="status">
          {NOT_AVAILABLE_YET}. No step-by-step timings were kept for this visit.
        </p>
      )}
      {load.status === 'error' && (
        <p className="text-xs font-medium text-slow-text" role="alert">
          Could not load details for this visit: {load.message}
        </p>
      )}
      {load.status === 'ready' && <VisitDetailBody key={load.key} data={load.data} />}
    </div>
  );
}

function VisitDetailBody({ data }: { data: ReportsVisitDetailResponse }) {
  const tiles = useMemo(() => buildDetailTechTiles(data.visit), [data.visit]);
  const spans = useMemo(() => prepareDetailSpans(data.visit, data.detail), [data.visit, data.detail]);
  const notes = useMemo(() => buildDetailNotes(data.detail), [data.detail]);
  const emptyState = useMemo(
    () => describeNoStepsReason(data.detail.noStepsReason),
    [data.detail.noStepsReason],
  );

  return (
    <div className="space-y-5">
      <dl
        aria-label="Technical metrics for this visit"
        className={cn(
          'grid grid-cols-2 gap-x-6 gap-y-3',
          tiles.length === 5 ? 'sm:grid-cols-3 lg:grid-cols-5' : 'sm:grid-cols-4',
        )}
      >
        {tiles.map((tile) => (
          <div key={tile.id} className="space-y-0.5">
            <dt className="text-xs text-ink-muted">{tile.label}</dt>
            <dd
              className={cn(
                'font-semibold',
                tile.isMissing ? 'text-xs text-ink-muted' : 'text-sm text-ink-strong',
              )}
            >
              {tile.value}
            </dd>
            <dd className="text-xs leading-snug text-ink-muted">{tile.subtitle}</dd>
          </div>
        ))}
      </dl>

      {spans.length > 0 ? (
        <VisitWaterfall visit={data.visit} detail={data.detail} spans={spans} />
      ) : (
        <div className="space-y-3">
          <div className="rounded-[12px] bg-panel px-3 py-2.5 text-xs ring-1 ring-divider" role="status">
            <p className="font-medium text-ink-strong">{emptyState.title}</p>
            {emptyState.description && <p className="mt-1 text-ink-muted">{emptyState.description}</p>}
          </div>
          {data.detail.methodStats !== null && data.detail.methodStats.rows.length > 0 && (
            <ZeroSpansFunctionTimes detail={data.detail} />
          )}
        </div>
      )}

      {notes.length > 0 && (
        <ul className="list-disc space-y-1 pl-4 text-xs text-ink-muted">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ZeroSpansFunctionTimes({ detail }: { detail: RecordedDetailRecord }) {
  const [isOpen, setIsOpen] = useState(false);
  const summary = useMemo(() => buildFunctionTimes(detail, []), [detail]);
  return (
    <FunctionTimesTable
      isOpen={isOpen}
      onOpenChange={setIsOpen}
      summary={summary}
      pickedKey={null}
      onPick={() => undefined}
      canMark={false}
    />
  );
}
