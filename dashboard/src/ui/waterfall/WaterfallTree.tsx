import { Card } from '../primitives/index.ts';
import type { VisitTimelinePerfetto } from '../../lib/screenVisits.ts';
import { PerfettoTimelineStrips } from './PerfettoTimelineStrips.tsx';
import { formatMsPlain, formatAxisTimePlain } from '@lionscope/protocol/reports';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  stepKey,
  type TimeSpan,
  type WaterfallRow,
  type WaterfallTree as Tree,
} from '../../reports/lib/waterfallModel.ts';
import { StepFacts, type LiveActions } from './StepFacts.tsx';
import { NARROW_COLUMNS, WIDE_COLUMNS, WaterfallRowView } from './WaterfallRowView.tsx';

const NARROW_PX = 640;
const ROW_PX = { wide: 36, touch: 44, narrow: 52 } as const;
const HEADER_PX = 28;
const OVERSCAN_ROWS = 6;
const ROWS_ABOVE_HIGHLIGHT = 3;
const MIN_TICK_GAP_PX = 72;
const READY_LABEL_PX = 48;
const TICK_LABEL_PX = 58;
const TICK_STEPS_MS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
];

function tickStepFor(range: TimeSpan, widthPx: number): number {
  const lengthMs = Math.max(1, range.endMs - range.startMs);
  const found = TICK_STEPS_MS.find((s) => (lengthMs / s) * MIN_TICK_GAP_PX <= widthPx);
  if (found !== undefined) return found;
  let step = TICK_STEPS_MS[TICK_STEPS_MS.length - 1]!;
  while ((lengthMs / step) * MIN_TICK_GAP_PX > widthPx) step *= 2;
  return step;
}

function ticksFor(range: TimeSpan, step: number): number[] {
  const first = Math.ceil(range.startMs / step);
  const last = Math.floor(range.endMs / step);
  const count = Math.max(0, last - first + 1);
  return Array.from({ length: count }, (_, i) => (first + i) * step);
}

interface WaterfallTreeProps {
  toolbar: React.ReactNode;
  tree: Tree;
  visitMs: number;
  live?: LiveActions;
  focusId: number | null;
  perfetto?: VisitTimelinePerfetto;
  rows: readonly WaterfallRow[];
  range: TimeSpan;
  canToggle: boolean;
  label: string;
  onToggle: (key: string) => void;
  onZoom: (range: TimeSpan) => void;
  /** Steps of the function picked under the waterfall. */
  highlightedIds: ReadonlySet<number>;
  /** Leaves room for the function table, so both fit on one screen. */
  isCompact: boolean;
}

/**
 * Virtualised ARIA tree with one tab stop. Rows have fixed height so only visible rows + overscan render;
 * the Selected step panel renders as a sibling of the tree so the tree holds treeitems only.
 */
