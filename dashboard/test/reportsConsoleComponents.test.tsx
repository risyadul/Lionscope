import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  REPORT_STATUS_LABELS,
  SCREEN_COMPARISON_VERDICTS,
  analyzeRecordedSession,
  createTruncationMarker,
  formatMsPlain as protocolFormatMsPlain,
  type RecordedSessionHeader,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReportsSessionDetailResponse, ReportsSessionListItem } from '../src/reports/lib/api.ts';
import * as api from '../src/reports/lib/api.ts';
import { ReportsErrorBoundary } from '../src/reports/components/ReportsErrorBoundary.tsx';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  buttonVariants,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Input,
  ReportsCspProvider,
  Switch,
  TooltipProvider,
} from '../src/reports/primitives/index.ts';
import {
  BrandMark,
  CONSOLE_STATUS_LABELS,
  ConsoleShell,
  EmptyView,
  ErrorView,
  EvidenceLabel,
  HatchPattern,
  LoadingView,
  NoValue,
  Notice,
  RECORDER_OFF_HELP,
  RecorderOffNotice,
  SessionFacts,
  SessionHeader,
  SortHeader,
  StatusGlyph,
  StatusIcon,
  StatusLabel,
  VerdictLabel,
  formatMsPlain,
  moveBetweenRows,
  segmentFill,
  useSortedRows,
  useSvgId,
} from '../src/reports/console/index.ts';

function makeHeader(overrides: Partial<RecordedSessionHeader> = {}): RecordedSessionHeader {
  const startedAt = overrides.startedAt ?? 1_760_000_000_000;
  return {
    type: 'header',
    id: overrides.id ?? 'ses_alpha_01',
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt,
    endedAt: overrides.endedAt === undefined ? startedAt + 125_000 : overrides.endedAt,
    status: overrides.status ?? 'complete',
    title: overrides.title ?? 'Checkout trace',
    kept: overrides.kept ?? false,
    app: {
      packageName: 'com.example.shop',
      versionName: '2.4.0',
      versionCode: 240,
      debuggable: false,
      sdkVersion: '0.14.0',
      sdkOptions: {
        stallThresholdMs: 250,
        strictMode: false,
        inflateTracking: true,
        rxTracking: true,
        savedStateTracking: true,
      },
      ...overrides.app,
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: false,
      renderer: null,
      refreshRateHz: 120,
      cores: 8,
      ...overrides.device,
    },
    network: {
      type: 'wifi',
      mocksActive: false,
      ...overrides.network,
    },
    privacy: {
      storageRead: false,
      networkBodies: true,
      ...overrides.privacy,
    },
  };
}

function makeSessionItem(overrides: Partial<ReportsSessionListItem> = {}): ReportsSessionListItem {
  const header = overrides.header ?? makeHeader({ id: overrides.id, title: overrides.title });
  return {
    id: header.id,
    title: header.title,
    status: header.status,
    kept: header.kept,
    startedAt: header.startedAt,
    endedAt: header.endedAt,
    durationMs: header.endedAt !== null ? header.endedAt - header.startedAt : null,
    sizeBytes: 512 * 1024,
    active: header.status === 'recording',
    header,
    ...overrides,
  };
}

function makeDetail(session: ReportsSessionListItem, truncated = false): ReportsSessionDetailResponse {
  const fullSession: RecordedSessionV1 = {
    header: session.header,
    visits: [],
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: truncated ? [createTruncationMarker('max_visits', 5_000, { dropped: 3 })] : [],
  };
  return {
    session: {
      header: fullSession.header,
      visits: fullSession.visits,
      startups: fullSession.startups,
      buckets: fullSession.buckets,
      crashes: fullSession.crashes,
      anrs: fullSession.anrs,
      truncations: fullSession.truncations,
    },
    detailRefs: [],
    sizeBytes: session.sizeBytes,
    active: session.active,
    droppedTrailingLine: truncated,
    analysis: analyzeRecordedSession(fullSession),
  };
}

