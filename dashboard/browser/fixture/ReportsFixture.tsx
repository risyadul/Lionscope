import { useEffect, useState } from 'react';
import '../../src/reports/styles/tokens.css';
import '../../src/reports/styles/base.css';
import '../../src/reports/styles/tailwind.css';
import './reportsFixture.css';
import { ReportsApp } from '../../src/reports/ReportsApp.tsx';
import { EvidenceLabel } from '../../src/reports/console/index.ts';
import { initReportsTheme, useReportsTheme } from '../../src/reports/lib/theme.ts';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Input,
} from '../../src/reports/primitives/index.ts';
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
  StatTile,
  StatusChip,
  ThresholdBand,
  ThresholdLegend,
  TimeRangePicker,
  VariableBar,
  Waterfall,
  createReportsColumnHelper,
  type TimeRangePreset,
  type WaterfallSegment,
} from '../../src/reports/ui/index.ts';

interface FixtureScreenRow {
  id: string;
  screen: string;
  medianMs: number;
  slowestMs: number;
  visits: number;
  status: 'ok' | 'a_bit_slow' | 'slow';
  biggestCost: string;
}

const columnHelper = createReportsColumnHelper<FixtureScreenRow>();

const SAMPLE_ROWS: readonly FixtureScreenRow[] = [
  {
    id: 'checkout',
    screen: 'Checkout summary screen',
    medianMs: 1840,
    slowestMs: 2150,
    visits: 4,
    status: 'slow',
    biggestCost: 'Waiting for tax calculation API, 1.05 s',
  },
  {
    id: 'catalog',
    screen: 'Catalog search results',
    medianMs: 1240,
    slowestMs: 1410,
    visits: 6,
    status: 'a_bit_slow',
    biggestCost: 'Decoding list thumbnails, 0.48 s',
  },
  {
    id: 'inbox',
    screen: 'Account messages inbox',
    medianMs: 680,
    slowestMs: 820,
    visits: 9,
    status: 'ok',
    biggestCost: 'Building message row layout, 0.29 s',
  },
];

const SAMPLE_WATERFALL: readonly WaterfallSegment[] = [
  { id: 'init', label: 'Screen setup', startMs: 0, durationMs: 140 },
  { id: 'api', label: 'Waiting for tax calculation API endpoint', startMs: 140, durationMs: 1050, hot: true },
  {
    id: 'cache',
    label: 'Syncing saved preferences from disk',
    note: 'at the same time, off waiting path',
    startMs: 180,
    durationMs: 360,
    parallel: true,
  },
  { id: 'layout', label: 'Building screen hierarchy', startMs: 1190, durationMs: 380 },
  { id: 'draw', label: 'Drawing first complete frame', startMs: 1570, durationMs: 270 },
];

function ensureColorSchemeMeta() {
  if (document.querySelector('meta[name="color-scheme"]')) return;
  const meta = document.createElement('meta');
  meta.name = 'color-scheme';
  meta.content = 'light dark';
  document.head.appendChild(meta);
}

