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
  parentName: string | null;
  onZoom: () => void;
  onClose: () => void;
}

/** Everything recorded about one step, with its full name and honest flags. */
export function StepFacts({ node, live, onParent, parentName, onZoom, onClose }: StepFactsProps) {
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
    <div className="border-y border-divider bg-panel px-3 py-2.5">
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
      <p className="text-lg font-semibold text-ink-strong">{formatMsPlain(span.durationMs)}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 text-xs sm:grid-cols-3 lg:grid-cols-2">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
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
          <button className="btn sv-btn-compact" onClick={() => live.onInspectHttp(http, span.id)}>
            Inspect HTTP detail
          </button>
          <button className="btn btn--primary sv-btn-compact" onClick={() => live.onOpenInNetwork(http)}>
            Open in Network
          </button>
        </div>
      )}
    </div>
  );
}
