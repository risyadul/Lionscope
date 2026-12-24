import { Button, Card } from '../primitives/index.ts';
import type { TimeSpan } from '../../reports/lib/waterfallModel.ts';
import { type ReactNode, useRef, useState, type KeyboardEvent } from 'react';
import { computeCpuFrameSegments, isSectionTruncated, shortGcKind } from '../../lib/perfettoTimeline.ts';
import {
  formatBytesCompact,
  formatMsCompact,
  type NormalizedThreadState,
  type VisitTimelinePerfetto,
} from '../../lib/screenVisits.ts';

interface PerfettoSelectedMarker {
  readonly key: string;
  readonly summary: string;
}

const STATE_LABELS: Readonly<Record<NormalizedThreadState, string>> = {
  running: 'Running',
  runnable: 'Runnable',
  io_wait: 'IO wait',
  sleeping: 'Sleeping',
};

function handleStripRovingKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  container: HTMLDivElement | null,
  currentIndex: number,
  total: number,
  onMoveIndex: (nextIndex: number) => void,
): void {
  if (total <= 1) return;
  let next: number | null = null;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    next = Math.min(total - 1, currentIndex + 1);
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    next = Math.max(0, currentIndex - 1);
  } else if (event.key === 'Home') {
    next = 0;
  } else if (event.key === 'End') {
    next = total - 1;
  }
  if (next === null || next === currentIndex) return;
  event.preventDefault();
  onMoveIndex(next);
  container?.querySelector<HTMLButtonElement>(`button[data-strip-idx="${next}"]`)?.focus();
}

interface Marker extends PerfettoSelectedMarker {
  startOffsetMs: number;
  durationMs: number;
  className: string;
  content?: ReactNode;
  state?: NormalizedThreadState;
}

interface Axis {
  range: TimeSpan;
  ticksMs: readonly number[];
  readyPct: number | null;
  columns: string;
  narrow: boolean;
}

