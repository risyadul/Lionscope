import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { ChevronRight, Info, RotateCcw, ZoomIn } from 'lucide-react';
import {
  findFlameNodeAt,
  getFlameBreadcrumbChain,
  type FlameLayout,
  type FlameLayoutNode,
  type FlameNodeKind,
} from '../../lib/flameGraph.ts';
import { formatMsCompact, SPAN_KIND_META } from '../../lib/screenVisits.ts';
import { mixHex, withAlpha } from '../../lib/theme.ts';
import { useColorScheme, type ColorScheme } from '../../hooks/useColorScheme.ts';
import { useElementWidth } from '../../hooks/useElementWidth.ts';

const RULER_HEIGHT = 24;
const ROW_HEIGHT = 22;
const ROW_GAP = 2;
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP;
const BOTTOM_PAD = 12;
const MIN_CANVAS_HEIGHT = 120;
const COALESCE_MIN_PX = 1.5;
const LABEL_MIN_PX = 38;
const CHAR_WIDTH_ESTIMATE_PX = 6.6;

interface FlamePalette {
  readonly surface: string;
  readonly surfaceSunk: string;
  readonly ink: string;
  readonly ink2: string;
  readonly muted: string;
  readonly rule: string;
  readonly ruleStrong: string;
  readonly focus: string;
  readonly infoBadge: string;
  readonly apiErr: string;
  readonly fontSans: string;
  readonly fontMono: string;
  readonly kindHex: Readonly<Record<FlameNodeKind, string>>;
  readonly isDark: boolean;
}

const FALLBACK_KIND_HEX: Readonly<Record<FlameNodeKind, string>> = {
  lifecycle: '#1c5cab',
  inflate: '#b88a00',
  compose: '#0f7a6c',
  api: '#1baf7a',
  db: '#6250d6',
  image: '#e87ba4',
  task: '#5598e7',
  message: '#5598e7',
  method: '#5f6673',
  custom: '#00a396',
  elided: '#8b919c',
};

const SPAN_TOKEN_NAMES: Readonly<Record<Exclude<FlameNodeKind, 'elided'>, string>> = {
  lifecycle: '--span-lifecycle',
  inflate: '--span-inflate',
  compose: '--span-compose',
  api: '--span-api',
  db: '--span-db',
  image: '--span-image',
  task: '--span-task',
  message: '--span-message',
  method: '--span-method',
  custom: '--span-custom',
};

const FALLBACK_TOKEN_MAP: Readonly<Record<string, string>> = {
  '--viz-stage-input': '#1c5cab',
  '--viz-inflate': '#b88a00',
  '--compose': '#0f7a6c',
  '--viz-http-2xx': '#1baf7a',
  '--viz-http-5xx': '#c42f2f',
  '--event': '#6250d6',
  '--viz-mem-graphics': '#e87ba4',
  '--viz-stage-layout': '#5598e7',
  '--ink-muted': '#5f6673',
  '--viz-framemax': '#6f7682',
  '--viz-strictmode': '#00a396',
};

/** Resolves CSS custom properties via `getComputedStyle`, chasing one `var(--x)` indirection cleanly. */
function readCssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const raw = style.getPropertyValue(name).trim();
  if (!raw) return fallback;
  const varMatch = /^var\((--[^,)]+)\)$/.exec(raw);
  if (varMatch?.[1]) {
    const nested = style.getPropertyValue(varMatch[1]).trim();
    return nested || FALLBACK_TOKEN_MAP[varMatch[1]] || fallback;
  }
  return raw;
}

