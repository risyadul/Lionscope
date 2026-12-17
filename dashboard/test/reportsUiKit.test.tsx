import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BarGauge,
  DataTable,
  Disclosure,
  EvidenceChip,
  Panel,
  ReportsCspProvider,
  ReportsPopover,
  ReportsSelect,
  ReportsTabs,
  ReportsTooltip,
  ReportsTooltipProvider,
  Sparkline,
  StatTile,
  StatusChip,
  ThresholdBand,
  ThresholdLegend,
  TimeRangePicker,
  VariableBar,
  Waterfall,
  formatWaterfallSecondsValue,
  createReportsColumnHelper,
  type TimeRangePreset,
} from '../src/reports/ui/index.ts';

afterEach(() => {
  cleanup();
});

interface SampleScreenRow {
  id: string;
  name: string;
  medianMs: number;
  visits: number;
}

const sampleHelper = createReportsColumnHelper<SampleScreenRow>();

describe('Reports UI kit and Base UI CSP primitives', () => {
  it('renders Base UI Tabs, Disclosure, Select, Popover, and Tooltip inside ReportsCspProvider without style elements', () => {
    function BaseUiHarness() {
      const [tab, setTab] = useState('one');
      const [open, setOpen] = useState(false);
      const [choice, setChoice] = useState('opt-a');

      return (
        <ReportsCspProvider>
          <ReportsTooltipProvider delay={0}>
            <ReportsTabs
              value={tab}
              onValueChange={setTab}
              ariaLabel="Sample tabs"
              items={[
                { value: 'one', label: 'First tab', content: <p>First tab body</p> },
                { value: 'two', label: 'Second tab', content: <p>Second tab body</p> },
              ]}
            />
            <Disclosure
              label="Show details"
              openLabel="Hide details"
              subtitle="span table"
              open={open}
              onOpenChange={setOpen}
            >
              <p>Expanded details panel</p>
            </Disclosure>
            <ReportsSelect
              value={choice}
              onValueChange={setChoice}
              ariaLabel="Sample selector"
              options={[
                { value: 'opt-a', label: 'Option A' },
                { value: 'opt-b', label: 'Option B' },
              ]}
            />
            <ReportsPopover trigger={<button type="button">Open popover</button>} title="Popover heading">
              <p>Popover body copy</p>
            </ReportsPopover>
            <ReportsTooltip content="Helpful tooltip">
              <button type="button">Hover target</button>
            </ReportsTooltip>
          </ReportsTooltipProvider>
        </ReportsCspProvider>
      );
    }

    render(<BaseUiHarness />);
    expect(screen.getByText('First tab body')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Second tab' }));
    expect(screen.getByText('Second tab body')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Show details/ }));
    expect(screen.getByText('Expanded details panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open popover' }));
    expect(screen.getByText('Popover heading')).toBeTruthy();

    fireEvent.click(screen.getByRole('combobox', { name: 'Sample selector' }));
    const optionB = screen.getByRole('option', { name: 'Option B' });
    expect(optionB).toBeTruthy();
    fireEvent.pointerDown(optionB);
    fireEvent.click(optionB);
    expect(screen.getByRole('combobox', { name: 'Sample selector' }).textContent).toContain('Option B');

    expect(document.querySelectorAll('style')).toHaveLength(0);
  });

  it('toggles Disclosure label with openLabel even when uncontrolled', () => {
    render(
      <ReportsCspProvider>
        <Disclosure label="Show details" openLabel="Hide details" subtitle="store metrics">
          <p>Uncontrolled details body</p>
        </Disclosure>
      </ReportsCspProvider>,
    );

    const trigger = screen.getByRole('button', { name: /Show details/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(screen.getByText('Uncontrolled details body')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Hide details/ }).getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: /Hide details/ }));
    expect(screen.getByRole('button', { name: /Show details/ }).getAttribute('aria-expanded')).toBe('false');
  });

  it('renders Panel with default and suspected variants', () => {
    const { container } = render(
      <>
        <Panel title="Main panel" meta="median" actions={<button type="button">Action</button>}>
          <p>Panel content</p>
        </Panel>
        <Panel title="Suspected panel" variant="suspected">
          <p>Correlation note</p>
        </Panel>
      </>,
    );

    expect(screen.getByRole('heading', { name: 'Main panel' })).toBeTruthy();
    expect(screen.getByText('Panel content')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Action' })).toBeTruthy();
    expect(container.querySelector('.r-panel--suspected')).toBeTruthy();
  });

  it('renders EvidenceChip, StatusChip, ThresholdBand, and ThresholdLegend', () => {
    const { container } = render(
      <ReportsCspProvider>
        <ReportsTooltipProvider>
          <EvidenceChip level="MEASURED" note="recorded directly" />
          <EvidenceChip level="SUSPECTED" label="SUSPECTED · NOT PROVEN" />
          <StatusChip tone="ok" />
          <StatusChip tone="a_bit_slow" />
          <StatusChip tone="sometimes_slow" />
          <StatusChip tone="slow" />
          <StatusChip tone="good" />
          <StatusChip tone="unavailable" />
          <ThresholdBand maxMs={3000} />
          <ThresholdLegend />
        </ReportsTooltipProvider>
      </ReportsCspProvider>,
    );

    expect(screen.getByText('MEASURED')).toBeTruthy();
    expect(screen.getByText('SUSPECTED · NOT PROVEN')).toBeTruthy();
    expect(screen.getByText('Sometimes slow')).toBeTruthy();
    expect(screen.getByText('Comparable')).toBeTruthy();
    expect(screen.getByText('Not available yet')).toBeTruthy();
    expect(container.querySelectorAll('line.r-threshold-line-mid')).toHaveLength(1);
    expect(container.querySelectorAll('line.r-threshold-line-slow')).toHaveLength(1);
    expect(screen.getByText('Status thresholds')).toBeTruthy();
    expect(screen.getByText('< 1.0 s')).toBeTruthy();
  });

  it('renders Sparkline and StatTile including unavailable fallback', () => {
    const { container } = render(
      <>
        <Sparkline
          ariaLabel="Visit history"
          max={2000}
          bars={[
            { value: 800, tone: 'ok' },
            { value: 1200, tone: 'a_bit_slow' },
            { value: 1800, tone: 'slow' },
          ]}
        />
        <StatTile
          title="Median open time"
          value="1.2"
          unit="s"
          tone="a_bit_slow"
          subtitle="of 4 visits"
          sparkline={[
            { value: 900, tone: 'ok' },
            { value: 1200, tone: 'a_bit_slow' },
          ]}
          sparklineMax={2000}
        />
        <StatTile title="Startup TTID" value={null} subtitle="No startup measured" />
      </>,
    );

    expect(screen.getByRole('img', { name: 'Visit history' })).toBeTruthy();
    expect(container.querySelectorAll('.r-spark-bar--mid').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('1.2')).toBeTruthy();
    expect(screen.getByText('Not available yet')).toBeTruthy();
  });

  it('renders BarGauge items, invokes onSelect, and renders empty message when empty', () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(
      <BarGauge
        ariaLabel="Screens gauge"
        max={2500}
        items={[
          {
            id: 'alpha',
            label: 'Alpha screen',
            value: 1200,
            valueText: '1.20 s',
            status: 'a_bit_slow',
            onSelect,
          },
          { id: 'beta', label: 'Beta screen', value: 700, valueText: '0.70 s', status: 'ok' },
          {
            id: 'gamma',
            label: 'Gamma screen',
            value: 1300,
            valueText: '1.30 s',
            status: 'sometimes_slow',
          },
        ]}
      />,
    );

    expect(container.querySelector('.r-gauge-fill--mid')).toBeTruthy();
    expect(container.querySelector('.r-gauge-val--mid')).toBeTruthy();
    expect(container.querySelector('.r-gauge-fill--slow')).toBeTruthy();
    expect(container.querySelector('.r-gauge-val--slow')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Alpha screen/ }));
    expect(onSelect).toHaveBeenCalledTimes(1);

    rerender(<BarGauge items={[]} emptyMessage="No screens measured." />);
    expect(screen.getByText('No screens measured.')).toBeTruthy();
  });

  it('renders Waterfall waiting-path, hot, and parallel hatched segments with summary', () => {
    const { container } = render(
      <Waterfall
        ariaLabel="Step timeline"
        totalMs={1800}
        summary="Waiting path: 0.20 + 1.10 + 0.50 = 1.80 s"
        summaryNote="· 0.40 s running at the same time not added"
        segments={[
          { id: 's1', label: 'Screen setup', startMs: 0, durationMs: 200 },
          { id: 's2', label: 'Server request', startMs: 200, durationMs: 1100, hot: true },
          {
            id: 's3',
            label: 'Background cache sync',
            note: 'at the same time, off waiting path',
            startMs: 250,
            durationMs: 400,
            parallel: true,
          },
          { id: 's4', label: 'Draw content', startMs: 1300, durationMs: 500 },
        ]}
      />,
    );

    expect(screen.getByRole('figure', { name: 'Step timeline' })).toBeTruthy();
    expect(container.querySelector('.r-wf-body')?.getAttribute('role')).toBeNull();
    const listItems = screen.getAllByRole('listitem');
    expect(listItems).toHaveLength(4);
    expect(listItems[1]?.textContent).toContain('longest step on the waiting path');
    expect(listItems[2]?.textContent).toContain('runs at the same time');
    expect(container.querySelector('.r-wf-bar-hot')).toBeTruthy();
    expect(container.querySelectorAll('.r-wf-bar-wait')).toHaveLength(2);
    expect(container.querySelector('pattern')).toBeTruthy();
    for (const svg of container.querySelectorAll('.r-wf-svg')) {
      expect(svg.getAttribute('viewBox')).toBeNull();
      expect(svg.getAttribute('preserveAspectRatio')).toBeNull();
      const barRect = svg.querySelector('rect[width$="%"]');
      expect(barRect).toBeTruthy();
    }
    expect(screen.getByText('0.90 s')).toBeTruthy();
    expect(screen.getByText('1.80 s')).toBeTruthy();
    expect(screen.getByText('Waiting path: 0.20 + 1.10 + 0.50 = 1.80 s')).toBeTruthy();
  });

  it('formats Waterfall rows and ruler with one 10 ms rounding rule and omits starts in aggregate mode', () => {
    expect(formatWaterfallSecondsValue(565)).toBe('0.57');
    expect(formatWaterfallSecondsValue(1_353.33)).toBe('1.35');
    render(
      <Waterfall
        ariaLabel="Average per visit"
        totalMs={565}
        timing="aggregate"
        segments={[
          { id: 'db', label: 'Database queries', startMs: 0, durationMs: 565, hot: true },
          { id: 'img', label: 'Image loading', startMs: 0, durationMs: 245, parallel: true },
        ]}
      />,
    );
    expect(screen.getAllByText('0.57 s')).toHaveLength(2);
    expect(screen.getByText('0.28 s')).toBeTruthy();
    expect(screen.getByText('0.25 s')).toBeTruthy();
    const items = screen.getAllByRole('listitem');
    expect(items[0]?.textContent).toContain('longest step on the waiting path');
    expect(items[1]?.textContent).toContain('off the waiting path, not added to the waiting path');
    for (const item of items) expect(item.textContent).not.toContain('starts at');
    expect(screen.getByText('off the waiting path')).toBeTruthy();
  });

  it('supports sorting, filtering, and row selection in DataTable', () => {
    const onSelect = vi.fn();
    const columns = sampleHelper.columns([
      sampleHelper.accessor('name', { header: 'Screen' }),
      sampleHelper.accessor('medianMs', {
        header: 'Median (ms)',
        meta: { align: 'right', numeric: true },
      }),
      sampleHelper.accessor('visits', {
        header: 'Visits',
        meta: { align: 'right', numeric: true },
      }),
    ]);

    const rows: SampleScreenRow[] = [
      { id: 'home', name: 'Home screen', medianMs: 450, visits: 8 },
      { id: 'checkout', name: 'Checkout screen', medianMs: 1750, visits: 3 },
      { id: 'orders', name: 'Orders list', medianMs: 1120, visits: 5 },
    ];

    const { rerender } = render(
      <DataTable
        data={rows}
        columns={columns}
        getRowId={(r) => r.id}
        initialSorting={[{ id: 'medianMs', desc: true }]}
        selectedRowId="checkout"
        onRowSelect={onSelect}
        filterPlaceholder="Filter screens"
        filterFn={(row, q) => row.name.toLowerCase().includes(q)}
        ariaLabel="Sample screens table"
      />,
    );

    const renderedBodyRows = () =>
      screen
        .getAllByRole('row')
        .slice(1)
        .map((tr) => tr.textContent ?? '');
    expect(renderedBodyRows()[0]).toContain('Checkout screen');

    expect(screen.getByRole('columnheader', { name: 'Screen' }).getAttribute('aria-sort')).toBe('none');
    expect(screen.getByRole('columnheader', { name: 'Median (ms)' }).getAttribute('aria-sort')).toBe(
      'descending',
    );
    expect(screen.getByRole('columnheader', { name: 'Visits' }).getAttribute('aria-sort')).toBe('none');

    fireEvent.click(screen.getByRole('button', { name: /Median \(ms\)/ }));
    expect(renderedBodyRows()[0]).toContain('Home screen');
    expect(screen.getByRole('columnheader', { name: 'Median (ms)' }).getAttribute('aria-sort')).toBe(
      'ascending',
    );
    expect(screen.getByRole('columnheader', { name: 'Screen' }).getAttribute('aria-sort')).toBe('none');

    fireEvent.click(screen.getByRole('button', { name: /Screen/ }));
    expect(screen.getByRole('columnheader', { name: 'Screen' }).getAttribute('aria-sort')).toBe('ascending');
    expect(screen.getByRole('columnheader', { name: 'Median (ms)' }).getAttribute('aria-sort')).toBe('none');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter screens' }), {
      target: { value: 'no-such-screen' },
    });
    expect(screen.getByText('No rows match the current filter.')).toBeTruthy();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter screens' }), {
      target: { value: 'orders' },
    });
    expect(renderedBodyRows()).toHaveLength(1);
    expect(renderedBodyRows()[0]).toContain('Orders list');

    fireEvent.click(screen.getByRole('button', { name: 'Orders list' }));
    expect(onSelect).toHaveBeenCalledWith(rows[2]);

    rerender(<DataTable data={[]} columns={columns} ariaLabel="Sample screens table" />);
    expect(screen.getByText('No rows available.')).toBeTruthy();
  });

  it('renders VariableBar and displays Not available yet for null values', () => {
    render(
      <VariableBar
        items={[
          { key: 'app', label: 'App', value: 'com.example.shop' },
          { key: 'network', label: 'Network', value: null },
        ]}
      />,
    );

    expect(screen.getByText('com.example.shop')).toBeTruthy();
    expect(screen.getByText('Not available yet')).toBeTruthy();
  });

  it('opens TimeRangePicker, enforces duration gating, and allows selecting presets', () => {
    function PickerHarness({ durationMs }: { durationMs: number | null }) {
      const [preset, setPreset] = useState<TimeRangePreset>('whole');
      return (
        <ReportsCspProvider>
          <TimeRangePicker value={preset} onChange={setPreset} durationMs={durationMs} />
        </ReportsCspProvider>
      );
    }

    const { rerender } = render(<PickerHarness durationMs={180_000} />);
    fireEvent.click(screen.getByRole('button', { name: /Time range: Whole session · 3 min/ }));
    expect((screen.getByRole('button', { name: /First 5 min/ }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<PickerHarness durationMs={900_000} />);
    fireEvent.click(screen.getByRole('button', { name: /First 5 min/ }));
    expect(screen.getByRole('button', { name: /Time range: First 5 min/ })).toBeTruthy();
  });
});