type SortCol = 'name' | 'ms';

function SortableTableHarness({ onSelect }: { onSelect: (id: string) => void }) {
  const { sort, setSort, sorted } = useSortedRows<{ id: string; name: string; ms: number | null }, SortCol>(
    [
      { id: 'b', name: 'Beta', ms: null },
      { id: 'a', name: 'Alpha', ms: 400 },
      { id: 'c', name: 'Gamma', ms: 1600 },
    ],
    { key: 'ms', isDescending: true },
    (row, key) => (key === 'name' ? row.name : row.ms),
  );
  return (
    <table>
      <thead>
        <tr>
          <SortHeader column="name" label="Screen" sort={sort} onSort={setSort} />
          <SortHeader column="ms" label="Typical" sort={sort} onSort={setSort} isNumeric />
        </tr>
      </thead>
      <tbody onKeyDown={(event) => moveBetweenRows(event, onSelect)}>
        {sorted.map((row) => (
          <tr key={row.id}>
            <td>
              <button type="button" data-row={row.id} onClick={() => onSelect(row.id)}>
                {row.name}
              </button>
            </td>
            <td>{row.ms ?? '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Reports redesigned shared console components and Base UI primitives', () => {
  it('renders BrandMark, Status variants (including sometimes_slow), VerdictLabel (including not_comparable), EvidenceLabel, NoValue, HatchPattern, and Notice', () => {
    const onDismiss = vi.fn();
    function HatchHarness() {
      const hatchId = useSvgId();
      return (
        <svg width="20" height="20">
          <defs>
            <HatchPattern id={hatchId} />
          </defs>
          <rect width="20" height="20" fill={segmentFill('unexplained', hatchId)} data-testid="hatch-rect" />
        </svg>
      );
    }

    render(
      <ReportsCspProvider>
        <TooltipProvider>
          <BrandMark />
          <svg width="16" height="16">
            <StatusGlyph status="sometimes_slow" cx={6} cy={6} />
          </svg>
          <StatusIcon status="ok" />
          <StatusLabel status="slow" isLoud />
          <StatusLabel status="sometimes_slow" />
          {SCREEN_COMPARISON_VERDICTS.map((verdict) => (
            <VerdictLabel key={verdict} verdict={verdict} isLoud={verdict === 'slower'} />
          ))}
          <EvidenceLabel level="MEASURED" />
          <EvidenceLabel level="SUSPECTED" />
          <NoValue />
          <HatchHarness />
          <Notice
            notice={{ isProblem: true, title: 'Failed to export', text: 'Server offline', takesFocus: true }}
            onDismiss={onDismiss}
          />
          <EmptyView action={<a href="/">Open Live Profiler</a>} />
          <LoadingView />
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    expect(screen.getByText('Slow').className).toContain('bg-slow-fill');
    expect(CONSOLE_STATUS_LABELS).toBe(REPORT_STATUS_LABELS);
    expect(formatMsPlain).toBe(protocolFormatMsPlain);
    expect(screen.getByText('Sometimes slow')).toBeTruthy();
    const notComparable = screen.getByText('Not comparable');
    expect(notComparable).toBeTruthy();
    expect(notComparable.querySelector('path')?.getAttribute('d')).toBe(
      'M1.5 4.25h9M1.5 7.75h9M3.5 10.5L8.5 1.5',
    );
    expect(screen.getByText('No real change')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Measured:/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Suspected:/ })).toBeTruthy();
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('hatch-rect').getAttribute('fill')).toMatch(/^url\(#svg-[A-Za-z0-9_-]+\)$/);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Failed to export');
    expect(document.activeElement).toBe(alert);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Loading the recorded session');
  });

  it('renders EmptyView, LoadingView, and ErrorView cleanly', () => {
    const onRetry = vi.fn();
    render(
      <>
        <EmptyView action={<a href="/">Open Live Profiler</a>} />
        <LoadingView />
        <ErrorView message="Store offline" onRetry={onRetry} />
      </>,
    );
    expect(screen.getByRole('heading', { name: 'No recorded sessions yet' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Loading the recorded session');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Store offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('sorts rows with missing values last and moves focus/selection on ArrowDown and ArrowUp', () => {
    const onSelect = vi.fn();
    render(<SortableTableHarness onSelect={onSelect} />);

    const rows = screen.getAllByRole('button').filter((el) => el.hasAttribute('data-row'));
    expect(rows.map((r) => r.textContent)).toEqual(['Gamma', 'Alpha', 'Beta']);

    rows[0]!.focus();
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' });
    expect(onSelect).toHaveBeenCalledWith('a');
    expect(document.activeElement).toBe(rows[1]);

    fireEvent.keyDown(rows[1]!, { key: 'ArrowUp' });
    expect(onSelect).toHaveBeenCalledWith('c');

    fireEvent.click(screen.getByRole('button', { name: 'Screen' }));
    const sortedByName = screen.getAllByRole('button').filter((el) => el.hasAttribute('data-row'));
    expect(sortedByName.map((r) => r.textContent)).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('renders SessionFacts, SessionPicker, RecordingStatus (including Recorder off), SessionInfo, and ExportMenu under strict CSP', async () => {
    const first = makeSessionItem({ id: 'ses_1', title: 'Alpha run' });
    const nullNet = makeSessionItem({
      id: 'ses_2',
      title: 'Beta run',
      status: 'recording',
      active: true,
      header: makeHeader({
        id: 'ses_2',
        title: 'Beta run',
        status: 'recording',
        endedAt: null,
        network: { type: null, mocksActive: false },
      }),
    });
    const detail = makeDetail(nullNet, true);

    const exportSpy = vi.spyOn(api, 'exportReportsSession').mockRejectedValueOnce(new Error('Disk full'));
    const onSelect = vi.fn();

    render(
      <ReportsCspProvider>
        <TooltipProvider>
          <SessionHeader
            session={nullNet}
            sessions={[first, nullNet]}
            detail={detail}
            recorder={{ enabled: false, recording: false, activeSessionId: null }}
            onSelect={onSelect}
          />
          <SessionFacts session={nullNet} detail={detail} />
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    // Null network must show "Not available yet" rather than guessing, and SDK options use R12 protocol time format.
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/stall >= 0\.25 s/)).toBeTruthy();
    expect(screen.getAllByText(/Pixel 8/).length).toBeGreaterThanOrEqual(2);

    // Recorder off + Recording + truncation visibility uses neutral ink and accurate CLI/env restart copy.
    const recBtn = screen.getByRole('button', { name: /Recording.*some details missing/i });
    expect(recBtn.querySelector('svg')?.getAttribute('class')).toContain('text-ink-muted');
    expect(recBtn.querySelector('svg')?.getAttribute('class')).not.toContain('text-slow-text');
    fireEvent.click(recBtn);
    expect(await screen.findByText('Recording and completeness')).toBeTruthy();
    expect(screen.getByText(RECORDER_OFF_HELP)).toBeTruthy();
    expect(screen.getByText(/--allow-session-recording/)).toBeTruthy();
    expect(screen.getByText(/LIONSCOPE_RECORD_SESSIONS=1/)).toBeTruthy();
    expect(screen.queryByText(/Live Profiler or Sessions/i)).toBeNull();
    expect(screen.getAllByText(/max_visits: 3 dropped/).length).toBeGreaterThanOrEqual(1);
    expect(document.head.querySelectorAll('style').length).toBe(0);
    fireEvent.click(recBtn);

    // Session info dialog opens with full SessionFacts inside strict CSP, then closes cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Session info' }));
    const infoDialog = await screen.findByRole('dialog');
    expect(infoDialog.className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(infoDialog.className).toContain('overflow-y-auto');
    expect(await screen.findByText(/Reports never store request headers or bodies/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Picker selects another session
    fireEvent.click(screen.getByRole('combobox', { name: 'Recorded session' }));
    const alphaOption = await screen.findByRole('option', { name: /Alpha run/ });
    fireEvent.pointerDown(alphaOption);
    fireEvent.click(alphaOption);
    expect(onSelect).toHaveBeenCalledWith('ses_1');

    // Export menu triggers error alert cleanly when export rejects, visible across widths
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    const downloadItem = await screen.findByRole('menuitem', { name: 'Download this session' });
    fireEvent.click(downloadItem);
    await waitFor(() => expect(exportSpy).toHaveBeenCalledWith('ses_2'));
    const exportAlert = await screen.findByRole('alert');
    expect(exportAlert.textContent).toContain('Disk full');
    expect(exportAlert.className).not.toContain('max-sm:hidden');
    expect(document.head.querySelectorAll('style').length).toBe(0);
  });

  it('clears export errors when switching sessions, shows visible copy fallback, and marks imported sessions', async () => {
    const first = makeSessionItem({ id: 'ses_1', title: 'Alpha run', imported: true });
    const second = makeSessionItem({ id: 'ses_2', title: 'Beta run', importedAt: 1_760_005_000_000 });
    vi.spyOn(api, 'exportReportsSession').mockRejectedValueOnce(new Error('Disk full'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValueOnce(new Error('Denied')) },
    });

    const { rerender } = render(
      <ReportsCspProvider>
        <TooltipProvider>
          <SessionHeader session={first} sessions={[first, second]} onSelect={() => undefined} />
          <SessionFacts session={first} />
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    expect(screen.getByText('Imported')).toBeTruthy();
    expect(screen.getByText('Yes')).toBeTruthy();

    fireEvent.click(screen.getByRole('combobox', { name: 'Recorded session' }));
    expect(await screen.findByRole('option', { name: /Alpha run[\s\S]*Imported copy/ })).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Beta run[\s\S]*Imported copy/ })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy link to this view' }));
    const copyStatus = await screen.findByRole('status');
    expect(copyStatus.textContent).toBe('Copy the address bar instead');
    expect(copyStatus.className).not.toContain('max-sm:hidden');

    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Download this session' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Disk full');

    rerender(
      <ReportsCspProvider>
        <TooltipProvider>
          <SessionHeader session={second} sessions={[first, second]} onSelect={() => undefined} />
          <SessionFacts session={second} imported="Dec 11, 2026" />
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByText('Dec 11, 2026')).toBeTruthy();

    rerender(
      <ReportsCspProvider>
        <TooltipProvider>
          <SessionHeader session={first} sessions={[first, second]} onSelect={() => undefined} />
          <SessionFacts session={first} />
        </TooltipProvider>
      </ReportsCspProvider>,
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('uses valid hover tokens and 44px touch classes on Button variants and omits Recorder off when page places it', async () => {
    const secondaryClasses = buttonVariants({ variant: 'secondary' });
    expect(secondaryClasses).toContain('touch-target');
    expect(secondaryClasses).toContain('hover:bg-hover');
    expect(secondaryClasses).not.toContain('var(--secondary)');
    expect(secondaryClasses).not.toContain('var(--foreground)');
    expect(buttonVariants({ size: 'icon-sm' })).toContain('touch-target-icon');

    const recorderOff = { enabled: false, recording: false, activeSessionId: null };
    render(
      <ReportsCspProvider>
        <TooltipProvider>
          <RecorderOffNotice recorder={recorderOff} />
          <ConsoleShell
            menu="sessions"
            header={null}
            showRecorderOff={false}
            onSelectMenu={() => undefined}
            themeMode="system"
            resolvedTheme="dark"
            onCycleTheme={() => undefined}
            recorder={recorderOff}
          >
            <div>Body</div>
          </ConsoleShell>
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    const recorderButtons = screen.getAllByRole('button', { name: 'Recorder off' });
    expect(recorderButtons).toHaveLength(1);
    expect(recorderButtons[0]!.className).toContain('text-ink-muted');
    expect(recorderButtons[0]!.className).not.toContain('text-mid-text');
    fireEvent.click(recorderButtons[0]!);
    expect(await screen.findByText(/--allow-session-recording/)).toBeTruthy();
    expect(screen.queryByText(/Live Profiler settings/i)).toBeNull();
  });

  it('keeps Live Profiler inside nav, switches Compare legend, keeps Recorder off visible, and renders form primitives safely', async () => {
    const onSelectMenu = vi.fn();
    const onCycleTheme = vi.fn();

    render(
      <ReportsCspProvider>
        <TooltipProvider>
          <ConsoleShell
            menu="compare"
            header={null}
            onSelectMenu={onSelectMenu}
            themeMode="system"
            resolvedTheme="dark"
            onCycleTheme={onCycleTheme}
            recorder={{ enabled: false, recording: false, activeSessionId: null }}
          >
            <Input aria-label="Search screens" defaultValue="Home" />
            <Switch aria-label="Keep session" />
            <Collapsible>
              <CollapsibleTrigger render={<Button type="button">Toggle group</Button>} />
              <CollapsibleContent>Hidden row details</CollapsibleContent>
            </Collapsible>
            <AlertDialog>
              <AlertDialogTrigger render={<Button type="button">Delete</Button>} />
              <AlertDialogContent>
                <AlertDialogTitle>Delete session?</AlertDialogTitle>
                <AlertDialogDescription>Removes it from this Mac.</AlertDialogDescription>
                <AlertDialogClose render={<Button type="button">Cancel</Button>} />
              </AlertDialogContent>
            </AlertDialog>
          </ConsoleShell>
        </TooltipProvider>
      </ReportsCspProvider>,
    );

    const nav = screen.getByRole('navigation', { name: 'Reports menu' });
    const profiler = nav.querySelector('a[href="/"]');
    expect(profiler?.textContent).toContain('Live Profiler');
    expect(profiler?.querySelector('span')?.className ?? '').not.toContain('sr-only');
    expect(document.querySelector('aside')?.className).toContain('reports-nav');
    expect(screen.getByRole('button', { name: 'Compare' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('Recorder off')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reading the report' }));
    expect(await screen.findByText('Slower')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reading the report' }));

    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    expect(onSelectMenu).toHaveBeenCalledWith('overview');
    fireEvent.click(screen.getByRole('button', { name: /Color theme:/ }));
    expect(onCycleTheme).toHaveBeenCalledTimes(1);

    // Input phone font class & touch-target
    const input = screen.getByRole('textbox', { name: 'Search screens' });
    expect(input.className).toContain('text-[1rem]');
    expect(input.className).toContain('touch-target');

    const switchEl = screen.getByRole('switch', { name: 'Keep session' });
    expect(switchEl.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(switchEl);
    expect(switchEl.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Toggle group' }));
    expect(await screen.findByText('Hidden row details')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const alertDialog = await screen.findByRole('alertdialog');
    expect(alertDialog.className).toContain('max-h-[calc(100dvh-2rem)]');
    expect(alertDialog.className).toContain('overflow-y-auto');
    expect(document.head.querySelectorAll('style').length).toBe(0);
  });

  it('ReportsErrorBoundary renders Console crash fallback and recovers on Try again', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;
    function Bomb() {
      if (shouldThrow) throw new Error('Synthetic console boom');
      return <p>Recovered reports view</p>;
    }

    render(
      <ReportsErrorBoundary>
        <Bomb />
      </ReportsErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Something went wrong while rendering Reports');
    expect(alert.textContent).toContain('Synthetic console boom');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Recovered reports view')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    errorSpy.mockRestore();
  });
});
