import { formatMsPlain } from '@lionscope/protocol/reports';
import { ChevronRight } from 'lucide-react';
import { formatThread, pluralize } from '../../reports/lib/visitDetailModel.ts';
import { describePath, type TimeSpan, type WaterfallRow } from '../../reports/lib/waterfallModel.ts';

/** Name, duration, thread, bar. The time axis and the ready line use the same columns. */
export const WIDE_COLUMNS = 'grid-cols-[minmax(0,34%)_76px_96px_minmax(0,1fr)]';
/** On a narrow panel the bar moves under the name, next to the thread. */
export const NARROW_COLUMNS = 'grid-cols-[76px_minmax(0,1fr)] gap-x-2';

const INDENT = { wide: { stepPx: 14, maxLevels: 9 }, narrow: { stepPx: 8, maxLevels: 9 } } as const;

/** Leave enough room to distinguish the hatch on very short parallel steps. */
const MIN_STRIPED_PX = 7;
const MIN_SOLID_PX = 2;

export function rowLabel(row: WaterfallRow): string {
  return row.type === 'group' ? pluralize(row.nodes.length, 'short step') : row.node.span.name;
}

function describeRow(row: WaterfallRow): string {
  const thread = row.type === 'step' ? `, ${formatThread(row.node.span.thread)}` : '';
  return `${rowLabel(row)}, ${formatMsPlain(row.durationMs)}, starts at ${formatMsPlain(row.startMs)}${thread}, ${describePath(row.path).toLowerCase()}`;
}

interface BarProps {
  row: WaterfallRow;
  range: TimeSpan;
  readyPct: number | null;
}

function Bar({ row, range, readyPct }: BarProps) {
  const spanMs = Math.max(range.endMs - range.startMs, 1);
  const scale = 100 / spanMs;
  const isWaiting = row.path === 'waiting';
  const minPx = isWaiting ? MIN_SOLID_PX : MIN_STRIPED_PX;
  const place = ({ startMs, endMs }: TimeSpan) => {
    const left = Math.max(0, Math.min(100, (startMs - range.startMs) * scale));
    const right = Math.max(left, Math.min(100, (endMs - range.startMs) * scale));
    return { left: `min(${left}%, 100% - ${minPx}px)`, width: `max(${minPx}px, ${right - left}%)` };
  };
  const isInRange = ({ startMs, endMs }: TimeSpan) => endMs >= range.startMs && startMs <= range.endMs;
  const hasGaps =
    row.blocks.length !== 1 ||
    (isWaiting && row.type === 'step' && row.node.children.some((child) => child.path === 'waiting'));
  const solid = row.hasLongestWait ? 'bg-[var(--slow)]' : 'bg-link';

  return (
    <span className="relative block h-3 overflow-hidden">
      {hasGaps && isInRange(row) && (
        <span
          style={place(row)}
          className={`absolute top-[3px] h-1.5 rounded-sm ${isWaiting ? 'bg-[var(--data-2)]' : 'bg-[var(--data-line)]'}`}
        />
      )}
      {row.blocks.filter(isInRange).map((block, idx) => (
        <span
          key={`${block.startMs}-${idx}`}
          style={place(block)}
          className={`absolute inset-y-0 rounded-[2px] ${isWaiting ? solid : 'bar-striped'}`}
        />
      ))}
      {readyPct !== null && (
        <span style={{ left: `${readyPct}%` }} className="absolute inset-y-0 w-px bg-[var(--ink-muted)]" />
      )}
    </span>
  );
}

interface WaterfallRowViewProps {
  row: WaterfallRow;
  id: string;
  top: number;
  height: number;
  range: TimeSpan;
  /** Draws the ready line inside the bar, for the narrow layout. */
  readyPct: number | null;
  isNarrow: boolean;
  isActive: boolean;
  isHighlighted: boolean;
  factsId: string | null;
  canToggle: boolean;
  onActivate: () => void;
  onToggle: () => void;
}

