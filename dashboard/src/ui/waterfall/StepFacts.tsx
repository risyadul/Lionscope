import { Button } from '../primitives/index.ts';
import type { VisitHttpSummary } from '../../lib/screenVisits.ts';
import { formatMsPlain } from '@lionscope/protocol/reports';
import { SPAN_KIND_LABELS, formatThread } from '../../reports/lib/visitDetailModel.ts';
import { describeEvidence, describePath, type SpanNode } from '../../reports/lib/waterfallModel.ts';

export interface LiveActions {
  httpById: ReadonlyMap<number, VisitHttpSummary>;
  onInspectHttp: (http: VisitHttpSummary, id: number) => void;
  onOpenInNetwork: (http: VisitHttpSummary) => void;
  bodiesAvailable: boolean;
}

interface StepFactsProps {
  live?: LiveActions;
  onParent: () => void;
  node: SpanNode;
  visitMs: number;
  parentName: string | null;
  onZoom: () => void;
  onClose: () => void;
}

/** Everything recorded about one step, with its full name and honest flags. */
export function StepFacts({ node, visitMs, live, onParent, parentName, onZoom, onClose }: StepFactsProps) {
  const { span } = node;
  const http = live?.httpById.get(span.id);
  const facts: [string, string][] = [
    ['Starts at', formatMsPlain(span.startOffsetMs)],
    ['Ends at', formatMsPlain(node.endMs)],
    ['Own waiting time', formatMsPlain(span.waitingMs)],
    ...(span.selfMs !== span.waitingMs ? [['Own time', formatMsPlain(span.selfMs)] as [string, string]] : []),
    ['Type', SPAN_KIND_LABELS[span.kind]],
    ['Library', span.library],
    ['Thread', formatThread(span.thread)],
    ['Waiting', describePath(node.path)],
    ['Evidence', describeEvidence(node)],
    ...(parentName ? [['Inside', parentName] as [string, string]] : []),
    ...(span.carriedOver ? [['Scope', 'Carried over across visit boundary'] as [string, string]] : []),
    ...(span.async ? [['Execution', 'Async (non-blocking)'] as [string, string]] : []),
    ...(span.labelHidden ? [['Name', 'Hidden (Storage read was off)'] as [string, string]] : []),
  ];

  return (
    <div className="border-t border-divider pt-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <p className="min-w-0 flex-1 basis-60 font-mono text-sm [overflow-wrap:anywhere] text-ink-strong">
          {span.name}
        </p>
        <span className="flex gap-4 text-xs">
          <button type="button" onClick={onZoom} className="link touch-target">
            Zoom to this step
          </button>
          <button type="button" onClick={onClose} className="link touch-target">
            Close
          </button>
        </span>
      </div>
      <p className="mt-3 text-xs text-ink-muted">Duration</p>
      <p className="text-3xl tabular-nums whitespace-nowrap font-semibold text-ink-strong">
        {formatMsPlain(span.durationMs)}
      </p>
      {visitMs > 0 && (
        <div className="my-3 flex items-center gap-2 text-xs tabular-nums text-link">
          <progress
            aria-label="Step duration relative to visit"
            className="h-2 min-w-0 flex-1 appearance-none overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-raised [&::-webkit-progress-value]:bg-[var(--action)] [&::-moz-progress-bar]:bg-[var(--action)]"
            max={visitMs}
            value={span.durationMs}
          />
          {((100 * span.durationMs) / visitMs).toFixed(1)}%
        </div>
      )}
      <dl className="mt-3 grid gap-2 text-xs">
        {facts.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[40%_1fr] gap-2">
            <dt className="text-ink-muted">{label}</dt>
            <dd className="[overflow-wrap:anywhere] text-ink-strong">
              {label === 'Inside' ? (
                <button type="button" className="link touch-target text-left" onClick={onParent}>
                  {value}
                </button>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
      {live && http && (
        <div className="mt-3 grid gap-2 border-t border-divider pt-3 text-xs [overflow-wrap:anywhere]">
          <strong>Linked HTTP exchange (#{http.id})</strong>
          <p className="font-mono">
            {http.method} {http.path ?? http.url} · {http.status ?? http.state ?? 'Unknown status'}
          </p>
          {!live.bodiesAvailable && <p>Request and response bodies unavailable</p>}
          <Button variant="outline" shape="pill" onClick={() => live.onInspectHttp(http, span.id)}>
            Inspect HTTP detail
          </Button>
          <Button shape="pill" onClick={() => live.onOpenInNetwork(http)}>
            Open in Network
          </Button>
        </div>
      )}
    </div>
  );
}