export function readFlamePalette(scheme: ColorScheme): FlamePalette {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      surface: scheme === 'dark' ? '#13161b' : '#fbfbfc',
      surfaceSunk: scheme === 'dark' ? '#0f1216' : '#f3f4f6',
      ink: scheme === 'dark' ? '#e9ebee' : '#111418',
      ink2: scheme === 'dark' ? '#b1b7c1' : '#474e5a',
      muted: scheme === 'dark' ? '#8a919c' : '#5f6673',
      rule: scheme === 'dark' ? '#232831' : '#e2e4e8',
      ruleStrong: scheme === 'dark' ? '#343a45' : '#c4c8cf',
      focus: scheme === 'dark' ? '#6b9cf0' : '#2a6fdb',
      infoBadge: scheme === 'dark' ? '#4cc3e0' : '#0c6e8c',
      apiErr: scheme === 'dark' ? '#f07070' : '#c42f2f',
      fontSans: '"IBM Plex Sans", ui-sans-serif, sans-serif',
      fontMono: '"IBM Plex Mono", ui-monospace, monospace',
      kindHex: FALLBACK_KIND_HEX,
      isDark: scheme === 'dark',
    };
  }
  const style = getComputedStyle(document.documentElement);
  const kindHex: Record<FlameNodeKind, string> = {
    lifecycle: readCssToken(style, SPAN_TOKEN_NAMES.lifecycle, FALLBACK_KIND_HEX.lifecycle),
    inflate: readCssToken(style, SPAN_TOKEN_NAMES.inflate, FALLBACK_KIND_HEX.inflate),
    compose: readCssToken(style, SPAN_TOKEN_NAMES.compose, FALLBACK_KIND_HEX.compose),
    api: readCssToken(style, SPAN_TOKEN_NAMES.api, FALLBACK_KIND_HEX.api),
    db: readCssToken(style, SPAN_TOKEN_NAMES.db, FALLBACK_KIND_HEX.db),
    image: readCssToken(style, SPAN_TOKEN_NAMES.image, FALLBACK_KIND_HEX.image),
    task: readCssToken(style, SPAN_TOKEN_NAMES.task, FALLBACK_KIND_HEX.task),
    message: readCssToken(style, SPAN_TOKEN_NAMES.message, FALLBACK_KIND_HEX.message),
    method: readCssToken(style, SPAN_TOKEN_NAMES.method, FALLBACK_KIND_HEX.method),
    custom: readCssToken(style, SPAN_TOKEN_NAMES.custom, FALLBACK_KIND_HEX.custom),
    elided: readCssToken(style, '--ink-muted', FALLBACK_KIND_HEX.elided),
  };
  return {
    surface: readCssToken(style, '--surface', scheme === 'dark' ? '#13161b' : '#fbfbfc'),
    surfaceSunk: readCssToken(style, '--surface-sunk', scheme === 'dark' ? '#0f1216' : '#f3f4f6'),
    ink: readCssToken(style, '--ink', scheme === 'dark' ? '#e9ebee' : '#111418'),
    ink2: readCssToken(style, '--ink-2', scheme === 'dark' ? '#b1b7c1' : '#474e5a'),
    muted: readCssToken(style, '--ink-muted', scheme === 'dark' ? '#8a919c' : '#5f6673'),
    rule: readCssToken(style, '--rule', scheme === 'dark' ? '#232831' : '#e2e4e8'),
    ruleStrong: readCssToken(style, '--rule-strong', scheme === 'dark' ? '#343a45' : '#c4c8cf'),
    focus: readCssToken(style, '--focus', scheme === 'dark' ? '#6b9cf0' : '#2a6fdb'),
    infoBadge: readCssToken(style, '--viz-thread-io', scheme === 'dark' ? '#4cc3e0' : '#0c6e8c'),
    apiErr: readCssToken(style, '--span-api-err', scheme === 'dark' ? '#f07070' : '#c42f2f'),
    fontSans: readCssToken(style, '--font-sans', '"IBM Plex Sans", ui-sans-serif, sans-serif'),
    fontMono: readCssToken(style, '--font-mono', '"IBM Plex Mono", ui-monospace, monospace'),
    kindHex,
    isDark: scheme === 'dark',
  };
}

function createDiagonalHatchPattern(
  ctx: CanvasRenderingContext2D,
  stripeColor: string,
  spacing = 7,
): CanvasPattern | null {
  if (typeof document === 'undefined') return null;
  const tile = document.createElement('canvas');
  tile.width = spacing;
  tile.height = spacing;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;
  tctx.strokeStyle = stripeColor;
  tctx.lineWidth = 1.25;
  tctx.beginPath();
  tctx.moveTo(0, spacing);
  tctx.lineTo(spacing, 0);
  tctx.moveTo(-spacing / 2, spacing / 2);
  tctx.lineTo(spacing / 2, -spacing / 2);
  tctx.moveTo(spacing / 2, spacing * 1.5);
  tctx.lineTo(spacing * 1.5, spacing / 2);
  tctx.stroke();
  return ctx.createPattern(tile, 'repeat');
}