export function WaterfallRowView(props: WaterfallRowViewProps) {
  const {
    row,
    id,
    top,
    height,
    range,
    readyPct,
    isNarrow,
    isActive,
    isHighlighted,
    factsId,
    canToggle,
    onActivate,
    onToggle,
  } = props;
  const { stepPx, maxLevels } = isNarrow ? INDENT.narrow : INDENT.wide;
  const depth = Math.min(row.level - 1, maxLevels);
  const childCount = row.type === 'group' ? row.nodes.length : row.childCount;
  const thread = row.type === 'step' ? formatThread(row.node.span.thread) : '';
  const rowBackground = isHighlighted || factsId || isActive ? 'bg-wash' : 'hover:bg-raised';
  const isMuted = row.type === 'group' || row.isContext;

  const name = (
    <span className="relative flex h-full min-w-0 items-center" style={{ paddingLeft: depth * stepPx }}>
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} style={{ left: i * stepPx + 7 }} className="absolute inset-y-0 w-px bg-divider" />
      ))}
      <span
        onClick={(event) => {
          if (childCount === 0 || !canToggle) return;
          event.stopPropagation();
          onToggle();
        }}
        className={`flex h-full w-11 shrink-0 items-center gap-0.5 text-ink-muted ${childCount > 0 && canToggle ? 'hover:text-ink-strong' : ''}`}
      >
        {childCount > 0 && (
          <>
            <ChevronRight className={`size-3.5 shrink-0 ${row.isExpanded ? 'rotate-90' : ''}`} />
            {row.type === 'step' && childCount}
          </>
        )}
      </span>
      <span
        title={rowLabel(row)}
        className={`truncate ${row.type === 'step' ? 'font-mono' : ''} ${isMuted ? 'text-ink-muted' : 'text-ink-strong'}`}
      >
        {rowLabel(row).replace(/^androidx\.compose\.(?:ui\.platform\.)?/, '…')}
      </span>
    </span>
  );
  const duration = (
    <span
      className={`text-right whitespace-nowrap ${row.hasLongestWait ? 'font-semibold text-ink-strong' : 'text-ink'}`}
    >
      {formatMsPlain(row.durationMs)}
    </span>
  );

  return (
    <div
      id={id}
      role="treeitem"
      data-span-id={row.type === 'step' ? row.node.span.id : undefined}
      aria-label={`${describeRow(row)}${isHighlighted ? ', marked' : ''}`}
      aria-level={row.level}
      aria-posinset={row.position}
      aria-setsize={row.siblingCount}
      aria-expanded={childCount > 0 ? row.isExpanded : undefined}
      aria-selected={factsId !== null}
      aria-details={factsId ?? undefined}
      onClick={onActivate}
      style={{ top, height }}
      className={`absolute inset-x-0 cursor-pointer px-2 text-xs border-b border-divider ${rowBackground} ${
        isActive
          ? 'group-focus-visible/tree:z-10 group-focus-visible/tree:outline-2 group-focus-visible/tree:-outline-offset-2 group-focus-visible/tree:outline-link'
          : ''
      }`}
    >
      {isHighlighted && <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-link" />}
      {isNarrow ? (
        <span aria-hidden="true" className="flex h-full flex-col justify-center gap-0.5">
          <span className="grid h-6 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            {name}
            {duration}
          </span>
          <span className={`grid items-center ${NARROW_COLUMNS}`}>
            <span className="truncate text-ink-muted">{thread}</span>
            <Bar row={row} range={range} readyPct={readyPct} />
          </span>
        </span>
      ) : (
        <span aria-hidden="true" className={`grid h-full items-center ${WIDE_COLUMNS}`}>
          {name}
          {duration}
          <span className="truncate pl-4 pr-2 text-ink-muted">{thread}</span>
          <Bar row={row} range={range} readyPct={readyPct} />
        </span>
      )}
    </div>
  );
}
