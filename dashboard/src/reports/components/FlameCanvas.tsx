/**
 * HiDPI canvas flame graph for Reports Show details, ported from closed PR #144 (`FlameCanvas.tsx`).
 *
 * Colours come from the Reports `--r-flame-*` tokens (AA label contrast in both themes); drawing reads them
 * through `getComputedStyle`, so the page keeps `style-src 'self'`. Bars are hit-tested per row in O(log n),
 * tiny bars are merged, and the keyboard can walk, zoom and reset frames. The span table next to the graph is
 * the screen-reader path; this canvas announces the focused frame through a polite live region.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { ChevronRight, RotateCcw, ZoomIn } from 'lucide-react';
import { formatMsPlain } from '@lionscope/protocol/reports';
import { useReportsThemeAttribute } from '../lib/chartTokens.ts';
import {
  SPAN_KIND_LABELS,
  findFlameNodeAt,
  formatFlameThread,
  getFlameBreadcrumbChain,
  getFlameZoomAncestorIds,
  type FlameLayout,
  type FlameLayoutNode,
  type FlameTone,
} from '../lib/flameGraph.ts';
import type { ResolvedReportsTheme } from '../lib/theme.ts';
import { REPORTS_DARK_TOKENS, REPORTS_LIGHT_TOKENS } from '../styles/tokenDefinitions.ts';
import './flameCanvas.css';

const RULER_HEIGHT = 24;
const ROW_HEIGHT = 22;
const ROW_GAP = 2;
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP;
const BOTTOM_PAD = 8;
const MIN_CANVAS_HEIGHT = 96;
const COALESCE_MIN_PX = 1.5;
const LABEL_MIN_PX = 34;
const CHAR_WIDTH_PX = 6.6;

interface FlamePalette {
  panel: string;
  inset: string;
  divider: string;
  muted: string;
  focus: string;
  hatch: string;
  text: string;
  sep: string;
  tone: Readonly<Record<FlameTone, string>>;
  fontMono: string;
}

function readPalette(element: HTMLElement | null, theme: ResolvedReportsTheme): FlamePalette {
  const defaults = theme === 'dark' ? REPORTS_DARK_TOKENS : REPORTS_LIGHT_TOKENS;
  const styles =
    element && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(element)
      : null;
  const read = (name: string, fallback: string) => {
    const value = styles?.getPropertyValue(`--${name}`).trim();
    return value && value.length > 0 ? value : fallback;
  };
  return {
    panel: read('r-panel', defaults.panel),
    inset: read('r-inset', defaults.inset),
    divider: read('r-divider', defaults.divider),
    muted: read('r-muted', defaults.muted),
    focus: read('r-focus', defaults.focus),
    hatch: read('r-hatch-b', defaults['hatch-b']),
    text: read('r-flame-text', defaults['flame-text']),
    sep: read('r-flame-sep', defaults['flame-sep']),
    tone: {
      hot: read('r-flame-hot', defaults['flame-hot']),
      main: read('r-flame-main', defaults['flame-main']),
      other: read('r-flame-other', defaults['flame-other']),
    },
    fontMono: read('font-mono', "'IBM Plex Mono', ui-monospace, monospace"),
  };
}

function fitLabel(text: string, maxPx: number): string {
  const maxChars = Math.floor(maxPx / CHAR_WIDTH_PX);
  if (maxChars <= 1) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function computeTicks(startMs: number, endMs: number, widthPx: number): number[] {
  const span = endMs - startMs;
  if (span <= 0 || widthPx <= 0) return [startMs];
  const target = Math.max(2, Math.min(8, Math.floor(widthPx / 110)));
  const raw = span / target;
  const nice = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000];
  const step = nice.find((n) => n >= raw) ?? Math.ceil(raw / 1000) * 1000;
  const ticks: number[] = [];
  for (let value = Math.ceil(startMs / step) * step; value <= endMs && ticks.length <= 24; value += step) {
    ticks.push(value);
  }
  return ticks.length > 0 ? ticks : [startMs];
}

function hatchPattern(ctx: CanvasRenderingContext2D, color: string): CanvasPattern | null {
  if (typeof document === 'undefined') return null;
  const size = 8;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;
  tctx.strokeStyle = color;
  tctx.lineWidth = 1.5;
  tctx.beginPath();
  tctx.moveTo(0, size);
  tctx.lineTo(size, 0);
  tctx.moveTo(-size / 2, size / 2);
  tctx.lineTo(size / 2, -size / 2);
  tctx.moveTo(size / 2, size * 1.5);
  tctx.lineTo(size * 1.5, size / 2);
  tctx.stroke();
  return ctx.createPattern(tile, 'repeat');
}

const TONE_TEXT: Readonly<Record<FlameTone, string>> = {
  hot: 'largest measured waiting time',
  main: 'waiting path',
  other: 'off the waiting path or unknown',
};

/** Plain-language readout of one frame for the live region and hover line. */
export function describeFlameNode(node: FlameLayoutNode, mode: FlameLayout['mode']): string {
  if (node.synthetic) {
    return `${node.name} · ${formatMsPlain(node.totalMs)} inside its parent that no recorded span covers`;
  }
  const kind = node.kind === 'elided' ? '' : SPAN_KIND_LABELS[node.kind];
  const calls = mode === 'left-heavy' && node.spanCount > 1 ? ` · ${node.spanCount} calls` : '';
  const start =
    mode === 'time-order' && node.startOffsetMs !== null
      ? ` · starts at ${formatMsPlain(node.startOffsetMs)}`
      : '';
  return `${node.name} (${kind}, ${node.library}) · total ${formatMsPlain(node.totalMs)} (${node.pctOfRoot.toFixed(1)}%) · own ${formatMsPlain(node.selfMs)}${calls}${start} · ${TONE_TEXT[node.tone]}`;
}