function ReportsKitFixture() {
  const { mode, cycleTheme } = useReportsTheme();
  const [selectedRow, setSelectedRow] = useState('checkout');
  const [tab, setTab] = useState('summary');
  const [disclosureOpen, setDisclosureOpen] = useState(false);
  const [selectVal, setSelectVal] = useState('run-latest');
  const [timeRange, setTimeRange] = useState<TimeRangePreset>('whole');

  const columns = columnHelper.columns([
    columnHelper.accessor('screen', { header: 'Screen or action' }),
    columnHelper.accessor('medianMs', {
      header: 'Median',
      meta: { align: 'right', numeric: true },
      cell: (info) => `${(info.getValue() / 1000).toFixed(2)} s`,
    }),
    columnHelper.accessor('slowestMs', {
      header: 'Slowest',
      meta: { align: 'right', numeric: true },
      cell: (info) => `${(info.getValue() / 1000).toFixed(2)} s`,
    }),
    columnHelper.accessor('visits', {
      header: 'Visits',
      meta: { align: 'right', numeric: true },
      cell: (info) => `${info.getValue()}x`,
    }),
    columnHelper.accessor('status', {
      header: 'Status',
      cell: (info) => <StatusChip tone={info.getValue()} />,
    }),
    columnHelper.accessor('biggestCost', { header: 'Biggest time cost' }),
  ]);

  return (
    <ReportsCspProvider>
      <ReportsTooltipProvider delay={0}>
        <main className="r-kit-page">
          <div className="r-kit-header">
            <h1 className="r-kit-title">Reports UI kit fixture</h1>
            <button type="button" className="r-ctl" onClick={cycleTheme}>
              Theme: {mode}
            </button>
          </div>

          <VariableBar
            items={[
              { key: 'app', label: 'App', value: 'com.example.notes' },
              { key: 'build', label: 'Build', value: '1.4.0 (debug)' },
              { key: 'device', label: 'Device', value: 'Pixel 8 · emulator · API 35' },
              { key: 'network', label: 'Network', value: null },
            ]}
          />

          <div className="r-kit-stats">
            <StatTile
              title="Slowest screen"
              value="1.84"
              unit="s"
              tone="slow"
              subtitle="median of 4 visits"
              sparkline={[
                { value: 1620, tone: 'slow' },
                { value: 1840, tone: 'slow' },
                { value: 2150, tone: 'slow' },
              ]}
              sparklineMax={2500}
            />
            <StatTile
              title="Moderate screen"
              value="1.24"
              unit="s"
              tone="a_bit_slow"
              subtitle="median of 6 visits"
              sparkline={[
                { value: 980, tone: 'ok' },
                { value: 1240, tone: 'a_bit_slow' },
                { value: 1410, tone: 'a_bit_slow' },
              ]}
              sparklineMax={2500}
            />
            <StatTile title="Cold startup" value={null} subtitle="No launch captured" />
          </div>

          <Panel title="Threshold bands, chips, and controls">
            <div className="r-kit-row">
              <EvidenceChip level="MEASURED" note="causal spans" />
              <EvidenceChip level="SUSPECTED" label="SUSPECTED · NOT PROVEN" />
              <StatusChip tone="ok" />
              <StatusChip tone="a_bit_slow" />
              <StatusChip tone="slow" />
              <StatusChip tone="good" />
            </div>
            <div className="r-kit-band-frame">
              <ThresholdBand maxMs={2500} />
            </div>
            <div className="r-kit-controls">
              <ReportsSelect
                value={selectVal}
                onValueChange={setSelectVal}
                ariaLabel="Fixture run"
                options={[
                  { value: 'run-latest', label: 'Run #2 · 1.4.0' },
                  { value: 'run-prev', label: 'Run #1 · 1.3.0' },
                ]}
              />
              <TimeRangePicker value={timeRange} onChange={setTimeRange} durationMs={720_000} />
              <ReportsPopover
                trigger={
                  <button type="button" className="r-ctl">
                    Open info
                  </button>
                }
                title="Metric guide"
              >
                <ThresholdLegend />
              </ReportsPopover>
              <ReportsTooltip content="Synthetic tooltip preview">
                <button type="button" className="r-ctl">
                  Tooltip trigger
                </button>
              </ReportsTooltip>
              <Input
                aria-label="Filter screens (kit)"
                placeholder="Search screens…"
                className="r-kit-input"
              />
              <Button type="button" variant="default">
                Primary action
              </Button>
              <Button type="button" variant="secondary">
                Secondary action
              </Button>
              <Button type="button" size="sm">
                Compact action
              </Button>
              <EvidenceLabel level="MEASURED" />
              <AlertDialog>
                <AlertDialogTrigger render={<Button type="button" variant="outline" />}>
                  Open tall alert
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogTitle>Confirm removing older sessions</AlertDialogTitle>
                  <AlertDialogDescription>
                    Synthetic long confirmation text to verify viewport clamping and internal scroll on 320 px
                    screens.
                  </AlertDialogDescription>
                  <div className="r-kit-alert-copy">
                    {Array.from({ length: 12 }, (_, idx) => (
                      <p key={idx}>
                        Synthetic detail paragraph {idx + 1}: deleting this copy frees storage without
                        touching active recordings.
                      </p>
                    ))}
                  </div>
                  <AlertDialogClose render={<Button type="button" variant="secondary" />}>
                    Done reading
                  </AlertDialogClose>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </Panel>

          <Panel title="Screens gauge" meta="median" padding="none">
            <BarGauge
              ariaLabel="Fixture screen latencies"
              max={2500}
              items={SAMPLE_ROWS.map((r) => ({
                id: r.id,
                label: r.screen,
                value: r.medianMs,
                valueText: `${(r.medianMs / 1000).toFixed(2)} s`,
                status: r.status,
                onSelect: () => setSelectedRow(r.id),
              }))}
            />
          </Panel>

          <Panel title="Screens table" padding="none">
            <DataTable
              data={SAMPLE_ROWS}
              columns={columns}
              getRowId={(r) => r.id}
              selectedRowId={selectedRow}
              onRowSelect={(r) => setSelectedRow(r.id)}
              filterPlaceholder="Filter fixture screens"
              filterFn={(r, q) => r.screen.toLowerCase().includes(q)}
              ariaLabel="Fixture screens table"
            />
          </Panel>

          <Panel title="Where the time went" padding="compact">
            <Waterfall
              ariaLabel="Fixture waiting path waterfall"
              totalMs={1840}
              segments={SAMPLE_WATERFALL}
              summary="Waiting path: 0.14 + 1.05 + 0.38 + 0.27 = 1.84 s"
              summaryNote="· 0.36 s running at the same time not added"
            />
          </Panel>

          <ReportsTabs
            value={tab}
            onValueChange={setTab}
            ariaLabel="Detail views"
            items={[
              { value: 'summary', label: 'Summary', content: <p>Tab summary panel.</p> },
              { value: 'spans', label: 'Spans', content: <p>Tab spans panel.</p> },
            ]}
          />

          <Disclosure
            label="Show details"
            openLabel="Hide details"
            subtitle="raw measurements"
            open={disclosureOpen}
            onOpenChange={setDisclosureOpen}
          >
            <p>Technical disclosure content.</p>
          </Disclosure>
        </main>
      </ReportsTooltipProvider>
    </ReportsCspProvider>
  );
}

export function ReportsFixture({ mode }: { mode: 'reports' | 'reports-kit' }) {
  useEffect(() => {
    ensureColorSchemeMeta();
    initReportsTheme();
  }, []);

  return mode === 'reports-kit' ? <ReportsKitFixture /> : <ReportsApp />;
}

export default ReportsFixture;
