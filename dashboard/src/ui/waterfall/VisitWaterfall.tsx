import '../../components/screens/screenVisits.css';
import type { VisitTimelinePerfetto } from '../../lib/screenVisits.ts';
import type { LiveActions } from './StepFacts.tsx';
import {
  formatMsPlain,
  type RecordedDetailRecord,
  type RecordedVisitRecord,
} from '@lionscope/protocol/reports';
import { Check, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { buildFunctionTimes, type FunctionTime } from '../../reports/lib/functionTimes.ts';
import {
  formatThread,
  pluralize,
  type PreparedDetailSpan,
  type SpanThread,
} from '../../reports/lib/visitDetailModel.ts';
import {
  allBranchKeys,
  buildWaterfallRows,
  buildWaterfallTree,
  keysAround,
  listThreads,
  matchSteps,
  slowBranchKeys,
  type TimeSpan,
  type WaterfallOrder,
} from '../../reports/lib/waterfallModel.ts';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../primitives/index.ts';
import { FunctionTimesTable } from './FunctionTimesTable.tsx';
import { WaterfallTree } from './WaterfallTree.tsx';

const ORDER_LABELS: Readonly<Record<WaterfallOrder, string>> = {
  start: 'By start time',
  longest: 'Longest first',
};

const LEGEND = [
  { label: 'Longest wait', swatch: 'h-2.5 rounded-[2px] bg-[var(--slow)]' },
  { label: 'Self wait', swatch: 'h-2.5 rounded-[2px] bg-link' },
  { label: 'Child wait', swatch: 'h-1.5 bg-[var(--data-2)]' },
  { label: 'Non-blocking', swatch: 'h-2.5 rounded-[2px] bar-striped waterfall-parallel' },
] as const;

interface VisitWaterfallProps {
  visit: Pick<RecordedVisitRecord, 'timeToReadyMs' | 'timeToReadyConfidence' | 'durationMs'>;
  perfetto?: VisitTimelinePerfetto;
  live?: LiveActions;
  focusId?: number | null;
  detail: Pick<RecordedDetailRecord, 'labels' | 'libraries' | 'spansTruncated' | 'methodStats'>;
  spans: readonly PreparedDetailSpan[];
}

/** Multi-thread virtualised waterfall with filters, zoom, a step inspector, and Time per function. */
export function VisitWaterfall({
  visit,
  detail,
  spans,
  perfetto,
  live,
  focusId = null,
}: VisitWaterfallProps) {
  const tree = useMemo(() => buildWaterfallTree(spans, visit), [spans, visit]);
  const threads = useMemo(() => listThreads(spans), [spans]);
  const source = live ? 'live' : 'recording';
  const fnSummary = useMemo(() => buildFunctionTimes(detail, spans, source), [detail, spans, source]);
  // Follow incoming readiness and newly loaded branches until the user chooses their own expansion.
  const [manualKeys, setExpandedKeys] = useState<ReadonlySet<string> | null>(null);
  const [isAllOpen, setIsAllOpen] = useState(false);
  const expandedKeys = useMemo(
    () => manualKeys ?? (isAllOpen ? allBranchKeys(tree) : slowBranchKeys(tree)),
    [manualKeys, isAllOpen, tree],
  );
  const [query, setQuery] = useState('');
  const [thread, setThread] = useState<SpanThread | 'all'>('all');
  const [isWaitingOnly, setIsWaitingOnly] = useState(false);
  const [order, setOrder] = useState<WaterfallOrder>('start');
  const [zoom, setZoom] = useState<TimeSpan | null>(null);
  const [isFunctionsOpen, setIsFunctionsOpen] = useState(false);
  const [picked, setPicked] = useState<FunctionTime | null>(null);

  const range = useMemo(
    () =>
      zoom ?? {
        startMs: Math.min(tree.startMs, perfetto?.window.startOffsetMs ?? 0),
        endMs: Math.max(1, visit.durationMs, tree.endMs, perfetto?.window.endOffsetMs ?? 0),
      },
    [zoom, visit.durationMs, tree.startMs, tree.endMs, perfetto?.window],
  );
  const isSearching = query.trim().length > 0;
  const hasBranches = useMemo(() => allBranchKeys(tree).size > 0, [tree]);
  const matches = useMemo(
    () => matchSteps(tree, { query, thread, isWaitingOnly }),
    [isWaitingOnly, query, thread, tree],
  );
  // Reveal an appended page or HTTP return once, so ancestors can still be collapsed.
  const [revealed, setRevealed] = useState<number | null>(null);
  if (focusId !== null && focusId !== revealed && tree.nodeById.has(focusId)) {
    setRevealed(focusId);
    setExpandedKeys(new Set([...expandedKeys, ...keysAround(tree, [focusId])]));
  }
  const rows = useMemo(
    () => buildWaterfallRows(tree, { expandedKeys, matches, isSearching, order }),
    [expandedKeys, isSearching, matches, order, tree],
  );
  const matchedOwnMs = matches && spans.reduce((sum, s) => sum + (matches.has(s.id) ? s.selfMs : 0), 0);
  const highlightedIds = useMemo(() => new Set(picked?.spanIds), [picked]);

  const clearFilters = () => {
    setQuery('');
    setThread('all');
    setIsWaitingOnly(false);
  };
  const toggle = (key: string) =>
    setExpandedKeys((prev) => {
      const next = new Set(prev ?? expandedKeys);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const pickFunction = (next: FunctionTime | null) => {
    setPicked(next);
    if (!next) return;
    clearFilters();
    setZoom(null);
    setExpandedKeys((prev) => new Set([...(prev ?? expandedKeys), ...keysAround(tree, next.spanIds)]));
  };

  const toolbar = spans.length > 0 && (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h4 className="mr-auto text-base font-semibold text-ink-strong">
          Visit waterfall{' '}
          <span className="text-xs font-normal text-ink-muted" role="status">
            {matches
              ? `${pluralize(matches.size, 'step')} of ${spans.length}, ${formatMsPlain(matchedOwnMs ?? 0)} of their own time`
              : pluralize(spans.length, 'step')}
          </span>
        </h4>
        <div className="relative max-sm:w-full sm:w-56">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find by name or library"
            aria-label="Find a step by name or library"
            className="h-7 pl-8 text-[1rem] sm:text-xs md:text-xs"
          />
        </div>
        {threads.length > 1 && (
          <Select
            value={String(thread)}
            onValueChange={(next) => {
              if (typeof next === 'string') {
                setThread(next === 'all' || next === 'main' ? next : Number(next));
              }
            }}
          >
            <SelectTrigger size="sm" aria-label="Thread" className="text-xs">
              <SelectValue>{thread === 'all' ? 'All threads' : formatThread(thread)}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false} className="w-48 max-w-[calc(100vw-2rem)]">
              <SelectItem value="all">All threads</SelectItem>
              {threads.map((t) => (
                <SelectItem key={String(t.thread)} value={String(t.thread)}>
                  {formatThread(t.thread)}, {pluralize(t.count, 'step')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Select
          value={order}
          onValueChange={(next) => {
            if (next === 'start' || next === 'longest') setOrder(next);
          }}
        >
          <SelectTrigger size="sm" aria-label="Order" className="text-xs">
            <SelectValue>{ORDER_LABELS[order]}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false} className="w-40 max-w-[calc(100vw-2rem)]">
            <SelectItem value="start">{ORDER_LABELS.start}</SelectItem>
            <SelectItem value="longest">{ORDER_LABELS.longest}</SelectItem>
          </SelectContent>
        </Select>
        <label className="touch-target inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink-strong">
          <span className="relative inline-grid size-4 place-items-center">
            <input
              type="checkbox"
              checked={isWaitingOnly}
              onChange={(event) => setIsWaitingOnly(event.target.checked)}
              className="peer absolute inset-0 cursor-pointer appearance-none rounded-[3px] border border-control-line checked:border-link checked:bg-link"
            />
            <Check
              className="pointer-events-none relative size-3 text-link-ink opacity-0 peer-checked:opacity-100"
              strokeWidth={3}
              aria-hidden="true"
            />
          </span>
          Critical path
        </label>
      </div>

      <div className="mt-2 mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-muted">
        {LEGEND.map(({ label, swatch }) => (
          <span key={label} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={`inline-block w-4 ${swatch}`} />
            {label}
          </span>
        ))}
        <span className="ml-auto flex flex-wrap gap-4">
          {zoom && (
            <button type="button" onClick={() => setZoom(null)} className="link touch-target">
              Show the whole visit
            </button>
          )}
          {!isSearching && hasBranches && (
            <button
              type="button"
              onClick={() => {
                setExpandedKeys(null);
                setIsAllOpen((prev) => !prev);
              }}
              className="link touch-target"
            >
              {isAllOpen ? 'Open slow branches only' : 'Open all branches'}
            </button>
          )}
        </span>
      </div>

      {picked && (
        <p role="status" className="mb-2 flex flex-wrap items-center gap-x-3 text-xs">
          <span className="min-w-0">
            Marked: <span className="font-mono break-all text-ink-strong">{picked.name}</span>,{' '}
            {picked.rowSource === 'method_stats'
              ? `${
                  picked.spanIds.length < picked.calls
                    ? `${picked.spanIds.length} of ${pluralize(picked.calls, 'call')} recorded as steps`
                    : pluralize(picked.calls, 'call')
                }${picked.boundaryAdjusted ? ' (includes steps across visit boundary)' : ''}, ${formatMsPlain(picked.totalMs)} total (inclusive)${
                  picked.ownMs !== null ? `, ${formatMsPlain(picked.ownMs)} own time in recorded steps` : ''
                }`
              : `${pluralize(picked.spanIds.length, 'recorded step')}, ${formatMsPlain(picked.ownMs)} of their own time`}
          </span>
          <button type="button" onClick={() => setPicked(null)} className="link touch-target">
            Clear
          </button>
        </p>
      )}
    </>
  );
  return (
    <div className="report-panel p-3">
      {(!live || rows.length === 0) && toolbar}
      {rows.length > 0 || (spans.length === 0 && perfetto) ? (
        <WaterfallTree
          toolbar={live ? toolbar : null}
          visitMs={visit.durationMs}
          tree={tree}
          live={live}
          focusId={focusId}
          perfetto={perfetto}
          rows={rows}
          range={range}
          canToggle={!isSearching}
          label={`Steps of this visit, ${ORDER_LABELS[order].toLowerCase()}`}
          onToggle={toggle}
          onZoom={setZoom}
          highlightedIds={highlightedIds}
          isCompact={isFunctionsOpen}
        />
      ) : spans.length > 0 ? (
        <p className="border-y border-divider py-4 text-sm text-ink">
          No step matches.{' '}
          <button type="button" onClick={clearFilters} className="link touch-target">
            Show all steps
          </button>
        </p>
      ) : null}

      {fnSummary.rows.length > 0 && (
        <FunctionTimesTable
          isOpen={isFunctionsOpen}
          onOpenChange={setIsFunctionsOpen}
          canMark={spans.length > 0}
          summary={fnSummary}
          pickedKey={picked?.key ?? null}
          onPick={pickFunction}
        />
      )}
    </div>
  );
}
