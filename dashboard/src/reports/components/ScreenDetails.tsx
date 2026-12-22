import { useEffect, useMemo, useState } from 'react';
import { formatMsPlain, type ScreenAnalysis, type SessionReportAnalysis } from '@lionscope/protocol/reports';
import {
  ReportsDetailNotFoundError,
  fetchReportsVisitDetail,
  type ReportsVisitDetailResponse,
} from '../lib/api.ts';
import {
  buildLeftHeavyFlameGraph,
  buildTimeOrderFlameLayout,
  formatFlameThread,
  type FlameLayoutNode,
  type FlameSymbolRow,
  type FlameThread,
} from '../lib/flameGraph.ts';
import { buildDetailVisitOptions } from '../lib/screensModel.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import {
  buildDetailTiles,
  buildVisitDetailModel,
  formatSpanSeconds,
  hasFullyDrawnMeasurement,
  type DetailSpanRow,
} from '../lib/visitDetailModel.ts';
import {
  DataTable,
  ReportsSelect,
  ReportsTabs,
  StatTile,
  createReportsColumnHelper,
  type ReportsSelectOption,
} from '../ui/index.ts';
import { FlameCanvas } from './FlameCanvas.tsx';
import './screenDetails.css';

type DetailLoadState =
  | { status: 'loading'; key: string }
  | { status: 'ready'; key: string; data: ReportsVisitDetailResponse }
  | { status: 'not_found'; key: string }
  | { status: 'error'; key: string; message: string };

type FlameMode = 'time-order' | 'left-heavy';

