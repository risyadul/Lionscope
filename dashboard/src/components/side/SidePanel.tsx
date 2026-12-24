import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { formatInteger } from '../../lib/format.ts';
import { Button, PageHeader } from '../../ui/primitives/index.ts';
import './side.css';

export type SideTab =
  | 'heap'
  | 'crashes'
  | 'screens'
  | 'stalls'
  | 'layouts'
  | 'startup'
  | 'network'
  | 'state'
  | 'storage'
  | 'inspector';

const TABS: readonly { id: SideTab; label: string }[] = [
  { id: 'screens', label: 'Visits' },
  { id: 'stalls', label: 'Stalls' },
  { id: 'layouts', label: 'Layouts' },
  { id: 'startup', label: 'Startup' },
  { id: 'network', label: 'Network' },
  { id: 'state', label: 'Saved State' },
  { id: 'heap', label: 'Heap' },
  { id: 'crashes', label: 'Crashes' },
  { id: 'storage', label: 'Storage' },
  { id: 'inspector', label: 'Layout Inspector' },
];

const PROFILER_TABS = TABS.filter((tab) =>
  ['screens', 'stalls', 'layouts', 'startup', 'state', 'heap', 'crashes'].includes(tab.id),
);

type Props = {
  tab: SideTab;
  onTabChange: (tab: SideTab) => void;
  /** Rows in the screens table, shown on its tab. */
  screenCount: number;
  heap?: ReactNode;
  crashes?: ReactNode;
  crashCount?: number;
  /** Stalls in the visible window, shown on its tab. */
  stallCount: number;
  /** Layouts in the visible window, shown on its tab. */
  layoutCount: number;
  /** App startup runs in the session, shown on its tab. */
  startupCount?: number;
  /** HTTP exchanges in the visible window, shown on its tab. */
  networkCount: number;
  /** Saved-state reports in the window plus TransactionTooLarge failures, shown on its tab. */
  stateCount: number;
  /** Views in the latest Inspector snapshot, shown on its tab. */
  inspectorCount: number;
  screens: ReactNode;
  stalls: ReactNode;
  layouts: ReactNode;
  startup?: ReactNode;
  network: ReactNode;
  state: ReactNode;
  /** The storage inspector (0.13.0); no count on its tab. */
  storage: ReactNode;
  inspector: ReactNode;
  /** Only this tab, under a heading instead of the tab list (the Inspector view); the others stay mounted. */
  lockedTab?: SideTab;
  contextAction?: ReactNode;
};

/** The right-hand column: the per-screen table and stalls share it as tabs (both stay mounted). */
export function SidePanel({
  tab,
  onTabChange,
  screenCount,
  heap,
  crashes,
  crashCount = 0,
  stallCount,
  layoutCount,
  startupCount = 0,
  networkCount,
  stateCount,
  inspectorCount,
  screens,
  stalls,
  layouts,
  startup,
  network,
  state,
  storage,
  inspector,
  lockedTab,
  contextAction,
}: Props) {
  const counts: Record<SideTab, number> = {
    screens: screenCount,
    heap: 0,
    crashes: crashCount,
    stalls: stallCount,
    layouts: layoutCount,
    startup: startupCount,
    network: networkCount,
    state: stateCount,
    storage: 0,
    inspector: inspectorCount,
  };
  const panels: Record<SideTab, ReactNode> = {
    screens,
    heap,
    crashes,
    stalls,
    layouts,
    startup,
    network,
    state,
    storage,
    inspector,
  };
  // The strip scrolls when the column is narrow: the selected tab is kept in view (its label never ends up cut off).
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current
      ?.querySelector<HTMLElement>(`#side-tab-${tab}`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tab]);
  // WAI-ARIA tabs: arrows wrap, Home/End jump to the ends; selection follows focus.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = PROFILER_TABS.findIndex((t) => t.id === tab);
    let index: number;
    if (event.key === 'ArrowRight') index = (at + 1) % PROFILER_TABS.length;
    else if (event.key === 'ArrowLeft') index = (at - 1 + PROFILER_TABS.length) % PROFILER_TABS.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = PROFILER_TABS.length - 1;
    else return;
    const next = PROFILER_TABS[index];
    if (!next) return;
    event.preventDefault();
    onTabChange(next.id);
    event.currentTarget.querySelector<HTMLButtonElement>(`#side-tab-${next.id}`)?.focus();
  };

  if (lockedTab !== undefined) {
    const locked = TABS.find((t) => t.id === lockedTab);
    return (
      <aside className="side" data-locked={lockedTab} aria-labelledby={`side-title-${lockedTab}`}>
        <PageHeader
          className="side-tabs"
          id={`side-title-${lockedTab}`}
          title={locked?.label}
          subtitle={
            <>
              {counts[lockedTab] > 0 && (
                <span className="side-tab-count mono" data-tab={lockedTab}>
                  {formatInteger(counts[lockedTab])}
                </span>
              )}
            </>
          }
        >
          {contextAction}
        </PageHeader>
        {TABS.map((t) => (
          <div
            key={t.id}
            id={`side-panel-${t.id}`}
            role="region"
            aria-label={`${t.label} workspace`}
            className="side-panel"
            hidden={t.id !== lockedTab}
          >
            {panels[t.id]}
          </div>
        ))}
      </aside>
    );
  }

  return (
    <aside className="side" aria-label="Performance analysis">
      <div ref={strip} className="side-tabs" role="tablist" aria-label="Side panel" onKeyDown={handleKeyDown}>
        {PROFILER_TABS.map((t) => (
          <Button
            variant="ghost"
            size="sm"
            key={t.id}
            id={`side-tab-${t.id}`}
            type="button"
            role="tab"
            className="side-tab"
            aria-selected={tab === t.id}
            aria-controls={`side-panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => onTabChange(t.id)}
          >
            {t.label}
            {counts[t.id] > 0 && (
              <span className="side-tab-count mono" data-tab={t.id}>
                {formatInteger(counts[t.id])}
              </span>
            )}
          </Button>
        ))}
      </div>
      {TABS.map((t) => (
        <div
          key={t.id}
          id={`side-panel-${t.id}`}
          className="side-panel"
          role="tabpanel"
          aria-labelledby={`side-tab-${t.id}`}
          tabIndex={0}
          hidden={tab !== t.id}
        >
          {panels[t.id]}
        </div>
      ))}
    </aside>
  );
}
