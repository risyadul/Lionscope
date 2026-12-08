import { useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Info } from 'lucide-react';
import { isUnresolvedMethodLabel } from '../../lib/flameGraph.ts';
import {
  formatBytesCompact,
  formatMsCompact,
  SPAN_KIND_META,
  spanHueVar,
  type ReportVisitPerfetto,
  type ScreenVisitListItem,
  type TimelineSpanItem,
  type VisitHttpSummary,
} from '../../lib/screenVisits.ts';
import type { VisitSummaryState } from '../../hooks/useScreenVisits.ts';
import type { SystemTraceCaptureControl } from '../../hooks/useSystemTraceCapture.ts';
import { VisitSummaryView } from './VisitSummaryView.tsx';

export type InspectorSubTab = 'span' | 'summary';

interface Props {
  visit: ScreenVisitListItem | null;
  summaryState: VisitSummaryState;
  spans: readonly TimelineSpanItem[];
  selectedSpanId: number | null;
  bodiesAvailable: boolean;
  deviceApiLevel?: number | null;
  canCaptureTrace?: boolean;
  captureControl?: SystemTraceCaptureControl;
  timelinePerfetto?: ReportVisitPerfetto | null;
  /** True when inspecting an offline report snapshot: hides Open in Network, Capture Perfetto, and Export .pftrace. */
  offline?: boolean;
  /** Span IDs flagged as unparented main-thread API spans inside an enclosing sync span (#130). */
  unparentedMainApiIds?: ReadonlySet<number>;
  onSelectSpan: (spanId: number) => void;
  /** Primary API span action (default #3): opens HTTP detail inside Profiler. */
  onInspectHttp: (http: VisitHttpSummary) => void;
  /** Secondary API span action (default #3): opens the dedicated Network workspace (hidden in offline mode). */
  onOpenInNetwork?: (http: VisitHttpSummary) => void;
}

function httpStatusClass(http: VisitHttpSummary): string {
  if (http.error || (http.status !== null && http.status >= 500)) return 'sv-http-status--err';
  if (http.status !== null && http.status >= 400) return 'sv-http-status--warn';
  return 'sv-http-status--ok';
}

/**
 * Right-hand inspector docked beside Option A's Wide Span Timeline.
 * Switches between "Span detail" (with linked HTTP exchange actions) and "Visit summary".
 */
export function SpanInspectorPanel({
  visit,
  summaryState,
  spans,
  selectedSpanId,
  bodiesAvailable,
  deviceApiLevel = null,
  canCaptureTrace = false,
  captureControl,
  timelinePerfetto = null,
  offline = false,
  unparentedMainApiIds,
  onSelectSpan,
  onInspectHttp,
  onOpenInNetwork,
}: Props) {
  const [subTab, setSubTab] = useState<InspectorSubTab>('span');
  const selectedSpan = selectedSpanId !== null ? (spans.find((s) => s.id === selectedSpanId) ?? null) : null;
  const parentSpan =
    selectedSpan?.parent !== null && selectedSpan?.parent !== undefined
      ? (spans.find((s) => s.id === selectedSpan.parent) ?? null)
      : null;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const next: InspectorSubTab =
      event.key === 'Home'
        ? 'span'
        : event.key === 'End'
          ? 'summary'
          : subTab === 'span'
            ? 'summary'
            : 'span';
    setSubTab(next);
    event.currentTarget.querySelector<HTMLButtonElement>(`#sv-insp-tab-${next}`)?.focus();
  };

  return (
    <aside className="side" aria-label="Span inspector">
      <div className="side-tabs" role="tablist" aria-label="Timeline inspector" onKeyDown={handleTabKeyDown}>
        <button
          id="sv-insp-tab-span"
          type="button"
          role="tab"
          className="side-tab"
          aria-selected={subTab === 'span'}
          aria-controls="sv-insp-panel-span"
          tabIndex={subTab === 'span' ? 0 : -1}
          onClick={() => setSubTab('span')}
        >
          Span detail
        </button>
        <button
          id="sv-insp-tab-summary"
          type="button"
          role="tab"
          className="side-tab"
          aria-selected={subTab === 'summary'}
          aria-controls="sv-insp-panel-summary"
          tabIndex={subTab === 'summary' ? 0 : -1}
          onClick={() => setSubTab('summary')}
        >
          Visit summary
        </button>
      </div>

      <div
        id="sv-insp-panel-span"
        className="side-panel"
        role="tabpanel"
        aria-labelledby="sv-insp-tab-span"
        tabIndex={0}
        hidden={subTab !== 'span'}
      >
        <div className="sv-body">
          {selectedSpan === null ? (
            <div className="sv-state-panel">
              <p className="sv-state-title">Select a span</p>
              <p>
                Click any span bar or table row (or use ↑/↓ keys) to inspect timing, library attribution,
                parent nesting, and linked HTTP exchanges.
              </p>
            </div>
          ) : (
            <SpanDetailBody
              span={selectedSpan}
              parentSpan={parentSpan}
              bodiesAvailable={offline ? false : bodiesAvailable}
              offline={offline}
              isUnparentedMainApi={unparentedMainApiIds?.has(selectedSpan.id) ?? false}
              onSelectParent={parentSpan ? () => onSelectSpan(parentSpan.id) : undefined}
              onInspectHttp={onInspectHttp}
              onOpenInNetwork={offline ? undefined : onOpenInNetwork}
            />
          )}
        </div>
      </div>

      <div
        id="sv-insp-panel-summary"
        className="side-panel"
        role="tabpanel"
        aria-labelledby="sv-insp-tab-summary"
        tabIndex={0}
        hidden={subTab !== 'summary'}
      >
        <div className="sv-hub">
          <VisitSummaryView
            visit={visit}
            summaryState={summaryState}
            visitIndex={0}
            totalVisits={1}
            deviceApiLevel={deviceApiLevel}
            canCaptureTrace={offline ? false : canCaptureTrace}
            captureControl={offline ? undefined : captureControl}
            timelinePerfetto={timelinePerfetto}
            onSelectHttp={onInspectHttp}
            embeddedInInspector
            offline={offline}
          />
        </div>
      </div>
    </aside>
  );
}

