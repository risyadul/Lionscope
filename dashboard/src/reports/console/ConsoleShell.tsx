import { PageHeader } from '../../ui/primitives/index.ts';
import { Help } from './Help.tsx';
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  Contrast,
  History,
  LayoutDashboard,
  Moon,
  Smartphone,
  Sun,
} from 'lucide-react';
import { REPORT_STATUS_LABELS } from '@lionscope/protocol/reports';
import type { ReportsRecorderStatus } from '../lib/api.ts';
import {
  REPORTS_THEME_LABELS,
  nextReportsThemeMode,
  type ReportsThemeMode,
  type ResolvedReportsTheme,
} from '../lib/theme.ts';
import { REPORTS_MENUS, REPORTS_MENU_LABELS, type ReportsMenu } from '../lib/urlState.ts';
import { BrandMark } from './BrandMark.tsx';
import { RecorderOffNotice } from './RecorderOffNotice.tsx';
import { StatusIcon } from './Status.tsx';
import { VerdictLabel } from './Verdict.tsx';

function MenuIcon({ menu }: { menu: ReportsMenu }) {
  switch (menu) {
    case 'overview':
      return <LayoutDashboard className="size-4 shrink-0 max-lg:hidden" aria-hidden="true" />;
    case 'screens':
      return <Smartphone className="size-4 shrink-0 max-lg:hidden" aria-hidden="true" />;
    case 'sessions':
      return <History className="size-4 shrink-0 max-lg:hidden" aria-hidden="true" />;
    case 'compare':
      return <ArrowLeftRight className="size-4 shrink-0 max-lg:hidden" aria-hidden="true" />;
  }
}

function ThemeIcon({ mode }: { mode: ReportsThemeMode }) {
  switch (mode) {
    case 'light':
      return <Sun className="size-4 shrink-0" aria-hidden="true" />;
    case 'dark':
      return <Moon className="size-4 shrink-0" aria-hidden="true" />;
    case 'system':
      return <Contrast className="size-4 shrink-0" aria-hidden="true" />;
  }
}

interface LegendRow {
  readonly key: string;
  readonly mark: ReactNode;
  readonly rule: string;
}

const STATUS_LEGEND: readonly LegendRow[] = [
  {
    key: 'slow',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="slow" />
        {REPORT_STATUS_LABELS.slow}
      </span>
    ),
    rule: 'Typical visit over 1.5 s',
  },
  {
    key: 'sometimes_slow',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="sometimes_slow" />
        {REPORT_STATUS_LABELS.sometimes_slow}
      </span>
    ),
    rule: 'Typical visit is not slow, but at least one is',
  },
  {
    key: 'a_bit_slow',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="a_bit_slow" />
        {REPORT_STATUS_LABELS.a_bit_slow}
      </span>
    ),
    rule: 'Typical visit 1.0 to 1.5 s',
  },
  {
    key: 'ok',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="ok" />
        {REPORT_STATUS_LABELS.ok}
      </span>
    ),
    rule: 'Typical visit under 1.0 s',
  },
];

const VERDICT_LEGEND: readonly LegendRow[] = [
  { key: 'slower', mark: <VerdictLabel verdict="slower" />, rule: 'By 0.1 s or 10%, whichever is more' },
  { key: 'faster', mark: <VerdictLabel verdict="faster" />, rule: 'By 0.1 s or 10%, whichever is more' },
  {
    key: 'no_real_change',
    mark: <VerdictLabel verdict="no_real_change" />,
    rule: 'A smaller difference than that',
  },
  {
    key: 'not_enough_data',
    mark: <VerdictLabel verdict="not_enough_data" />,
    rule: 'Under 3 timed visits on one side',
  },
  {
    key: 'not_comparable',
    mark: <VerdictLabel verdict="not_comparable" />,
    rule: 'Mismatch prevented a fair diff',
  },
];

export interface ConsoleShellProps {
  menu: ReportsMenu;
  /** Context header rendered above `<main>`: `SessionHeader` on Overview/Screens, or null on Compare/Sessions. */
  header: ReactNode;
  onSelectMenu: (menu: ReportsMenu) => void;
  embedded?: boolean;
  themeMode: ReportsThemeMode;
  resolvedTheme: ResolvedReportsTheme;
  onCycleTheme: () => void;
  /** Kept visible in the shell whenever the background recorder is disabled until Sessions places it. */
  recorder?: ReportsRecorderStatus | null;
  /** Set false when the active page header already renders `RecorderOffNotice`. Default `true`. */
  showRecorderOff?: boolean;
  children: ReactNode;
}