function fitLabel(text: string, maxPx: number): string {
  if (maxPx < 16) return '';
  const maxChars = Math.floor(maxPx / CHAR_WIDTH_ESTIMATE_PX);
  if (maxChars <= 1) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function computeRulerTicks(startMs: number, endMs: number, widthPx: number): number[] {
  const span = endMs - startMs;
  if (span <= 0 || widthPx <= 0) return [startMs];
  const targetCount = Math.max(2, Math.min(8, Math.floor(widthPx / 110)));
  const rawStep = span / targetCount;
  const nice = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000];
  const step = nice.find((n) => n >= rawStep) ?? Math.ceil(rawStep / 1000) * 1000;
  const first = Math.ceil(startMs / step) * step;
  const ticks: number[] = [];
  for (let v = first; v <= endMs; v += step) {
    ticks.push(v);
    if (ticks.length > 24) break;
  }
  if (ticks.length === 0) ticks.push(startMs);
  return ticks;
}

function formatReadout(node: FlameLayoutNode, mode: 'left-heavy' | 'time-order'): string {
  const kindLabel = node.kind === 'elided' ? 'Elided' : SPAN_KIND_META[node.kind].label;
  const nameText = node.unresolvedLabel ? `Unresolved method ${node.name}` : node.name;
  const libPart = node.displayLib ? ` · ${node.displayLib}` : '';
  const countPart = mode === 'left-heavy' && node.spanCount > 1 ? ` · ${node.spanCount} calls` : '';
  const pctPart = node.pctOfRoot > 0 ? ` (${node.pctOfRoot.toFixed(1)}%)` : '';
  const flagParts: string[] = [];
  if (node.unparentedMainApi) flagParts.push('Unparented main-thread API (#130)');
  if (node.unresolvedLabel) flagParts.push('Unresolved label (#132)');
  if (node.synthetic) flagParts.push('Synthetic unshown/filtered children');
  const flagSuffix = flagParts.length > 0 ? ` · ${flagParts.join(', ')}` : '';
  return `${nameText} [${kindLabel}${libPart}] · Total ${formatMsCompact(node.totalMs)}${pctPart} · Self ${formatMsCompact(node.selfMs)}${countPart}${flagSuffix}`;
}

export interface FlameCanvasProps {
  layout: FlameLayout;
  title: string;
  selectedNodeId: string | null;
  /** Optional symbol key highlighted across all matching instances (for Side-by-Side sync). */
  highlightedSymbolKey?: string | null;
  onSelectNode: (node: FlameLayoutNode | null) => void;
  /** Optional controlled zoom node id. */
  zoomNodeId?: string | null;
  onZoomChange?: (nodeId: string | null) => void;
  emptyMessage?: string;
}

/**
 * HiDPI HTML5 Canvas 2D flame renderer supporting both Left-Heavy and Time Order layouts.
 * - Scales smoothly to 25,000 spans at 60 FPS via viewport culling + sub-1.5 px bar coalescing.
 * - O(log N) binary-search hit-testing per row (`findFlameNodeAt`).
 * - 100% CSP `style-src 'self'` compliant (reads CSS custom properties via `getComputedStyle`).
 * - Roving keyboard navigation (`ArrowLeft`/`Right`/`Up`/`Down`/`Home`/`End`/`Enter`/`Escape`),
 *   zoom-on-node + breadcrumb trail, and `aria-live="polite"` selection readout.
 */
