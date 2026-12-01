import type { AppStartupRun, InflateSample, StallSample } from '@lionscope/protocol/wire';
import { StartupPanel } from '../../src/components/startup/StartupPanel.tsx';

const BASE_TS = 1_800_000_000_000;

// Stored single-source rows; cold ADB (id 1) and cold SDK (id 2) share (pid=4100, processStartTicks=92000)
// and link 1:1 at read time into one "SDK + ADB" entry.
const RUNS: AppStartupRun[] = [
  {
    id: 1,
    ts: BASE_TS,
    displayedTs: BASE_TS + 520,
    fullyDrawnTs: BASE_TS + 1180,
    pid: 4100,
    processStartTicks: 92_000,
    type: 'cold',
    classificationSource: 'am_start',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 520,
    ttfdMs: 1180,
    amStart: { launchState: 'cold', thisTimeMs: 520, totalTimeMs: 520, waitTimeMs: 545 },
    displayedMs: 520,
    displayedTotalMs: null,
    fullyDrawnLogMs: 1180,
    source: 'adb',
    phases: [],
    milestones: [],
  },
  {
    id: 2,
    ts: BASE_TS + 15,
    displayedTs: BASE_TS + 520,
    fullyDrawnTs: BASE_TS + 1180,
    pid: 4100,
    processStartTicks: 92_000,
    type: 'cold',
    classificationSource: 'application_start_info',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 505,
    ttfdMs: 1165,
    amStart: null,
    displayedMs: null,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'sdk',
    phases: [
      { kind: 'process_init', startMs: 0, durationMs: 85 },
      { kind: 'content_providers', startMs: 85, durationMs: 65 },
      { kind: 'application_on_create', startMs: 150, durationMs: 120 },
      { kind: 'activity_launch', startMs: 270, durationMs: 30 },
      { kind: 'activity_on_create', startMs: 300, durationMs: 135 },
      { kind: 'first_frame', startMs: 435, durationMs: 70 },
      { kind: 'to_fully_drawn', startMs: 505, durationMs: 660 },
    ],
    milestones: [
      { name: 'process_start', offsetMs: 0 },
      { name: 'di_ready', offsetMs: 185 },
      { name: 'first_frame', offsetMs: 505 },
      { name: 'fully_drawn', offsetMs: 1165 },
    ],
  },
  {
    id: 3,
    ts: BASE_TS + 15_000,
    displayedTs: BASE_TS + 15_210,
    fullyDrawnTs: null,
    pid: 4100,
    processStartTicks: 92_000,
    type: 'warm',
    classificationSource: 'am_start',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 210,
    ttfdMs: null,
    amStart: { launchState: 'warm', thisTimeMs: 210, totalTimeMs: 210, waitTimeMs: 225 },
    displayedMs: 210,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'adb',
    phases: [],
    milestones: [],
  },
  {
    id: 4,
    ts: BASE_TS + 30_000,
    displayedTs: BASE_TS + 30_062,
    fullyDrawnTs: null,
    pid: 4100,
    processStartTicks: 92_000,
    type: 'hot',
    classificationSource: 'sdk_lifecycle',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 62,
    ttfdMs: null,
    amStart: null,
    displayedMs: null,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'sdk',
    phases: [{ kind: 'first_frame', startMs: 0, durationMs: 62 }],
    milestones: [
      { name: 'activity_restart', offsetMs: 0 },
      { name: 'first_frame', offsetMs: 62 },
    ],
  },
  {
    id: 5,
    ts: BASE_TS + 45_000,
    displayedTs: BASE_TS + 45_180,
    fullyDrawnTs: null,
    pid: 4100,
    processStartTicks: 92_000,
    type: 'unknown',
    classificationSource: 'unknown',
    activity: 'com.example.shop.ui.MainActivity',
    ttidMs: 180,
    ttfdMs: null,
    amStart: null,
    displayedMs: 180,
    displayedTotalMs: null,
    fullyDrawnLogMs: null,
    source: 'adb',
    phases: [],
    milestones: [],
  },
];

const STALLS: StallSample[] = [
  {
    ts: BASE_TS + 160,
    durationMs: 175,
    frames: [
      {
        className: 'com.example.shop.AppInit',
        method: 'warmCache',
        file: 'AppInit.kt',
        line: 42,
        inApp: true,
      },
    ],
    samples: 4,
    truncated: false,
    screen: 'MainActivity',
    debugger: false,
  },
];

const INFLATES: InflateSample[] = [
  {
    ts: BASE_TS + 310,
    layout: 'activity_main',
    label: null,
    library: false,
    nested: false,
    screen: 'MainActivity',
    count: 1,
    totalMs: 44.2,
    maxMs: 44.2,
    views: 36,
  },
];

export function StartupFixture() {
  return (
    <main
      className="fixture-stats"
      style={{ maxWidth: 520, margin: '0 auto', height: '100vh', display: 'flex', flexDirection: 'column' }}
    >
      <StartupPanel runs={RUNS} stalls={STALLS} inflates={INFLATES} isSdkCapable />
    </main>
  );
}
