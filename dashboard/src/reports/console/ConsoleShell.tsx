import type { ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  CircleAlert,
  Contrast,
  History,
  LayoutDashboard,
  Moon,
  Smartphone,
  Sun,
} from 'lucide-react';
import type { ReportsRecorderStatus } from '../lib/api.ts';
import {
  REPORTS_THEME_LABELS,
  nextReportsThemeMode,
  type ReportsThemeMode,
  type ResolvedReportsTheme,
} from '../lib/theme.ts';
import { REPORTS_MENUS, REPORTS_MENU_LABELS, type ReportsMenu } from '../lib/urlState.ts';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../primitives/index.ts';
import { BrandMark } from './BrandMark.tsx';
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
        Slow
      </span>
    ),
    rule: 'Typical visit over 1.5 s',
  },
  {
    key: 'sometimes_slow',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="sometimes_slow" />
        Sometimes slow
      </span>
    ),
    rule: 'Typical visit is not slow, but at least one is',
  },
  {
    key: 'a_bit_slow',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="a_bit_slow" />A bit slow
      </span>
    ),
    rule: 'Typical visit 1.0 to 1.5 s',
  },
  {
    key: 'ok',
    mark: (
      <span className="flex items-center gap-1.5 text-ink">
        <StatusIcon status="ok" />
        OK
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
  themeMode: ReportsThemeMode;
  resolvedTheme: ResolvedReportsTheme;
  onCycleTheme: () => void;
  /** Kept visible in the shell whenever the background recorder is disabled until Sessions renders it. */
  recorder?: ReportsRecorderStatus | null;
  children: ReactNode;
}

/**
 * Shared standalone shell for `/reports`: responsive sidebar/top navigation, Live Profiler link at
 * every width (inside `<nav aria-label="Reports menu">`), theme toggle, legend, and main slot.
 */
export function ConsoleShell({
  menu,
  header,
  onSelectMenu,
  themeMode,
  resolvedTheme,
  onCycleTheme,
  recorder,
  children,
}: ConsoleShellProps) {
  const nextTheme = nextReportsThemeMode(themeMode);
  const themeAria =
    themeMode === 'system'
      ? `Color theme: System (currently ${resolvedTheme}). Switch to ${REPORTS_THEME_LABELS[nextTheme]}`
      : `Color theme: ${REPORTS_THEME_LABELS[themeMode]}. Switch to ${REPORTS_THEME_LABELS[nextTheme]}`;
  const isRecorderOff = recorder?.enabled === false;

  return (
    <div className="flex min-h-dvh flex-1 flex-col bg-canvas text-ink lg:flex-row">
      <a
        href="#reports-main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-panel focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-ink-strong focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>

      {/* Mobile grid keeps top-to-bottom visual hierarchy while preserving a single DOM instance per control. */}
      <aside className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:border-b max-lg:border-divider lg:sticky lg:top-0 lg:flex lg:h-dvh lg:w-[184px] lg:shrink-0 lg:flex-col lg:py-3 lg:pl-3">
        <div className="flex h-11 items-center gap-2 px-3 text-base font-semibold text-ink-strong max-lg:col-start-1 max-lg:row-start-1 lg:h-8 lg:px-2">
          <BrandMark />
          <span className="truncate">Lionscope</span>
        </div>

        <nav
          aria-label="Reports menu"
          className="flex items-stretch px-1 max-lg:col-span-2 max-lg:row-start-2 lg:mt-3 lg:flex-col lg:gap-0.5 lg:px-0"
        >
          {REPORTS_MENUS.map((id) => {
            const isCurrent = menu === id;
            return (
              <button
                key={id}
                type="button"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onSelectMenu(id)}
                className={`touch-target relative flex min-h-8 min-w-0 items-center gap-2.5 px-1 text-[13px] whitespace-nowrap max-lg:flex-1 max-lg:justify-center sm:px-2 sm:text-sm lg:rounded-[4px] ${
                  isCurrent
                    ? 'font-semibold text-ink-strong after:absolute after:bg-link max-lg:after:inset-x-1.5 max-lg:after:bottom-0 max-lg:after:h-0.5 lg:bg-wash lg:after:inset-y-1.5 lg:after:left-0 lg:after:w-[3px] lg:after:rounded-full'
                    : 'text-ink-muted hover:text-ink-strong lg:hover:bg-raised'
                }`}
              >
                <MenuIcon menu={id} />
                <span>{REPORTS_MENU_LABELS[id]}</span>
              </button>
            );
          })}

          <a
            href="/"
            title="Live Profiler"
            className="touch-target flex min-h-8 shrink-0 items-center justify-center gap-2 px-2 text-sm whitespace-nowrap text-ink-muted no-underline hover:text-ink-strong lg:mt-2 lg:justify-start lg:rounded-[4px] lg:hover:bg-raised"
          >
            <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
            <span className="max-md:sr-only">Live Profiler</span>
          </a>
        </nav>

        <dl className="mt-auto hidden space-y-2.5 px-2 pt-5 pb-2 text-xs lg:block">
          {(menu === 'compare' ? VERDICT_LEGEND : STATUS_LEGEND).map(({ key, mark, rule }) => (
            <div key={key}>
              <dt>{mark}</dt>
              <dd className="pl-[18px] leading-4 text-ink-muted">{rule}</dd>
            </div>
          ))}
        </dl>

        <div className="flex items-center gap-1 px-1 max-lg:col-start-2 max-lg:row-start-1 max-lg:justify-self-end lg:flex-col lg:items-stretch lg:gap-1 lg:border-t lg:border-divider lg:px-0 lg:pt-2">
          {isRecorderOff && (
            <Popover>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-slot="recorder-status"
                    className="touch-target inline-flex min-h-8 items-center gap-1.5 rounded-[4px] px-2 text-xs font-medium whitespace-nowrap text-mid-text hover:bg-raised"
                  />
                }
              >
                <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Recorder off</span>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-72 gap-2 p-3">
                <PopoverTitle className="font-semibold text-ink-strong">Recorder off</PopoverTitle>
                <p>
                  {recorder?.notice?.message ??
                    'Background recording is turned off. Enable the recorder in Live Profiler settings to capture new sessions.'}
                </p>
              </PopoverContent>
            </Popover>
          )}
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
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {header && (
          <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-2 sm:px-5 lg:min-h-14 lg:pt-0">
            {header}
          </header>
        )}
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