export function FlameCanvas({
  layout,
  title,
  selectedNodeId,
  highlightedSymbolKey = null,
  onSelectNode,
  zoomNodeId: controlledZoomId,
  onZoomChange,
  emptyMessage = 'No synchronous spans on this thread.',
}: FlameCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const measuredWidth = useElementWidth(containerRef);
  const width = measuredWidth > 0 ? measuredWidth : 640;
  const scheme = useColorScheme();
  const palette = useMemo(() => readFlamePalette(scheme), [scheme]);

  const [uncontrolledZoomId, setUncontrolledZoomId] = useState<string | null>(null);
  const rawZoomId = controlledZoomId !== undefined ? controlledZoomId : uncontrolledZoomId;
  // Ignore stale zoom IDs if the layout changed (e.g., thread/filter change).
  const activeZoomId = rawZoomId !== null && layout.nodesById.has(rawZoomId) ? rawZoomId : null;

  const setZoom = useCallback(
    (nextId: string | null) => {
      if (controlledZoomId === undefined) setUncontrolledZoomId(nextId);
      onZoomChange?.(nextId);
    },
    [controlledZoomId, onZoomChange],
  );

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const hoveredRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);

  const zoomedNode = activeZoomId !== null ? (layout.nodesById.get(activeZoomId) ?? null) : null;
  const viewStart = zoomedNode ? zoomedNode.x0 : layout.minX;
  const viewEnd = zoomedNode
    ? Math.max(zoomedNode.x1, zoomedNode.x0 + 0.001)
    : Math.max(layout.maxX, layout.minX + 0.001);
  const viewSpan = viewEnd - viewStart;

  const breadcrumbs = useMemo(() => getFlameBreadcrumbChain(layout, activeZoomId), [layout, activeZoomId]);

  const selectedNode = selectedNodeId !== null ? (layout.nodesById.get(selectedNodeId) ?? null) : null;
  const hoveredNode = hoveredNodeId !== null ? (layout.nodesById.get(hoveredNodeId) ?? null) : null;

  const canvasHeight = Math.max(
    MIN_CANVAS_HEIGHT,
    RULER_HEIGHT + layout.rows.length * ROW_STRIDE + BOTTOM_PAD,
  );

  // Paint Canvas 2D on layout, viewport, theme, selection, or hover updates.
  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const targetW = Math.max(1, Math.floor(width * dpr));
    const targetH = Math.max(1, Math.floor(canvasHeight * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, canvasHeight);

    // Background plane
    ctx.fillStyle = palette.surface;
    ctx.fillRect(0, 0, width, canvasHeight);

    // Ruler strip
    ctx.fillStyle = palette.surfaceSunk;
    ctx.fillRect(0, 0, width, RULER_HEIGHT);
    ctx.strokeStyle = palette.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_HEIGHT - 0.5);
    ctx.lineTo(width, RULER_HEIGHT - 0.5);
    ctx.stroke();

    const ticks = computeRulerTicks(viewStart, viewEnd, width);
    ctx.font = `10.5px ${palette.fontMono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    for (const tick of ticks) {
      const px = ((tick - viewStart) / viewSpan) * width;
      if (px < 0 || px > width) continue;
      ctx.strokeStyle = palette.rule;
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, RULER_HEIGHT);
      ctx.lineTo(Math.round(px) + 0.5, canvasHeight);
      ctx.stroke();

      ctx.fillStyle = palette.muted;
      const tickLabel =
        layout.mode === 'left-heavy' && layout.totalDurationMs > 0
          ? `${formatMsCompact(tick)} (${Math.min(100, Math.round((tick / layout.totalDurationMs) * 100))}%)`
          : formatMsCompact(tick);
      if (px < width - 48) {
        ctx.fillText(tickLabel, px + 4, RULER_HEIGHT / 2);
      }
    }

    const unresolvedPattern = createDiagonalHatchPattern(
      ctx,
      withAlpha(palette.ink2, palette.isDark ? 0.32 : 0.24),
      6,
    );
    const elidedPattern = createDiagonalHatchPattern(
      ctx,
      withAlpha(palette.muted, palette.isDark ? 0.35 : 0.28),
      8,
    );

    const mixAmount = palette.isDark ? 0.26 : 0.18;
    const hoverMixAmount = palette.isDark ? 0.38 : 0.28;
    const selectedMixAmount = palette.isDark ? 0.44 : 0.34;
    const coalescedFill = withAlpha(palette.muted, palette.isDark ? 0.32 : 0.24);
    const zoomedDepth = zoomedNode ? zoomedNode.depth : -1;

    for (let rowIdx = 0; rowIdx < layout.rows.length; rowIdx++) {
      const row = layout.rows[rowIdx]!;
      const y = RULER_HEIGHT + 2 + rowIdx * ROW_STRIDE;

      // Binary search first bar whose x1 >= viewStart to skip left-culled bars in O(log K).
      let lo = 0;
      let hi = row.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (row[mid]!.x1 < viewStart) lo = mid + 1;
        else hi = mid;
      }
      const startIdx = lo;

      let coalStartPx = -1;
      let coalEndPx = -1;
      const flushCoalesced = () => {
        if (coalStartPx < 0) return;
        const w = Math.max(1, coalEndPx - coalStartPx);
        ctx.fillStyle = coalescedFill;
        ctx.fillRect(coalStartPx, y, w, ROW_HEIGHT);
        coalStartPx = -1;
        coalEndPx = -1;
      };

      for (let i = startIdx; i < row.length; i++) {
        const node = row[i]!;
        if (node.x0 > viewEnd) break;

        const rawX0 = ((node.x0 - viewStart) / viewSpan) * width;
        const rawX1 = ((node.x1 - viewStart) / viewSpan) * width;
        const px0 = Math.max(0, rawX0);
        const px1 = Math.min(width, rawX1);
        const barW = px1 - px0;
        if (barW <= 0) continue;

        const isSelected = node.id === selectedNodeId;
        const isHovered = node.id === hoveredNodeId;
        const isSymbolHighlighted =
          highlightedSymbolKey !== null && !node.synthetic && node.symbolKey === highlightedSymbolKey;

        // Coalesce consecutive tiny sub-1.5px bars into one merged muted rect for 60 FPS at 25k spans.
        if (barW < COALESCE_MIN_PX && !isSelected && !isHovered && !isSymbolHighlighted) {
          if (coalStartPx < 0) {
            coalStartPx = px0;
            coalEndPx = px1;
          } else if (px0 - coalEndPx <= 1.5) {
            coalEndPx = Math.max(coalEndPx, px1);
          } else {
            flushCoalesced();
            coalStartPx = px0;
            coalEndPx = px1;
          }
          continue;
        }

        flushCoalesced();

        const drawW = Math.max(1, barW - (barW > 3 ? 1 : 0));
        const baseHex = node.hasHttpError ? palette.apiErr : palette.kindHex[node.kind];
        const isAncestorOfZoom = zoomedNode !== null && rowIdx < zoomedDepth;

        const fillMix = isSelected
          ? selectedMixAmount
          : isHovered || isSymbolHighlighted
            ? hoverMixAmount
            : mixAmount;

        ctx.save();
        if (isAncestorOfZoom) ctx.globalAlpha = 0.62;

        // Bar fill
        ctx.fillStyle = node.synthetic ? palette.surfaceSunk : mixHex(palette.surface, baseHex, fillMix);
        ctx.fillRect(px0, y, drawW, ROW_HEIGHT);

        // Distinct diagonal hatch for unresolved #132 method labels & synthetic elided nodes
        if (node.synthetic && elidedPattern) {
          ctx.fillStyle = elidedPattern;
          ctx.fillRect(px0, y, drawW, ROW_HEIGHT);
        } else if (node.unresolvedLabel && unresolvedPattern) {
          ctx.fillStyle = unresolvedPattern;
          ctx.fillRect(px0, y, drawW, ROW_HEIGHT);
        }

        // Left kind accent bar (when wide enough)
        if (drawW >= 4 && !node.synthetic) {
          ctx.fillStyle = baseHex;
          ctx.fillRect(px0, y, 2.5, ROW_HEIGHT);
        }

        // Border (dashed for synthetic or approximate during_visit)
        ctx.lineWidth = isSelected ? 2 : 1;
        ctx.strokeStyle = isSelected
          ? palette.focus
          : isSymbolHighlighted || isHovered
            ? baseHex
            : node.synthetic
              ? palette.ruleStrong
              : withAlpha(baseHex, palette.isDark ? 0.55 : 0.45);
        if (node.synthetic || node.approximate) {
          ctx.setLineDash([3, 2]);
        }
        ctx.strokeRect(px0 + 0.5, y + 0.5, Math.max(0.5, drawW - 1), ROW_HEIGHT - 1);
        ctx.setLineDash([]);

        // #130 subtle info badge for unparented main-thread API spans inside an enclosing sync span
        let rightReserve = 4;
        if (node.unparentedMainApi && drawW >= 18) {
          const badgeR = 6;
          const bx = px0 + drawW - badgeR - 4;
          const by = y + ROW_HEIGHT / 2;
          ctx.fillStyle = palette.infoBadge;
          ctx.beginPath();
          ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = palette.surface;
          ctx.font = `700 9px ${palette.fontSans}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('i', bx, by + 0.5);
          ctx.textAlign = 'left';
          rightReserve = 20;
        }

        // Bar label (skipped for narrow bars to stay 60 FPS)
        if (drawW >= LABEL_MIN_PX) {
          const textX = px0 + (node.synthetic ? 6 : 7);
          const availPx = drawW - (textX - px0) - rightReserve;
          const rawLabel =
            layout.mode === 'left-heavy' && !node.synthetic
              ? `${node.name} (${formatMsCompact(node.totalMs)})`
              : node.name;
          const label = fitLabel(rawLabel, availPx);
          if (label) {
            ctx.fillStyle = node.synthetic ? palette.muted : palette.ink;
            ctx.font = `${node.synthetic ? 'italic ' : ''}11px ${palette.fontMono}`;
            ctx.textBaseline = 'middle';
            ctx.fillText(label, textX, y + ROW_HEIGHT / 2 + 0.5);
          }
        }

        ctx.restore();
      }
      flushCoalesced();
    }
  }, [
    width,
    canvasHeight,
    palette,
    layout,
    viewStart,
    viewEnd,
    viewSpan,
    selectedNodeId,
    hoveredNodeId,
    highlightedSymbolKey,
    zoomedNode,
  ]);

  useEffect(() => {
    paint();
  }, [paint]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const hitTestPointer = useCallback(
    (event: MouseEvent<HTMLCanvasElement>): FlameLayoutNode | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (y < RULER_HEIGHT || x < 0 || x > rect.width) return null;
      const rowIdx = Math.floor((y - RULER_HEIGHT - 2) / ROW_STRIDE);
      const row = layout.rows[rowIdx];
      if (!row) return null;
      const safeWidth = rect.width > 0 ? rect.width : width;
      const worldX = viewStart + (x / safeWidth) * viewSpan;
      const tolerance = (1.5 / safeWidth) * viewSpan;
      return findFlameNodeAt(row, worldX, tolerance);
    },
    [layout.rows, viewStart, viewSpan, width],
  );

  const handleMouseMove = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const hit = hitTestPointer(event);
      const nextId = hit?.id ?? null;
      if (nextId === hoveredRef.current) return;
      hoveredRef.current = nextId;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setHoveredNodeId(hoveredRef.current);
      });
    },
    [hitTestPointer],
  );

  const handleMouseLeave = useCallback(() => {
    if (hoveredRef.current === null) return;
    hoveredRef.current = null;
    setHoveredNodeId(null);
  }, []);

  const handleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const hit = hitTestPointer(event);
      onSelectNode(hit);
    },
    [hitTestPointer, onSelectNode],
  );

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const hit = hitTestPointer(event);
      if (hit) {
        onSelectNode(hit);
        setZoom(hit.id);
      } else {
        setZoom(null);
      }
    },
    [hitTestPointer, onSelectNode, setZoom],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (layout.rows.length === 0) return;

      if (event.key === 'Escape') {
        if (activeZoomId !== null) {
          event.preventDefault();
          const parentId = zoomedNode?.parentId ?? null;
          setZoom(parentId);
          return;
        }
        if (selectedNode !== null) {
          event.preventDefault();
          onSelectNode(null);
        }
        return;
      }

      if (event.key === 'Enter') {
        if (selectedNode !== null) {
          event.preventDefault();
          setZoom(selectedNode.id);
        }
        return;
      }

      const isNavKey =
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight' ||
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'Home' ||
        event.key === 'End';
      if (!isNavKey) return;

      event.preventDefault();
      const current = selectedNode ?? layout.rows[0]?.[0] ?? null;
      if (!current) return;

      if (selectedNode === null) {
        onSelectNode(current);
        return;
      }

      const currentRow = layout.rows[current.depth] ?? [];
      const idxInRow = currentRow.findIndex((n) => n.id === current.id);

      let next: FlameLayoutNode | null = null;
      if (event.key === 'ArrowLeft') {
        next = idxInRow > 0 ? currentRow[idxInRow - 1]! : current;
      } else if (event.key === 'ArrowRight') {
        next = idxInRow >= 0 && idxInRow < currentRow.length - 1 ? currentRow[idxInRow + 1]! : current;
      } else if (event.key === 'Home') {
        next = currentRow[0] ?? current;
      } else if (event.key === 'End') {
        next = currentRow[currentRow.length - 1] ?? current;
      } else if (event.key === 'ArrowUp') {
        if (current.parentId !== null) {
          next = layout.nodesById.get(current.parentId) ?? null;
        }
        if (!next && current.depth > 0) {
          const upperRow = layout.rows[current.depth - 1] ?? [];
          next = findFlameNodeAt(upperRow, (current.x0 + current.x1) / 2) ?? upperRow[0] ?? null;
        }
      } else if (event.key === 'ArrowDown') {
        const lowerRow = layout.rows[current.depth + 1];
        if (lowerRow && lowerRow.length > 0) {
          // Prefer direct child in lowerRow, falling back to bar covering current midpoint.
          next =
            lowerRow.find((n) => n.parentId === current.id) ??
            findFlameNodeAt(lowerRow, (current.x0 + current.x1) / 2) ??
            lowerRow.find((n) => n.x1 >= current.x0 && n.x0 <= current.x1) ??
            null;
        }
      }

      if (next && next.id !== current.id) {
        onSelectNode(next);
      }
    },
    [layout, activeZoomId, zoomedNode, selectedNode, onSelectNode, setZoom],
  );

  const activeReadoutNode = hoveredNode ?? selectedNode;

  return (
    <div className="fl-canvas-card" data-mode={layout.mode}>
      <div className="fl-canvas-head">
        <div className="fl-canvas-head-left">
          <span className="overline">{title}</span>
          <span className="sv-head-meta mono">
            {layout.thread === 'main' ? 'main' : `tid ${layout.thread}`} ·{' '}
            {formatMsCompact(layout.totalDurationMs)} · {layout.totalNodeCount} frames
          </span>
        </div>
        <div className="fl-canvas-head-actions">
          {selectedNode !== null && activeZoomId !== selectedNode.id && (
            <button
              type="button"
              className="btn sv-btn-compact"
              onClick={() => setZoom(selectedNode.id)}
              title="Zoom to selected frame (Enter)"
            >
              <ZoomIn size={13} aria-hidden="true" />
              <span>Zoom</span>
            </button>
          )}
          {activeZoomId !== null && (
            <button
              type="button"
              className="btn sv-btn-compact"
              onClick={() => setZoom(null)}
              title="Reset zoom to root (Esc)"
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>Reset zoom</span>
            </button>
          )}
        </div>
      </div>

      {/* Zoom Breadcrumb Trail */}
      {breadcrumbs.length > 0 && (
        <nav className="fl-breadcrumbs mono" aria-label={`${title} zoom breadcrumbs`}>
          <button type="button" className="fl-crumb" onClick={() => setZoom(null)}>
            Root
          </button>
          {breadcrumbs.map((crumb, idx) => {
            const isCurrent = idx === breadcrumbs.length - 1;
            return (
              <span key={crumb.id} className="fl-crumb-seg">
                <ChevronRight size={12} aria-hidden="true" />
                <button
                  type="button"
                  className="fl-crumb"
                  aria-current={isCurrent ? 'location' : undefined}
                  onClick={() => setZoom(crumb.id)}
                  title={`${crumb.name} · ${formatMsCompact(crumb.totalMs)}`}
                >
                  {crumb.name}
                </button>
              </span>
            );
          })}
        </nav>
      )}

      {/* Interactive HiDPI Canvas Surface */}
      {layout.rows.length === 0 ? (
        <div className="fl-empty mono">{emptyMessage}</div>
      ) : (
        <div
          ref={containerRef}
          className="fl-canvas-scroll"
          tabIndex={0}
          role="application"
          aria-label={`${title} (${layout.rows.length} rows, ${layout.totalNodeCount} frames). Use arrow keys to navigate frames, Enter to zoom, Escape to reset zoom.`}
          onKeyDown={handleKeyDown}
        >
          <canvas
            ref={canvasRef}
            className="fl-canvas"
            style={{ width: `${width}px`, height: `${canvasHeight}px` }}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeave}
            onClick={handleClick}
            onDoubleClick={handleDoubleClick}
          />
        </div>
      )}

      {/* Non-shifting hover / selection status readout + aria-live polite announcement */}
      <div className="fl-readout mono" aria-live="polite" aria-atomic="true">
        {activeReadoutNode ? (
          <span className="fl-readout-text">
            {activeReadoutNode.unparentedMainApi && (
              <span className="fl-info-pill" title={activeReadoutNode.unparentedMainApiNote ?? undefined}>
                <Info size={12} aria-hidden="true" />
                <span>Unparented API</span>
              </span>
            )}
            <span>{formatReadout(activeReadoutNode, layout.mode)}</span>
          </span>
        ) : (
          <span className="fl-readout-hint">
            Click a frame to inspect · Double-click or Enter to zoom · Arrow keys navigate · Esc resets zoom
          </span>
        )}
      </div>
    </div>
  );
}