export function WaterfallTree(props: WaterfallTreeProps) {
  const { tree, rows, range, canToggle, label, onToggle, onZoom, highlightedIds, isCompact } = props;
  const { live, focusId, perfetto } = props;
  const baseId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const pointerFocusRef = useRef(false);
  const lastScrolledHighlightsRef = useRef<ReadonlySet<number> | null>(null);
  const [viewport, setViewport] = useState({ width: 1_000, height: 560, scrollTop: 0 });
  const [isCoarse] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(any-pointer: coarse)').matches
      : false,
  );
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);

  const [lastTarget, setLastTarget] = useState<number | null>(null);
  if (focusId !== null && lastTarget !== focusId && rows.some((row) => row.key === stepKey(focusId))) {
    setLastTarget(focusId);
    setActiveKey(stepKey(focusId));
  }
  useLayoutEffect(() => {
    if (lastTarget !== null) treeRef.current?.focus();
  }, [lastTarget]);
  const isNarrow = viewport.width < NARROW_PX;
  const widePx = isCoarse ? ROW_PX.touch : ROW_PX.wide;
  const rowPx = isNarrow ? ROW_PX.narrow : widePx;
  const foundActiveIndex = rows.findIndex((r) => r.key === activeKey);
  const activeIndex = foundActiveIndex >= 0 ? foundActiveIndex : 0;
  const active = rows[activeIndex];
  const openIndex = rows.findIndex((r) => r.key === openKey);
  const openRow = openIndex >= 0 ? rows[openIndex] : undefined;
  const openNode = openRow?.type === 'step' ? openRow.node : null;
  const openParent = openNode ? (tree.parentById.get(openNode.span.id) ?? null) : null;

  const factsId = `${baseId}-facts`;

  const topOf = (index: number) => index * rowPx;
  const contentPx = rows.length * rowPx;
  const minTop = viewport.scrollTop - rowPx * (OVERSCAN_ROWS + 1);
  const maxTop = viewport.scrollTop + viewport.height + rowPx * OVERSCAN_ROWS;
  const rendered: { row: WaterfallRow; top: number }[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const top = topOf(index);
    if (index === activeIndex || (top > minTop && top < maxTop)) {
      rendered.push({ row: rows[index]!, top });
    }
  }

  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const measure = () =>
      setViewport({
        width: scroller.clientWidth || 1_000,
        height: scroller.clientHeight || 560,
        scrollTop: scroller.scrollTop,
      });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [hasRows]);

  const reveal = (topPx: number, heightPx: number) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const clientHeight = scroller.clientHeight || viewport.height;
    const visiblePx = Math.max(rowPx, clientHeight - HEADER_PX);
    if (topPx < scroller.scrollTop) scroller.scrollTop = topPx;
    else if (topPx + heightPx > scroller.scrollTop + visiblePx) {
      scroller.scrollTop = Math.min(topPx, topPx + heightPx - visiblePx);
    }
  };

  const firstHighlightedIndex =
    highlightedIds.size > 0
      ? rows.findIndex((row) => row.type === 'step' && highlightedIds.has(row.node.span.id))
      : -1;
  const firstHighlightedPx = firstHighlightedIndex >= 0 ? firstHighlightedIndex * rowPx : 0;
  useEffect(() => {
    if (highlightedIds.size === 0 || highlightedIds === lastScrolledHighlightsRef.current) return;
    lastScrolledHighlightsRef.current = highlightedIds;
    const scroller = scrollRef.current;
    if (!scroller || firstHighlightedIndex < 0) return;
    scroller.scrollTop = Math.max(0, firstHighlightedPx - rowPx * ROWS_ABOVE_HIGHLIGHT);
    scroller.scrollIntoView?.({ block: 'nearest' });
  }, [firstHighlightedIndex, firstHighlightedPx, highlightedIds, rowPx]);

  const moveTo = (index: number) => {
    const row = rows[index];
    if (!row) return;
    setActiveKey(row.key);
    setOpenKey(null);
    reveal(topOf(index), rowPx);
  };
  const activate = (row: WaterfallRow) => {
    setActiveKey(row.key);
    if (row.type === 'group') onToggle(row.key);
    else setOpenKey((prev) => (prev === row.key ? null : row.key));
  };
  const closeFacts = () => {
    setOpenKey(null);
    treeRef.current?.focus({ preventScroll: true });
    // On narrow screens Close can be a viewport below the tree.
    scrollRef.current?.scrollIntoView?.({ block: 'nearest' });
    reveal(topOf(activeIndex), rowPx);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!active) return;
    const hasChildren = active.type === 'group' || active.childCount > 0;
    switch (event.key) {
      case 'ArrowDown':
        moveTo(activeIndex + 1);
        break;
      case 'ArrowUp':
        moveTo(activeIndex - 1);
        break;
      case 'Home':
        moveTo(0);
        break;
      case 'End':
        moveTo(rows.length - 1);
        break;
      case 'ArrowRight':
        if (active.isExpanded) moveTo(activeIndex + 1);
        else if (hasChildren && canToggle) onToggle(active.key);
        break;
      case 'ArrowLeft':
        if (active.isExpanded && canToggle) onToggle(active.key);
        else if (active.parentKey) moveTo(rows.findIndex((r) => r.key === active.parentKey));
        break;
      case 'Enter':
      case ' ':
        activate(active);
        break;
      case 'Escape':
        if (openKey === null) return;
        event.stopPropagation();
        setOpenKey(null);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const axisPx = Math.max(80, isNarrow ? viewport.width - 100 : (viewport.width - 16) * 0.66 - 172);
  const spanMs = Math.max(1, range.endMs - range.startMs);
  const pctOf = (ms: number) => ((ms - range.startMs) / spanMs) * 100;
  const readyPct =
    tree.readyMs !== null && tree.readyMs > range.startMs && tree.readyMs <= range.endMs
      ? pctOf(tree.readyMs)
      : null;
  const readyLeftSide = readyPct !== null && (readyPct / 100) * axisPx >= READY_LABEL_PX;
  const tickStepMs = tickStepFor(range, axisPx);
  const ticksMs = useMemo(() => ticksFor(range, tickStepMs), [range, tickStepMs]);
  const ticks = ticksMs.map((ms) => ({ ms, pct: pctOf(ms) }));
  const hasRoomForLabel = ({ pct }: { pct: number }): boolean => {
    const labelWidthPct = (TICK_LABEL_PX / axisPx) * 100;
    const readyWidthPct = (READY_LABEL_PX / axisPx) * 100;
    if (readyPct !== null) {
      if (readyLeftSide) {
        if (pct >= readyPct - readyWidthPct - labelWidthPct && pct <= readyPct) return false;
      } else if (pct >= readyPct - labelWidthPct && pct <= readyPct + readyWidthPct) {
        return false;
      }
    }
    return pct + labelWidthPct <= 100;
  };
  const columns = isNarrow ? NARROW_COLUMNS : WIDE_COLUMNS;
  // Scrolling the virtual tree must not rebuild the trace's scheduler and frame markers.
  const strips = useMemo(
    () =>
      perfetto && (
        <PerfettoTimelineStrips
          key={`${perfetto.captureId}:${range.startMs}:${range.endMs}`}
          perfetto={perfetto}
          range={range}
          ticksMs={ticksMs}
          readyPct={readyPct}
          columns={columns}
          narrow={isNarrow}
          width={viewport.width}
        />
      ),
    [perfetto, range, ticksMs, readyPct, columns, isNarrow, viewport.width],
  );
  // Trace-only visits still need a measured ruler, but have no navigable steps.
  if (!hasRows) return <div ref={scrollRef}>{strips}</div>;
  const axisColumn = isNarrow ? 'col-start-2' : 'col-start-4';

  return (
    <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_268px]">
      <div className="min-w-0">
        {strips}
        {props.toolbar}
        <div
          ref={scrollRef}
          data-row-height={rowPx}
          style={{ scrollPaddingTop: HEADER_PX }}
          onScroll={(event) => {
            const { scrollTop } = event.currentTarget;
            setViewport((prev) => ({ ...prev, scrollTop }));
          }}
          className={`waterfall-scroll relative overflow-x-hidden overflow-y-auto border-y border-divider ${isCompact ? 'waterfall-compact' : ''}`}
        >
          <div
            aria-hidden="true"
            style={{ height: HEADER_PX }}
            className={`sticky top-0 z-20 grid items-center border-b border-divider bg-panel px-2 text-xs text-ink-muted ${columns}`}
          >
            {!isNarrow && (
              <>
                <span className="pl-11">Step</span>
                <span className="text-right">Duration</span>
                <span className="pl-4">Thread</span>
              </>
            )}
            <span className={`relative h-full ${axisColumn}`}>
              {ticks.filter(hasRoomForLabel).map((t) => (
                <span
                  key={t.ms}
                  style={{ left: `${t.pct}%` }}
                  className="absolute top-1.5 pl-1 whitespace-nowrap"
                >
                  {formatAxisTimePlain(t.ms, tickStepMs)}
                </span>
              ))}
              {readyPct !== null && (
                <span
                  style={
                    readyLeftSide
                      ? { right: `${100 - readyPct}%`, width: READY_LABEL_PX }
                      : { left: `${readyPct}%`, width: READY_LABEL_PX }
                  }
                  className={`absolute top-1.5 font-medium text-ink-strong ${readyLeftSide ? 'pr-1.5 text-right' : 'pl-1.5 text-left'}`}
                >
                  Ready
                </span>
              )}
            </span>
          </div>

          <div style={{ height: contentPx }} className="relative">
            {!isNarrow && (
              <div aria-hidden="true" className={`pointer-events-none absolute inset-0 grid px-2 ${columns}`}>
                <span className={`relative h-full ${axisColumn}`}>
                  {ticks.map((t) => (
                    <span
                      key={t.ms}
                      style={{ left: `${t.pct}%` }}
                      className="absolute inset-y-0 w-px bg-[var(--grid)]"
                    />
                  ))}
                </span>
              </div>
            )}

            <div
              ref={treeRef}
              role="tree"
              tabIndex={0}
              aria-label={label}
              aria-activedescendant={active ? `${baseId}-${active.key}` : undefined}
              onPointerDown={() => {
                if (document.activeElement !== treeRef.current) {
                  pointerFocusRef.current = true;
                }
              }}
              onFocus={() => {
                const fromPointer = pointerFocusRef.current;
                pointerFocusRef.current = false;
                if (!fromPointer) {
                  if (active) setActiveKey(active.key);
                  reveal(topOf(activeIndex), rowPx);
                }
              }}
              onKeyDown={handleKeyDown}
              className="group/tree absolute inset-0 outline-none"
            >
              {rendered.map(({ row, top }) => (
                <WaterfallRowView
                  key={row.key}
                  id={`${baseId}-${row.key}`}
                  row={row}
                  top={top}
                  height={rowPx}
                  range={range}
                  readyPct={isNarrow ? readyPct : null}
                  isNarrow={isNarrow}
                  isActive={row === active}
                  isHighlighted={row.type === 'step' && highlightedIds.has(row.node.span.id)}
                  factsId={row === openRow ? factsId : null}
                  canToggle={canToggle}
                  onActivate={() => activate(row)}
                  onToggle={() => {
                    setActiveKey(row.key);
                    onToggle(row.key);
                  }}
                />
              ))}
            </div>

            {!isNarrow && readyPct !== null && (
              <div aria-hidden="true" className={`pointer-events-none absolute inset-0 grid px-2 ${columns}`}>
                <span className={`relative h-full ${axisColumn}`}>
                  <span
                    style={{ left: `${readyPct}%` }}
                    className="absolute inset-y-0 w-px bg-[var(--ink-muted)]"
                  />
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
      <Card className="self-stretch">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-ink-muted mb-4">Step details</h4>
        {!openNode && (foundActiveIndex < 0 || active?.type !== 'step') && (
          <p className="text-sm text-ink-muted">Select a step</p>
        )}
        {!openNode && foundActiveIndex >= 0 && active?.type === 'step' && (
          <div className="space-y-3">
            <p className="font-mono font-semibold break-all">{active.node.span.name}</p>
            <dl className="space-y-2 text-xs">
              {(
                [
                  ['Start', active.node.span.startOffsetMs],
                  ['Duration', active.node.span.durationMs],
                  ['Self wait', active.node.span.waitingMs],
                ] as const
              ).map(([name, ms]) => (
                <div key={name} className="flex justify-between border-t border-divider pt-2">
                  <dt className="text-ink-muted">{name}</dt>
                  <dd>{formatMsPlain(ms)}</dd>
                </div>
              ))}
            </dl>
            <button className="link touch-target" onClick={() => activate(active)}>
              Inspect step
            </button>
          </div>
        )}
        {openNode && (
          <div
            id={factsId}
            role="region"
            aria-label={`Facts about ${openNode.span.name}`}
            aria-live="polite"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeFacts();
              }
            }}
          >
            <StepFacts
              visitMs={props.visitMs}
              node={openNode}
              live={live}
              onParent={() => {
                if (openParent === null) return;
                const index = rows.findIndex((row) => row.key === stepKey(openParent));
                if (index < 0) return;
                moveTo(index);
                setOpenKey(stepKey(openParent));
                treeRef.current?.focus();
              }}
              parentName={openParent === null ? null : (tree.nodeById.get(openParent)?.span.name ?? null)}
              onZoom={() => {
                const marginMs = Math.max(openNode.span.durationMs * 0.05, 0.5);
                onZoom({
                  startMs: Math.max(tree.startMs, openNode.span.startOffsetMs - marginMs),
                  endMs: openNode.endMs + marginMs,
                });
                setActiveKey(stepKey(openNode.span.id));
              }}
              onClose={closeFacts}
            />
          </div>
        )}
      </Card>
    </div>
  );
}