const spanHelper = createReportsColumnHelper<DetailSpanRow>();
const SPAN_COLUMNS = spanHelper.columns([
  spanHelper.accessor('name', {
    header: 'Span',
    cell: (info) => (
      <span className="r-detail-span-name">
        <span className="r-mono">{info.getValue()}</span>
        <span className="r-detail-span-sub">
          {info.row.original.kindLabel} · {info.row.original.library}
          {info.row.original.carriedOver ? ' · carried over' : ''}
        </span>
      </span>
    ),
  }),
  spanHelper.accessor('threadLabel', { header: 'Thread', meta: { numeric: true } }),
  spanHelper.accessor('startMs', {
    header: 'Start (s)',
    cell: (info) => formatSpanSeconds(info.getValue()),
    meta: { align: 'right', numeric: true },
  }),
  spanHelper.accessor('durationMs', {
    header: 'Duration (s)',
    cell: (info) => formatSpanSeconds(info.getValue()),
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  spanHelper.accessor('selfMs', {
    header: 'Own time (s)',
    cell: (info) => formatSpanSeconds(info.getValue()),
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  spanHelper.accessor('waitingMs', {
    header: 'Waiting path (s)',
    cell: (info) => formatSpanSeconds(info.getValue()),
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  spanHelper.accessor('evidenceText', {
    header: 'Evidence',
    cell: (info) => (
      <span
        className={
          info.row.original.evidence === 'MEASURED'
            ? 'r-detail-evidence'
            : 'r-detail-evidence r-detail-evidence--sus'
        }
      >
        {info.getValue()}
      </span>
    ),
  }),
]);

const symbolHelper = createReportsColumnHelper<FlameSymbolRow>();
const SYMBOL_COLUMNS = symbolHelper.columns([
  symbolHelper.accessor('name', {
    header: 'Function or span',
    cell: (info) => <span className="r-mono">{info.getValue()}</span>,
  }),
  symbolHelper.accessor('spanCount', {
    header: 'Calls',
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  symbolHelper.accessor('selfMs', {
    header: 'Own time',
    cell: (info) => `${formatMsPlain(info.getValue())} (${info.row.original.selfPct.toFixed(1)}%)`,
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
  symbolHelper.accessor('totalMs', {
    header: 'Total',
    cell: (info) => `${formatMsPlain(info.getValue())} (${info.row.original.totalPct.toFixed(1)}%)`,
    sortDescFirst: true,
    meta: { align: 'right', numeric: true },
  }),
]);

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

/** Show details body: TTID/TTFD tiles, flame graph (Time Order + Left-Heavy) and span table for one visit. */
export function ScreenDetails({ sessionId, analysis, screen, resolvedTheme }: ScreenDetailsProps) {
  const options = useMemo(() => buildDetailVisitOptions(analysis, screen), [analysis, screen]);
  const [pickedVisit, setPickedVisit] = useState<number | null>(null);
  const visitId =
    pickedVisit !== null && options.some((option) => option.visitId === pickedVisit)
      ? pickedVisit
      : (options[0]?.visitId ?? null);
  const load = useVisitDetail(sessionId, visitId);

  if (options.length === 0 || load === null) {
    return (
      <p className="r-detail-empty" role="status">
        No details were captured for {screen.label}. While recording, Lionscope keeps spans for the slowest
        visit and one typical visit of each screen; this screen has none yet.
      </p>
    );
  }

  const visitOptions: ReportsSelectOption[] = options.map((option) => ({
    value: String(option.visitId),
    label: option.label,
  }));

  return (
    <div className="r-detail">
      {options.length > 1 ? (
        <ReportsSelect
          value={String(visitId)}
          onValueChange={(value) => setPickedVisit(Number(value))}
          options={visitOptions}
          prefix="Visit"
          ariaLabel="Visit shown in details"
          className="r-detail-visit-picker"
        />
      ) : (
        <p className="r-detail-visit-only">
          Showing {options[0]!.label.toLowerCase()}, the only visit with details.
        </p>
      )}

      {load.status === 'loading' && (
        <p className="r-detail-empty" role="status">
          Loading spans for this visit…
        </p>
      )}
      {load.status === 'not_found' && (
        <p className="r-detail-empty" role="status">
          No details were captured for this visit. The recording may have replaced them with a newer visit, or
          the details were too large to keep.
        </p>
      )}
      {load.status === 'error' && (
        <p className="r-detail-empty" role="alert">
          Could not load details for this visit: {load.message}
        </p>
      )}
      {load.status === 'ready' && (
        <VisitDetailBody key={load.key} data={load.data} resolvedTheme={resolvedTheme} />
      )}
    </div>
  );
}

function VisitDetailBody({
  data,
  resolvedTheme,
}: {
  data: ReportsVisitDetailResponse;
  resolvedTheme: ResolvedReportsTheme;
}) {
  const model = useMemo(() => buildVisitDetailModel(data.visit, data.detail), [data]);
  const tiles = useMemo(() => buildDetailTiles(data.visit), [data.visit]);
  const [thread, setThread] = useState<FlameThread>(model.threads[0] ?? 'main');
  const [mode, setMode] = useState<FlameMode>('time-order');
  const [selectedSpanId, setSelectedSpanId] = useState<number | null>(null);

  const timeOrder = useMemo(
    () =>
      buildTimeOrderFlameLayout(data.detail, {
        thread,
        toneOfSpan: model.toneOfSpan,
        visitDurationMs: data.visit.timeToReadyMs ?? data.visit.durationMs,
      }),
    [data, thread, model],
  );
  const leftHeavy = useMemo(
    () => buildLeftHeavyFlameGraph(data.detail, { thread, toneOfSpan: model.toneOfSpan }),
    [data, thread, model],
  );
  const layout = mode === 'time-order' ? timeOrder : leftHeavy.layout;
  const selectedNodeId = selectedSpanId !== null ? (layout.nodeIdBySpanId.get(selectedSpanId) ?? null) : null;

  const handleSelectNode = (node: FlameLayoutNode | null) => {
    setSelectedSpanId(node && !node.synthetic ? (node.spanIds[0] ?? null) : null);
  };
  const handleSelectRow = (row: DetailSpanRow) => {
    setSelectedSpanId(row.spanId);
    if (row.thread !== thread) setThread(row.thread);
  };

  const threadOptions: ReportsSelectOption[] = model.threads.map((value) => {
    const count = model.spanCountByThread.get(value) ?? 0;
    return {
      value: String(value),
      label: `${formatFlameThread(value)} (${count} ${count === 1 ? 'span' : 'spans'})`,
    };
  });

  const flameTitle = mode === 'time-order' ? 'Flame graph, time order' : 'Flame graph, left-heavy';
  const flame = (
    <FlameCanvas
      layout={layout}
      title={flameTitle}
      resolvedTheme={resolvedTheme}
      selectedNodeId={selectedNodeId}
      onSelectNode={handleSelectNode}
      emptyMessage={`No blocking spans were recorded on ${formatFlameThread(thread)} for this visit.`}
    />
  );

  return (
    <>
      <div className="r-detail-tiles" aria-label="Technical metrics for this visit">
        {tiles.map((tile) => (
          <StatTile
            key={tile.id}
            className="r-detail-tile"
            title={tile.title}
            value={tile.value}
            unit={tile.unit}
            subtitle={tile.subtitle}
          />
        ))}
      </div>

      <section className="r-detail-flame" aria-labelledby="r-detail-flame-title">
        <div className="r-detail-flame-head">
          <h3 id="r-detail-flame-title" className="r-detail-h">
            Flame graph{' '}
            <span className="r-detail-h-meta r-mono">
              {hasFullyDrawnMeasurement(data.visit) ? 'time to ready' : 'estimated time to ready'}{' '}
              {formatMsPlain(data.visit.timeToReadyMs)}
            </span>
          </h3>
          {threadOptions.length > 1 && (
            <ReportsSelect
              value={String(thread)}
              onValueChange={(value) => setThread(value === 'main' ? 'main' : Number(value))}
              options={threadOptions}
              prefix="Thread"
              ariaLabel="Flame graph thread"
              className="r-detail-thread-picker"
            />
          )}
        </div>
        <div className="r-detail-legend" aria-label="Flame colours">
          <span className="r-detail-legend-item">
            <span className="r-detail-swatch r-detail-swatch--hot" aria-hidden="true" />
            largest measured waiting time
          </span>
          <span className="r-detail-legend-item">
            <span className="r-detail-swatch r-detail-swatch--main" aria-hidden="true" />
            waiting path
          </span>
          <span className="r-detail-legend-item">
            <span className="r-detail-swatch r-detail-swatch--other" aria-hidden="true" />
            off the waiting path or unknown
          </span>
        </div>
        <ReportsTabs
          ariaLabel="Flame graph layout"
          value={mode}
          onValueChange={(value) => setMode(value === 'left-heavy' ? 'left-heavy' : 'time-order')}
          items={[
            { value: 'time-order', label: 'Time order', content: mode === 'time-order' ? flame : null },
            { value: 'left-heavy', label: 'Left-heavy', content: mode === 'left-heavy' ? flame : null },
          ]}
        />
        {model.notes.length > 0 && (
          <ul className="r-detail-notes">
            {model.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
      </section>

      {mode === 'left-heavy' && leftHeavy.symbols.length > 0 && (
        <section className="r-detail-table-block" aria-labelledby="r-detail-symbols-title">
          <h3 id="r-detail-symbols-title" className="r-detail-h">
            Functions by own time <span className="r-detail-h-meta r-mono">{formatFlameThread(thread)}</span>
          </h3>
          <DataTable
            data={leftHeavy.symbols}
            columns={SYMBOL_COLUMNS}
            getRowId={(row) => row.key}
            ariaLabel="Functions by own time"
            minTableWidth="compact"
          />
        </section>
      )}

      <section className="r-detail-table-block" aria-labelledby="r-detail-spans-title">
        <h3 id="r-detail-spans-title" className="r-detail-h">
          Spans{' '}
          <span className="r-detail-h-meta r-mono">{model.rows.length} recorded · select one to find it</span>
        </h3>
        <DataTable
          data={model.rows}
          columns={SPAN_COLUMNS}
          getRowId={(row) => row.id}
          selectedRowId={selectedSpanId !== null ? String(selectedSpanId) : null}
          onRowSelect={handleSelectRow}
          filterPlaceholder="Filter spans by name"
          filterFn={(row, query) => row.name.toLowerCase().includes(query)}
          ariaLabel="Spans recorded for this visit"
          minTableWidth="wide"
        />
      </section>
    </>
  );
}