/**
 * Shared standalone shell for `/reports`: horizontal navigation, Live Profiler link at
 * every width (inside `<nav aria-label="Reports menu">`), theme toggle, legend, and main slot.
 */
export function ConsoleShell({
  menu,
  header,
  onSelectMenu,
  embedded,
  themeMode,
  resolvedTheme,
  onCycleTheme,
  recorder,
  showRecorderOff = true,
  children,
}: ConsoleShellProps) {
  const nextTheme = nextReportsThemeMode(themeMode);
  const themeAria =
    themeMode === 'system'
      ? `Color theme: System (currently ${resolvedTheme}). Switch to ${REPORTS_THEME_LABELS[nextTheme]}`
      : `Color theme: ${REPORTS_THEME_LABELS[themeMode]}. Switch to ${REPORTS_THEME_LABELS[nextTheme]}`;

  const tools = (
    <div className="nav-tools">
      <Help label="Reading the report">
        <dl className="space-y-3 text-xs">
          {(menu === 'compare' ? VERDICT_LEGEND : STATUS_LEGEND).map(({ key, mark, rule }) => (
            <div key={key}>
              <dt>{mark}</dt>
              <dd className="pl-[18px] leading-4 text-ink-muted">{rule}</dd>
            </div>
          ))}
        </dl>
      </Help>
      {showRecorderOff && <RecorderOffNotice recorder={recorder} align="start" />}
      {!embedded && (
        <button
          type="button"
          onClick={onCycleTheme}
          aria-label={themeAria}
          title={themeAria}
          className="touch-target flex min-h-8 items-center gap-2 rounded-[4px] px-2 text-xs text-ink-muted hover:bg-raised hover:text-ink-strong max-lg:px-2.5 lg:text-sm"
        >
          <ThemeIcon mode={themeMode} />
          <span className="max-sm:sr-only">{REPORTS_THEME_LABELS[themeMode]}</span>
        </button>
      )}
    </div>
  );
  return (
    <div className="flex min-h-dvh flex-1 flex-col bg-canvas text-ink">
      <a
        href="#reports-main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-panel focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-ink-strong focus:ring-2 focus:ring-ring"
      >
        Skip to report
      </a>

      {!embedded && (
        <aside className="reports-nav">
          <div className="flex items-center gap-2 font-semibold text-ink-strong">
            <BrandMark />
            <span className="truncate">Lionscope</span>
          </div>

          <nav aria-label="Reports menu" className="flex items-stretch">
            {REPORTS_MENUS.map((id) => {
              const isCurrent = menu === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => onSelectMenu(id)}
                  className="touch-target"
                >
                  <MenuIcon menu={id} />
                  <span>{REPORTS_MENU_LABELS[id]}</span>
                </button>
              );
            })}

            <a href="/" className="touch-target">
              <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
              <span>Live Profiler</span>
            </a>
          </nav>
          {tools}
        </aside>
      )}

      <div className="report-wrap flex min-w-0 flex-1 flex-col">
        {(header || embedded) &&
          (embedded && menu === 'overview' ? (
            <PageHeader
              mode="Reports"
              title={REPORTS_MENU_LABELS[menu]}
              className="gap-x-3 px-3 pt-2 sm:px-5 lg:min-h-16 lg:pt-3"
            >
              {tools}
              {header}
            </PageHeader>
          ) : (
            <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-2 sm:px-5 lg:min-h-16 lg:pt-3">
              {menu === 'overview' && (
                <h1 className="text-2xl font-semibold text-ink-strong">{REPORTS_MENU_LABELS[menu]}</h1>
              )}
              {menu === 'compare' && (
                <span className="text-2xl font-semibold text-ink-strong">{REPORTS_MENU_LABELS[menu]}</span>
              )}
              {embedded && menu === 'compare' && tools}
              {header}
              {embedded && menu !== 'compare' && tools}
            </header>
          ))}
        <main
          id="reports-main"
          tabIndex={-1}
          className="min-w-0 flex-1 px-3 pt-3 pb-6 outline-none sm:px-5 lg:pt-2"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