function SpanDetailBody({
  span,
  parentSpan,
  bodiesAvailable,
  offline,
  isUnparentedMainApi,
  onSelectParent,
  onInspectHttp,
  onOpenInNetwork,
}: {
  span: TimelineSpanItem;
  parentSpan: TimelineSpanItem | null;
  bodiesAvailable: boolean;
  offline: boolean;
  isUnparentedMainApi: boolean;
  onSelectParent?: () => void;
  onInspectHttp: (http: VisitHttpSummary) => void;
  onOpenInNetwork?: (http: VisitHttpSummary) => void;
}) {
  const meta = SPAN_KIND_META[span.kind];
  const kindBadge = meta.code === meta.label.toUpperCase() ? meta.code : `${meta.code} · ${meta.label}`;
  const linkedHttp = span.http ?? null;
  const unresolvedLabel = isUnresolvedMethodLabel(span.name);

  return (
    <div className="sv-inspector">
      <div className="sv-span-card" style={{ '--span-hue': spanHueVar(span) } as CSSProperties}>
        <div className="sv-span-card-head">
          <span className="sv-tag">{kindBadge}</span>
          <span className={`sv-tag ${span.thread === 'main' ? 'sv-tag--main' : ''}`}>
            {span.thread === 'main' ? 'MAIN' : `tid ${span.thread}`}
          </span>
          {span.thirdParty ? (
            <span className="sv-tag sv-tag--3p">3P</span>
          ) : (
            <span className="sv-tag">app</span>
          )}
          {span.startup && <span className="sv-tag sv-tag--startup">STARTUP</span>}
          {span.carriedOver && <span className="sv-tag sv-tag--3p">CARRIED OVER</span>}
          {span.attribution === 'during_visit' && (
            <span className="sv-tag sv-tag--approx">DURING VISIT · APPROX</span>
          )}
          {unresolvedLabel && (
            <span className="sv-tag sv-tag--approx" title="Unresolved method label (#132)">
              UNRESOLVED
            </span>
          )}
          {isUnparentedMainApi && (
            <span
              className="fl-info-pill"
              title="Unparented main-thread API span inside an enclosing synchronous span (#130)"
            >
              <Info size={11} aria-hidden="true" />
              <span>Unparented API</span>
            </span>
          )}
        </div>

        <p className="sv-span-card-name mono">{span.name}</p>

        <dl className="sv-facts mono">
          <dt>Start offset</dt>
          <dd>+{formatMsCompact(span.startOffsetMs)} from visit enter</dd>
          <dt>Duration</dt>
          <dd>
            {formatMsCompact(span.durationMs)} (self {formatMsCompact(span.selfMs)})
          </dd>
          <dt>Library</dt>
          <dd>
            {span.libraryDisplayName && span.libraryDisplayName !== span.lib
              ? `${span.libraryDisplayName} (${span.lib})`
              : span.lib}
          </dd>
          <dt>Attribution</dt>
          <dd>
            {span.attribution} ({span.confidence})
          </dd>
          {parentSpan && onSelectParent && (
            <>
              <dt>Parent span</dt>
              <dd>
                <button type="button" className="sv-parent-link" onClick={onSelectParent}>
                  {parentSpan.name}
                </button>
              </dd>
            </>
          )}
        </dl>
      </div>

      {linkedHttp ? (
        <div className="sv-http-box" aria-label="Linked HTTP exchange">
          <span className="overline">Linked HTTP exchange (#{linkedHttp.id})</span>
          <p className="sv-http-url mono">
            <span className={`sv-http-status ${httpStatusClass(linkedHttp)}`}>
              {linkedHttp.status ?? (linkedHttp.error ? 'ERR' : '…')}
            </span>{' '}
            {linkedHttp.method} {linkedHttp.url}
          </p>
          <dl className="sv-facts mono">
            <dt>Timing</dt>
            <dd>{formatMsCompact(linkedHttp.durationMs)}</dd>
            {(linkedHttp.requestSize !== undefined || linkedHttp.responseSize !== undefined) && (
              <>
                <dt>Payload</dt>
                <dd>
                  ↑ {formatBytesCompact(linkedHttp.requestSize)} · ↓{' '}
                  {formatBytesCompact(linkedHttp.responseSize)}
                </dd>
              </>
            )}
            <dt>Bodies</dt>
            <dd>
              {offline
                ? 'Not stored in offline report snapshots'
                : bodiesAvailable
                  ? 'Allowed by Network bodies permission'
                  : 'Hidden by Permissions'}
            </dd>
          </dl>
          <div className="sv-http-actions">
            <button
              type="button"
              className="btn btn--primary sv-btn-compact"
              onClick={() => onInspectHttp(linkedHttp)}
            >
              Inspect HTTP detail
            </button>
            {!offline && onOpenInNetwork && (
              <button
                type="button"
                className="btn sv-btn-compact"
                onClick={() => onOpenInNetwork(linkedHttp)}
              >
                Open in Network
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="sv-kv-line">
          Keyboard: ↑/↓ move spans in the table, Enter selects, Esc returns to live charts.
        </p>
      )}
    </div>
  );
}