export interface FlameCanvasProps {
  layout: FlameLayout;
  title: string;
  resolvedTheme: ResolvedReportsTheme;
  selectedNodeId: string | null;
  onSelectNode: (node: FlameLayoutNode | null) => void;
  emptyMessage?: string;
}

/** Interactive Time Order / Left-Heavy flame graph drawn on a device-pixel-ratio aware canvas. */
export function FlameCanvas({
  layout,
  title,
  resolvedTheme,
  selectedNodeId,
  onSelectNode,
  emptyMessage = 'No spans on this thread.',
}: FlameCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [zoomState, setZoomState] = useState<{ layout: FlameLayout; id: string | null }>({
    layout,
    id: null,
  });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const themeAttr = useReportsThemeAttribute();
  const hasRows = layout.rows.length > 0;

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasRows]);

  const zoomId =
    zoomState.layout === layout && zoomState.id !== null && layout.nodesById.has(zoomState.id)
      ? zoomState.id
      : null;
  const setZoom = useCallback((id: string | null) => setZoomState({ layout, id }), [layout]);
  const zoomed = zoomId !== null ? (layout.nodesById.get(zoomId) ?? null) : null;
  const viewStart = zoomed ? zoomed.x0 : layout.minX;
  const viewEnd = zoomed
    ? Math.max(zoomed.x1, zoomed.x0 + 0.001)
    : Math.max(layout.maxX, layout.minX + 0.001);
  const viewSpan = viewEnd - viewStart;
  const drawWidth = width;
  const canvasHeight = Math.max(
    MIN_CANVAS_HEIGHT,
    RULER_HEIGHT + layout.rows.length * ROW_STRIDE + BOTTOM_PAD,
  );
  const breadcrumbs = useMemo(() => getFlameBreadcrumbChain(layout, zoomId), [layout, zoomId]);
  const zoomAncestors = useMemo(() => getFlameZoomAncestorIds(layout, zoomId), [layout, zoomId]);
  const selected = selectedNodeId !== null ? (layout.nodesById.get(selectedNodeId) ?? null) : null;
  const hovered = hoveredId !== null ? (layout.nodesById.get(hoveredId) ?? null) : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d') ?? null;
    if (!canvas || !ctx || drawWidth <= 0) return;
    const palette = readPalette(containerRef.current, resolvedTheme);
    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const targetW = Math.max(1, Math.round(drawWidth * dpr));
    const targetH = Math.max(1, Math.round(canvasHeight * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    canvas.style.width = `${drawWidth}px`;
    canvas.style.height = `${canvasHeight}px`;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = palette.panel;
    ctx.fillRect(0, 0, drawWidth, canvasHeight);
    ctx.fillStyle = palette.inset;
    ctx.fillRect(0, 0, drawWidth, RULER_HEIGHT);
    ctx.strokeStyle = palette.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_HEIGHT - 0.5);
    ctx.lineTo(drawWidth, RULER_HEIGHT - 0.5);
    ctx.stroke();

    ctx.font = `11px ${palette.fontMono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const tick of computeTicks(viewStart, viewEnd, drawWidth)) {
      const px = ((tick - viewStart) / viewSpan) * drawWidth;
      if (px < 0 || px > drawWidth) continue;
      ctx.strokeStyle = palette.divider;
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, RULER_HEIGHT);
      ctx.lineTo(Math.round(px) + 0.5, canvasHeight);
      ctx.stroke();
      if (px < drawWidth - 52) {
        ctx.fillStyle = palette.muted;
        ctx.fillText(formatMsPlain(tick), px + 4, RULER_HEIGHT / 2);
      }
    }

    const elidedPattern = hatchPattern(ctx, palette.hatch);
    for (let rowIdx = 0; rowIdx < layout.rows.length; rowIdx++) {
      const row = layout.rows[rowIdx]!;
      const y = RULER_HEIGHT + 2 + rowIdx * ROW_STRIDE;
      let lo = 0;
      let hi = row.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (row[mid]!.x1 < viewStart) lo = mid + 1;
        else hi = mid;
      }
      let mergeStart = -1;
      let mergeEnd = -1;
      const flushMerged = () => {
        if (mergeStart < 0) return;
        ctx.fillStyle = palette.muted;
        ctx.fillRect(mergeStart, y, Math.max(1, mergeEnd - mergeStart), ROW_HEIGHT);
        mergeStart = -1;
        mergeEnd = -1;
      };
      for (let i = lo; i < row.length; i++) {
        const node = row[i]!;
        if (node.x0 > viewEnd) break;
        const px0 = Math.max(0, ((node.x0 - viewStart) / viewSpan) * drawWidth);
        const px1 = Math.min(drawWidth, ((node.x1 - viewStart) / viewSpan) * drawWidth);
        const barW = px1 - px0;
        if (barW <= 0) continue;
        const isSelected = node.id === selectedNodeId;
        const isHovered = node.id === hoveredId;
        if (barW < COALESCE_MIN_PX && !isSelected && !isHovered) {
          if (mergeStart < 0) {
            mergeStart = px0;
            mergeEnd = px1;
          } else if (px0 - mergeEnd <= 1.5) {
            mergeEnd = Math.max(mergeEnd, px1);
          } else {
            flushMerged();
            mergeStart = px0;
            mergeEnd = px1;
          }
          continue;
        }
        flushMerged();

        const drawW = Math.max(1, barW - (barW > 3 ? 1 : 0));
        ctx.save();
        // Zoom parents stay opaque (AA-tested fills and labels) and get a dashed inner outline instead.
        const isZoomParent = zoomAncestors.has(node.id);
        if (node.synthetic) {
          ctx.fillStyle = palette.inset;
          ctx.fillRect(px0, y, drawW, ROW_HEIGHT);
          if (elidedPattern) {
            ctx.fillStyle = elidedPattern;
            ctx.fillRect(px0, y, drawW, ROW_HEIGHT);
          }
        } else {
          ctx.fillStyle = palette.tone[node.tone];
          ctx.fillRect(px0, y, drawW, ROW_HEIGHT);
        }
        if (barW > 3) {
          ctx.fillStyle = palette.sep;
          ctx.fillRect(px0 + drawW, y, 1, ROW_HEIGHT);
        }
        if (isZoomParent && !node.synthetic && drawW > 6) {
          ctx.strokeStyle = palette.text;
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(px0 + 2.5, y + 2.5, Math.max(1, drawW - 5), ROW_HEIGHT - 5);
          ctx.setLineDash([]);
        }
        if (isSelected || isHovered) {
          ctx.strokeStyle = isSelected ? palette.focus : palette.text;
          ctx.lineWidth = 2;
          ctx.strokeRect(px0 + 1, y + 1, Math.max(1, drawW - 2), ROW_HEIGHT - 2);
        }
        if (drawW >= LABEL_MIN_PX) {
          const label = fitLabel(node.name, drawW - 12);
          if (label) {
            ctx.fillStyle = node.synthetic ? palette.muted : palette.text;
            ctx.font = `${node.synthetic ? 'italic ' : ''}11px ${palette.fontMono}`;
            ctx.fillText(label, px0 + 6, y + ROW_HEIGHT / 2 + 0.5);
          }
        }
        ctx.restore();
      }
      flushMerged();
    }
  }, [
    layout,
    drawWidth,
    canvasHeight,
    viewStart,
    viewEnd,
    viewSpan,
    zoomed,
    zoomAncestors,
    selectedNodeId,
    hoveredId,
    resolvedTheme,
    themeAttr,
  ]);

  const hitTest = useCallback(
    (event: MouseEvent<HTMLCanvasElement>): FlameLayoutNode | null => {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (y < RULER_HEIGHT || x < 0 || x > rect.width) return null;
      const row = layout.rows[Math.floor((y - RULER_HEIGHT - 2) / ROW_STRIDE)];
      if (!row) return null;
      const safeWidth = rect.width > 0 ? rect.width : Math.max(1, drawWidth);
      const worldX = viewStart + (x / safeWidth) * viewSpan;
      return findFlameNodeAt(row, worldX, (1.5 / safeWidth) * viewSpan);
    },
    [layout.rows, viewStart, viewSpan, drawWidth],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (layout.rows.length === 0) return;
    if (event.key === 'Escape') {
      if (zoomed) {
        event.preventDefault();
        setZoom(zoomed.parentId);
      } else if (selected) {
        event.preventDefault();
        onSelectNode(null);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (selected) {
        event.preventDefault();
        setZoom(selected.id);
      }
      return;
    }
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    if (!selected) {
      onSelectNode(layout.rows[0]?.[0] ?? null);
      return;
    }
    const row = layout.rows[selected.depth] ?? [];
    const idx = row.findIndex((node) => node.id === selected.id);
    let next: FlameLayoutNode | null;
    if (event.key === 'ArrowLeft') next = row[Math.max(0, idx - 1)] ?? null;
    else if (event.key === 'ArrowRight') next = row[Math.min(row.length - 1, idx + 1)] ?? null;
    else if (event.key === 'Home') next = row[0] ?? null;
    else if (event.key === 'End') next = row[row.length - 1] ?? null;
    else if (event.key === 'ArrowUp') {
      next = selected.parentId !== null ? (layout.nodesById.get(selected.parentId) ?? null) : null;
      if (!next && selected.depth > 0) {
        next = findFlameNodeAt(layout.rows[selected.depth - 1] ?? [], (selected.x0 + selected.x1) / 2);
      }
    } else {
      const lower = layout.rows[selected.depth + 1] ?? [];
      next =
        lower.find((node) => node.parentId === selected.id) ??
        findFlameNodeAt(lower, (selected.x0 + selected.x1) / 2) ??
        null;
    }
    if (next && next.id !== selected.id) onSelectNode(next);
  };

  const readout = hovered ?? selected;
  const threadText = formatFlameThread(layout.thread);

  return (
    <div className="r-flame" data-mode={layout.mode}>
      <div className="r-flame-head">
        <p className="r-flame-meta r-mono">
          {threadText} · {formatMsPlain(layout.totalDurationMs)} · {layout.totalNodeCount}{' '}
          {layout.totalNodeCount === 1 ? 'frame' : 'frames'}
        </p>
        <div className="r-flame-actions">
          {selected && zoomId !== selected.id && (
            <button type="button" className="r-ctl r-flame-btn" onClick={() => setZoom(selected.id)}>
              <ZoomIn size={13} aria-hidden="true" />
              <span>Zoom to frame</span>
            </button>
          )}
          {zoomId !== null && (
            <button type="button" className="r-ctl r-flame-btn" onClick={() => setZoom(null)}>
              <RotateCcw size={13} aria-hidden="true" />
              <span>Reset zoom</span>
            </button>
          )}
        </div>
      </div>

      {breadcrumbs.length > 0 && (
        <nav className="r-flame-crumbs r-mono" aria-label={`${title} zoom path`}>
          <button type="button" className="r-flame-crumb" onClick={() => setZoom(null)}>
            All
          </button>
          {breadcrumbs.map((crumb, idx) => (
            <span key={crumb.id} className="r-flame-crumb-seg">
              <ChevronRight size={12} aria-hidden="true" />
              <button
                type="button"
                className="r-flame-crumb"
                aria-current={idx === breadcrumbs.length - 1 ? 'location' : undefined}
                onClick={() => setZoom(crumb.id)}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>
      )}

      {layout.rows.length === 0 ? (
        <p className="r-flame-empty">{emptyMessage}</p>
      ) : (
        <div
          ref={containerRef}
          className="r-flame-surface"
          tabIndex={0}
          role="application"
          aria-roledescription="flame graph"
          aria-label={`${title}, ${threadText}, ${layout.rows.length} rows. Arrow keys move between frames, Enter zooms, Escape zooms out. The span table below lists the same spans.`}
          onKeyDown={handleKeyDown}
        >
          <canvas
            ref={canvasRef}
            className="r-flame-canvas"
            data-testid="flame-canvas"
            onMouseMove={(event) => {
              const id = hitTest(event)?.id ?? null;
              if (id !== hoveredId) setHoveredId(id);
            }}
            onMouseLeave={() => setHoveredId(null)}
            onClick={(event) => onSelectNode(hitTest(event))}
            onDoubleClick={(event) => {
              const hit = hitTest(event);
              if (hit) onSelectNode(hit);
              setZoom(hit?.id ?? null);
            }}
          />
        </div>
      )}

      <p className="r-flame-readout r-mono" aria-live="polite" aria-atomic="true">
        {readout
          ? `${describeFlameNode(readout, layout.mode)}${zoomAncestors.has(readout.id) ? ' · zoom parent' : ''}`
          : 'Select a frame to read it · double-click or Enter zooms · Escape zooms out'}
      </p>
    </div>
  );
}