function TraceRow({
  axis,
  id,
  label,
  note,
  partial,
  markers,
  selected,
  onSelect,
}: {
  axis: Axis;
  id: string;
  label: string;
  note: string;
  partial: boolean;
  markers: Marker[];
  selected: PerfettoSelectedMarker | null;
  onSelect: (marker: PerfettoSelectedMarker | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState(0);
  const { range, ticksMs, readyPct, columns, narrow } = axis;
  const pct = (ms: number) => (100 * (ms - range.startMs)) / Math.max(1, range.endMs - range.startMs);
  const visible = markers.filter(
    (m) => m.startOffsetMs < range.endMs && m.startOffsetMs + m.durationMs >= range.startMs,
  );
  return (
    <div
      className={`sv-perfetto-row grid items-center px-2 ${columns}`}
      data-strip={id}
      data-truncated={partial || undefined}
      role="group"
      aria-label={`Perfetto ${label}`}
    >
      <div className={`sv-perfetto-gutter ${narrow ? 'col-span-2' : 'col-span-3'}`}>
        <strong>{label}</strong> <span className="mono whitespace-nowrap">{note}</span>
        {partial && <span className="sv-tag sv-tag--3p sv-perfetto-partial">partial</span>}
      </div>
      <div className={`sv-track-area ${narrow ? 'col-start-2' : ''}`} ref={ref}>
        {ticksMs.map((ms) => (
          <span key={ms} className="sv-guide" style={{ left: `${pct(ms)}%` }} />
        ))}
        {readyPct !== null && <span className="sv-guide sv-guide--ready" style={{ left: `${readyPct}%` }} />}
        <div className={id === 'main-state' ? 'sv-ts-ribbon' : undefined} role="group" aria-label={label}>
          {visible.map((m, index) => {
            const left = Math.max(0, pct(m.startOffsetMs));
            const right = Math.min(100, pct(m.startOffsetMs + m.durationMs));
            const pressed = selected?.key === m.key;
            return (
              <button
                key={m.key}
                type="button"
                data-strip-idx={index}
                data-state={m.state}
                tabIndex={index === Math.min(tab, visible.length - 1) ? 0 : -1}
                aria-pressed={pressed}
                aria-label={m.summary}
                title={m.summary}
                className={m.className}
                style={{ left: `min(${left}%, 100% - 3px)`, width: `max(3px,${right - left}%)` }}
                onClick={() => {
                  setTab(index);
                  onSelect(pressed ? null : m);
                }}
                onKeyDown={(e) => handleStripRovingKeyDown(e, ref.current, index, visible.length, setTab)}
              >
                {m.content}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Share the tree's measured scrollport, grid columns and zoom window, including partial edge slices. */
export function PerfettoTimelineStrips({
  perfetto,
  width,
  ...axis
}: Axis & { perfetto: VisitTimelinePerfetto; width: number }) {
  const [selected, setSelected] = useState<PerfettoSelectedMarker | null>(null);
  const shared = { axis, selected, onSelect: setSelected };
  const { frameTimeline: ft, cpuFrames: cpu, gcEvents: gc, threadState: state, truncatedSections } = perfetto;
  const compose = perfetto.apiLevel >= 31 ? (perfetto.composeSlices ?? []) : [];
  const partial = (...names: string[]) => isSectionTruncated(truncatedSections, names);
  return (
    <Card
      className="sv-strips mb-3 p-0 py-2"
      style={{ width, maxWidth: '100%' }}
      data-approx={perfetto.approximate || undefined}
    >
      <div className={`grid px-2 py-1 text-xs text-ink-muted ${axis.columns}`}>
        <div className={axis.narrow ? 'col-span-2' : 'col-span-3'}>
          <strong className="mr-2 text-sm text-ink">Perfetto</strong>API {perfetto.apiLevel} · GPU not
          available yet
        </div>
        <span
          className={`flex justify-between whitespace-nowrap font-mono ${axis.narrow ? 'col-start-2' : ''}`}
        >
          <span>{Number((axis.range.startMs / 1000).toFixed(3))} s</span>
          <span>{Number((axis.range.endMs / 1000).toFixed(3))} s</span>
        </span>
      </div>
      {ft && (
        <TraceRow
          {...shared}
          id="frame-timeline"
          label="FrameTimeline"
          note={`${ft.appJankFrames} app · ${ft.surfaceFlingerJankFrames} SF`}
          partial={ft.truncated || partial('frame_timeline')}
          markers={ft.jankFrames.map((f, i) => {
            const category =
              f.category === 'app' ? 'App' : f.category === 'surfaceflinger' ? 'SurfaceFlinger' : 'Other';
            return {
              ...f,
              key: `ft-${f.monoNs}-${i}`,
              className: `sv-jank-bar sv-jank-bar--${f.category}`,
              summary: `${category} jank · Frame #${f.token} at +${formatMsCompact(f.startOffsetMs)}, duration ${formatMsCompact(f.durationMs)} (${f.jankType || f.presentType})`,
            };
          })}
        />
      )}
      {!ft && cpu && (
        <TraceRow
          {...shared}
          id="cpu-frames"
          label="CPU frames"
          note={`${cpu.slowCpuFrames} slow of ${cpu.totalFrames}`}
          partial={cpu.truncated || partial('slices', 'cpu_frames')}
          markers={cpu.slowFrames.map((f, i) => ({
            ...f,
            key: `cpu-${f.monoNs}-${i}`,
            className: 'sv-cpu-frame-bar',
            summary: `Slow CPU frame #${f.frameId} at +${formatMsCompact(f.startOffsetMs)}, duration ${formatMsCompact(f.durationMs)} · ${f.phases
              .slice(0, 4)
              .map((p) => p.normalizedPhase + ' ' + formatMsCompact(p.durationMs))
              .join(', ')}`,
            content: computeCpuFrameSegments(f).map((s) => (
              <span
                key={s.group}
                className={`sv-cpu-phase sv-cpu-phase--${s.group}`}
                style={{ width: `${s.widthPct}%` }}
              />
            )),
          }))}
        />
      )}
      {compose.length > 0 && (
        <TraceRow
          {...shared}
          id="compose"
          label="Compose recomposition (API 31+)"
          note={`${compose.filter((s) => s.recomposition).length} recomposition slices · ${formatMsCompact(compose.reduce((sum, s) => sum + Number(s.durNs) / 1e6, 0))}`}
          partial={!!perfetto.composeSlicesTruncated || partial('compose_slices')}
          markers={compose.map((s, i) => {
            const durationMs = Number(s.durNs) / 1e6;
            const action = s.skipped ? 'Skipped' : s.recomposition ? 'Recomposed' : 'Composed';
            return {
              key: `compose-${s.monoNs}-${i}`,
              startOffsetMs: s.startOffsetMs,
              durationMs,
              className: s.skipped
                ? 'sv-compose-bar bar-striped'
                : s.recomposition
                  ? 'sv-compose-bar bg-[var(--slow)]'
                  : 'sv-compose-bar bg-[var(--event)]',
              summary: `${action} · ${formatMsCompact(durationMs)} at +${formatMsCompact(s.startOffsetMs)} · recomposition count ${s.recompositionCount ?? 'unknown'} · Untrusted app data: ${s.name}`,
            };
          })}
        />
      )}
      {gc.length > 0 && (
        <TraceRow
          {...shared}
          id="gc"
          label="ART GC"
          note={`${gc.length} events`}
          partial={perfetto.gcEventsTruncated || perfetto.gcWaitsTruncated || partial('gc', 'gc_waits')}
          markers={gc.map((e, i) => ({
            ...e,
            key: `gc-${e.monoNs}-${i}`,
            className: 'sv-gc-pill',
            summary: `ART GC (${shortGcKind(e.kind)}) at +${formatMsCompact(e.startOffsetMs)}, duration ${formatMsCompact(e.durationMs)}${e.pauseMs !== null ? ', pause ' + formatMsCompact(e.pauseMs) : ''}${e.freedBytes !== null ? ', freed ' + formatBytesCompact(e.freedBytes) : ''}`,
            content: e.pauseMs !== null && e.pauseMs > 0 ? <span className="sv-gc-pause" /> : null,
          }))}
        />
      )}
      {state && (
        <TraceRow
          {...shared}
          id="main-state"
          label="Main thread state"
          note={`IO wait ${formatMsCompact(state.summary.ioWaitMs)}`}
          partial={state.truncated || partial('thread_states')}
          markers={state.segments
            .filter((s) => s.state !== 'sleeping')
            .map((s, i) => ({
              ...s,
              key: `state-${s.startOffsetMs}-${i}`,
              className: `sv-ts-seg sv-ts-seg--${s.state}`,
              summary: `Main thread ${STATE_LABELS[s.state]} at +${formatMsCompact(s.startOffsetMs)}, duration ${formatMsCompact(s.durationMs)}${s.blockedFunction ? ' (' + s.blockedFunction + ')' : ''}`,
            }))}
        />
      )}
      <PerfettoTimelineLegend
        perfetto={perfetto}
        selectedMarker={selected}
        onClearMarker={() => setSelected(null)}
      />
    </Card>
  );
}
/** Compact legend for active Perfetto strips, pairing every color with a non-color cue and label. */
function PerfettoTimelineLegend({
  perfetto,
  selectedMarker,
  onClearMarker,
}: {
  perfetto: VisitTimelinePerfetto;
  selectedMarker: PerfettoSelectedMarker | null;
  onClearMarker: () => void;
}) {
  const showFrameTimeline = perfetto.frameTimeline !== null;
  const showCpuFrames = !showFrameTimeline && perfetto.cpuFrames !== null;
  const showGc = perfetto.gcEvents.length > 0;
  const showThreadState = perfetto.threadState !== null;

  return (
    <div className="sv-perfetto-legend-wrap">
      <div className="sv-perfetto-legend mono" aria-label="Perfetto strip legend">
        {showFrameTimeline && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--app-jank" aria-hidden="true" />
              App jank
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--sf-jank" aria-hidden="true" />
              SF jank
            </span>
          </>
        )}
        {showCpuFrames && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-ui" aria-hidden="true" />
              UI (doFrame / RV)
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-inflate" aria-hidden="true" />
              inflate
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--cpu-render" aria-hidden="true" />
              RenderThread
            </span>
          </>
        )}
        {perfetto.apiLevel >= 31 && !!perfetto.composeSlices?.length && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch bg-[var(--event)]" aria-hidden="true" />
              Initial
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch bg-[var(--slow)]" aria-hidden />
              Recompose
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch bar-striped" aria-hidden="true" />
              Skipped
            </span>
          </>
        )}
        {showThreadState && (
          <>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--running" aria-hidden="true" />
              Running
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--runnable" aria-hidden="true" />
              Runnable
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--io_wait" aria-hidden="true" />
              IO wait
            </span>
            <span className="sv-swatch-item">
              <span className="sv-swatch sv-swatch--sleeping" aria-hidden="true" />
              Sleeping
            </span>
          </>
        )}
        {showGc && (
          <span className="sv-swatch-item">
            <span className="sv-swatch sv-swatch--gc" aria-hidden="true" />
            GC (bar = pause)
          </span>
        )}
      </div>
      {selectedMarker && (
        <div className="sv-perfetto-detail mono" role="status" aria-live="polite">
          <span>{selectedMarker.summary}</span>
          <Button
            size="icon-sm"
            variant="ghost"
            shape="pill"
            aria-label="Clear selected Perfetto marker"
            onClick={onClearMarker}
          >
            ×
          </Button>
        </div>
      )}
    </div>
  );
}
